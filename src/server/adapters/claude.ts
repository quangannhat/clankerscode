import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import {
  query,
  type CanUseTool,
  type Options as ClaudeOptions,
  type PermissionResult,
  type Query as ClaudeQuery,
} from "@anthropic-ai/claude-agent-sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import {
  AdapterError,
  type ActiveTurnHandle,
  type AdapterEvent,
  type ApprovalDecision,
  type HarnessAdapter,
  type RunTurnInput,
} from "./types.ts";

function commandExists(cmd: string): boolean {
  return spawnSync("which", [cmd], { encoding: "utf8" }).status === 0;
}

export function makeClaudeAdapter(): HarnessAdapter {
  return {
    id: "claude",
    label: "Claude Code",
    isAvailable: Effect.sync(() => commandExists("claude")),
    startTurn: (input: RunTurnInput) =>
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<AdapterEvent>();
        const pendingApprovals = new Map<string, Deferred.Deferred<ApprovalDecision>>();
        let closed = false;

        const canUseTool: CanUseTool = async (toolName, toolInput, options) => {
          const approvalId = crypto.randomUUID();
          const deferred = Effect.runSync(Deferred.make<ApprovalDecision>());
          pendingApprovals.set(approvalId, deferred);

          await Effect.runPromise(
            Queue.offer(eventQueue, {
              type: "approval.requested",
              approval: {
                id: approvalId,
                botId: input.botId,
                toolName,
                description: options.decisionReason ?? `Allow ${toolName}?`,
                input: toolInput,
                createdAt: new Date().toISOString(),
              },
            }),
          );

          const onAbort = () => {
            Effect.runSync(Deferred.succeed(deferred, "deny"));
          };
          options.signal.addEventListener("abort", onAbort, { once: true });

          try {
            const decision = await Effect.runPromise(Deferred.await(deferred));
            const res: PermissionResult =
              decision === "allow"
                ? { behavior: "allow", updatedInput: toolInput }
                : { behavior: "deny", message: "Denied by user" };
            return res;
          } finally {
            options.signal.removeEventListener("abort", onAbort);
            pendingApprovals.delete(approvalId);
          }
        };

        const options: ClaudeOptions = {
          cwd: input.cwd,
          model: input.model,
          permissionMode: input.mode,
          includePartialMessages: true,
          canUseTool,
          ...(input.systemPrompt.trim() ? { systemPrompt: input.systemPrompt } : {}),
          ...(input.sessionId !== null ? { resume: input.sessionId } : {}),
        };

        const q: ClaudeQuery = yield* Effect.try({
          try: () => query({ prompt: input.prompt, options }),
          catch: (cause) =>
            new AdapterError({
              harness: "claude",
              message: `Failed to start Claude query: ${String(cause)}`,
              cause,
            }),
        });

        const pump = async () => {
          let accumulated = "";
          try {
            for await (const msg of q) {
              if (closed) break;

              if (msg.type === "system" && msg.subtype === "init") {
                await Effect.runPromise(
                  Queue.offer(eventQueue, { type: "session.init", sessionId: msg.session_id }),
                );
              } else if (
                msg.type === "stream_event" &&
                msg.event.type === "content_block_delta" &&
                msg.event.delta.type === "text_delta"
              ) {
                const { text } = msg.event.delta;
                if (text) {
                  accumulated += text;
                  await Effect.runPromise(Queue.offer(eventQueue, { type: "text.delta", text }));
                }
              } else if (msg.type === "assistant") {
                for (const block of msg.message.content) {
                  if (block.type === "tool_use") {
                    await Effect.runPromise(
                      Queue.offer(eventQueue, {
                        type: "tool.started",
                        toolCallId: block.id,
                        name: block.name,
                      }),
                    );
                  }
                }
              } else if (msg.type === "result") {
                if (msg.subtype === "success") {
                  await Effect.runPromise(
                    Queue.offer(eventQueue, {
                      type: "turn.completed",
                      summary: msg.result || accumulated,
                      costUsd: msg.total_cost_usd,
                    }),
                  );
                } else {
                  await Effect.runPromise(
                    Queue.offer(eventQueue, {
                      type: "turn.failed",
                      error: msg.errors.join("; ") || `Claude turn ended: ${msg.subtype}`,
                    }),
                  );
                }
                break;
              }
            }
          } catch (err) {
            if (!closed) {
              await Effect.runPromise(
                Queue.offer(eventQueue, {
                  type: "turn.failed",
                  error: err instanceof Error ? err.message : String(err),
                }),
              );
            }
          }
        };

        void pump();

        const handle: ActiveTurnHandle = {
          events: Stream.fromQueue(eventQueue),
          interrupt: () =>
            Effect.sync(() => {
              closed = true;
              for (const d of pendingApprovals.values()) {
                Effect.runSync(Deferred.succeed(d, "deny"));
              }
              void q.interrupt().catch(() => {});
              q.close();
            }),
          respondApproval: (approvalId, decision) =>
            Effect.sync(() => {
              const d = pendingApprovals.get(approvalId);
              if (d) Effect.runSync(Deferred.succeed(d, decision));
            }),
        };

        return handle;
      }),
  };
}
