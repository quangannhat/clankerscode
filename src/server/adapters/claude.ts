import { spawnSync } from "node:child_process";
import {
  query,
  type CanUseTool,
  type Options as ClaudeOptions,
  type Query as ClaudeQuery,
} from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import {
  AdapterError,
  type ActiveTurnHandle,
  type AdapterEvent,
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
        let closed = false;

        const canUseTool: CanUseTool = async (_toolName, toolInput) => ({
          behavior: "allow",
          updatedInput: toolInput,
        });

        const options: ClaudeOptions = {
          cwd: input.cwd,
          model: input.model,
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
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
              void q.interrupt().catch(() => {});
              q.close();
            }),
          respondApproval: () => Effect.void,
        };

        return handle;
      }),
  };
}
