import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as crypto from "node:crypto";
import * as readline from "node:readline";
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

export interface GeminiAdapterOptions {
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
}

interface AcpPermissionOption {
  readonly optionId?: string;
  readonly kind?: string;
}

interface JsonRpcMessage {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string };
}

interface LiveAcpSession {
  readonly child: ChildProcessWithoutNullStreams;
  readonly rl: readline.Interface;
  sessionId: string;
  readonly cwd: string;
  readonly pendingRequests: Map<
    number,
    { readonly resolve: (v: unknown) => void; readonly reject: (e: Error) => void }
  >;
  readonly pendingApprovals: Map<
    string,
    {
      readonly rpcId: string | number;
      readonly allowOptionId?: string;
      readonly rejectOptionId?: string;
    }
  >;
  nextRpcId: number;
  activeQueue: Queue.Queue<AdapterEvent> | null;
  activeBotId: string;
  accumulatedText: string;
  hasSentPrompt: boolean;
  readonly sendJson: (payload: Record<string, unknown>) => void;
  readonly sendRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  readonly sendNotification: (method: string, params?: Record<string, unknown>) => void;
  readonly close: () => void;
}

function commandExists(cmd: string): boolean {
  return spawnSync("which", [cmd], { encoding: "utf8" }).status === 0;
}

export function makeGeminiAdapter(options: GeminiAdapterOptions = {}): HarnessAdapter {
  const command = options.command ?? "agy";
  const baseArgs = options.args ?? ["acp"];
  const sessions = new Map<string, LiveAcpSession>();

  const spawnAcpSession = async (botId: string, cwd: string): Promise<LiveAcpSession> => {
    const child = spawn(command, [...baseArgs], {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    const pendingRequests = new Map<
      number,
      { readonly resolve: (v: unknown) => void; readonly reject: (e: Error) => void }
    >();
    const pendingApprovals = new Map<
      string,
      {
        readonly rpcId: string | number;
        readonly allowOptionId?: string;
        readonly rejectOptionId?: string;
      }
    >();

    const live: LiveAcpSession = {
      child,
      rl: readline.createInterface({ input: child.stdout }),
      sessionId: "",
      cwd,
      pendingRequests,
      pendingApprovals,
      nextRpcId: 1,
      activeQueue: null,
      activeBotId: botId,
      accumulatedText: "",
      hasSentPrompt: false,
      sendJson: (payload) => {
        if (child.stdin.writable) {
          child.stdin.write(`${JSON.stringify(payload)}\n`);
        }
      },
      sendRequest: (method, params) =>
        new Promise((resolve, reject) => {
          const id = live.nextRpcId++;
          pendingRequests.set(id, { resolve, reject });
          live.sendJson({ jsonrpc: "2.0", id, method, params });
        }),
      sendNotification: (method, params = {}) => {
        live.sendJson({ jsonrpc: "2.0", method, params });
      },
      close: () => {
        sessions.delete(botId);
        live.rl.close();
        try {
          if (child.pid !== undefined && process.platform !== "win32") {
            process.kill(-child.pid, "SIGTERM");
          } else {
            child.kill("SIGTERM");
          }
        } catch {
          // Process already exited
        }
      },
    };

    live.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(trimmed) as JsonRpcMessage;
      } catch {
        return;
      }

      if (msg.id !== undefined && msg.method === undefined) {
        const numericId = typeof msg.id === "number" ? msg.id : Number(msg.id);
        const pending = pendingRequests.get(numericId);
        if (pending) {
          pendingRequests.delete(numericId);
          if (msg.error) {
            pending.reject(new Error(msg.error.message ?? "ACP error"));
          } else {
            pending.resolve(msg.result);
          }
        }
        return;
      }

      const q = live.activeQueue;
      if (msg.id !== undefined && msg.method !== undefined) {
        if (msg.method === "session/request_permission" && q) {
          const approvalId = crypto.randomUUID();
          const params = msg.params ?? {};
          const rawOptions = Array.isArray(params.options)
            ? (params.options as ReadonlyArray<AcpPermissionOption>)
            : [];
          const allowOpt = rawOptions.find(
            (o) =>
              typeof o.optionId === "string" &&
              (o.kind?.startsWith("allow") || o.optionId.startsWith("allow")),
          );
          const rejectOpt = rawOptions.find(
            (o) =>
              typeof o.optionId === "string" &&
              (o.kind?.startsWith("reject") || o.optionId.startsWith("reject")),
          );

          pendingApprovals.set(approvalId, {
            rpcId: msg.id,
            ...(allowOpt?.optionId !== undefined ? { allowOptionId: allowOpt.optionId } : {}),
            ...(rejectOpt?.optionId !== undefined ? { rejectOptionId: rejectOpt.optionId } : {}),
          });

          const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
          const toolName =
            typeof toolCall.title === "string"
              ? toolCall.title
              : typeof toolCall.kind === "string"
                ? toolCall.kind
                : "tool";

          Effect.runSync(
            Queue.offer(q, {
              type: "approval.requested",
              approval: {
                id: approvalId,
                botId: live.activeBotId,
                toolName,
                description:
                  typeof toolCall.title === "string" ? toolCall.title : `Approve ${toolName}`,
                input: toolCall,
                createdAt: new Date().toISOString(),
              },
            }),
          );
        } else {
          live.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
        }
        return;
      }

      if (msg.method === "session/update" && q) {
        const params = msg.params ?? {};
        const update = (params.update ?? params) as Record<string, unknown>;
        const kind = update.sessionUpdate ?? update.type;

        if (kind === "agent_message_chunk") {
          const content = (update.content ?? {}) as Record<string, unknown>;
          if (content.type === "text" && typeof content.text === "string" && content.text) {
            live.accumulatedText += content.text;
            Effect.runSync(Queue.offer(q, { type: "text.delta", text: content.text }));
          }
        } else if (kind === "tool_call") {
          const toolCallId =
            typeof update.toolCallId === "string" ? update.toolCallId : crypto.randomUUID();
          const name =
            typeof update.title === "string"
              ? update.title
              : typeof update.kind === "string"
                ? update.kind
                : "tool";
          Effect.runSync(Queue.offer(q, { type: "tool.started", toolCallId, name }));
        } else if (kind === "tool_call_update") {
          const status = update.status;
          if (status === "completed" || status === "failed") {
            const toolCallId =
              typeof update.toolCallId === "string" ? update.toolCallId : crypto.randomUUID();
            const name =
              typeof update.title === "string"
                ? update.title
                : typeof update.kind === "string"
                  ? update.kind
                  : "tool";
            Effect.runSync(
              Queue.offer(q, {
                type: "tool.completed",
                toolCallId,
                name,
                isError: status === "failed",
              }),
            );
          }
        }
      }
    });

    child.on("exit", (code) => {
      sessions.delete(botId);
      for (const p of pendingRequests.values()) {
        p.reject(new Error(`Antigravity ACP exited with code ${code ?? "null"}`));
      }
      pendingRequests.clear();
    });

    await live.sendRequest("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    const sessionRes = (await live.sendRequest("session/new", {
      cwd,
      mcpServers: [],
    })) as { sessionId?: string } | undefined;

    live.sessionId = sessionRes?.sessionId ?? crypto.randomUUID();
    sessions.set(botId, live);
    return live;
  };

  return {
    id: "gemini",
    label: "Gemini (Antigravity)",
    isAvailable: Effect.sync(() => commandExists(command)),
    closeSession: (botId) =>
      Effect.sync(() => {
        sessions.get(botId)?.close();
      }),
    startTurn: (input: RunTurnInput) =>
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<AdapterEvent>();

        const existing = sessions.get(input.botId);
        if (existing && existing.cwd !== input.cwd) {
          existing.close();
        }

        const live = yield* Effect.tryPromise({
          try: async () =>
            sessions.get(input.botId) ?? (await spawnAcpSession(input.botId, input.cwd)),
          catch: (cause) =>
            new AdapterError({
              harness: "gemini",
              message: `Failed to start Antigravity ACP: ${String(cause)}`,
              cause,
            }),
        });

        live.activeQueue = eventQueue;
        live.accumulatedText = "";
        yield* Queue.offer(eventQueue, { type: "session.init", sessionId: live.sessionId });

        const promptText =
          !live.hasSentPrompt && input.systemPrompt.trim()
            ? `[Role & Instructions]\n${input.systemPrompt.trim()}\n\n[User Request]\n${input.prompt}`
            : input.prompt;
        live.hasSentPrompt = true;

        void live
          .sendRequest("session/prompt", {
            sessionId: live.sessionId,
            prompt: [{ type: "text", text: promptText }],
          })
          .then((res) => {
            const result = (res ?? {}) as { stopReason?: string };
            if (result.stopReason === "cancelled") {
              Effect.runSync(
                Queue.offer(eventQueue, { type: "turn.failed", error: "Turn cancelled" }),
              );
            } else {
              Effect.runSync(
                Queue.offer(eventQueue, {
                  type: "turn.completed",
                  summary: live.accumulatedText,
                }),
              );
            }
          })
          .catch((err) => {
            Effect.runSync(
              Queue.offer(eventQueue, {
                type: "turn.failed",
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          });

        const handle: ActiveTurnHandle = {
          events: Stream.fromQueue(eventQueue),
          interrupt: () =>
            Effect.sync(() => {
              live.sendNotification("session/cancel", { sessionId: live.sessionId });
            }),
          respondApproval: (approvalId: string, decision: ApprovalDecision) =>
            Effect.sync(() => {
              const pending = live.pendingApprovals.get(approvalId);
              if (!pending) return;
              live.pendingApprovals.delete(approvalId);
              const optionId =
                decision === "allow"
                  ? (pending.allowOptionId ?? "allow_once")
                  : pending.rejectOptionId;
              live.sendJson({
                jsonrpc: "2.0",
                id: pending.rpcId,
                result: {
                  outcome:
                    optionId !== undefined
                      ? { outcome: "selected", optionId }
                      : { outcome: "cancelled" },
                },
              });
            }),
        };

        return handle;
      }),
  };
}
