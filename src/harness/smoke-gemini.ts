import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer, Match, Predicate, Schema, Stream } from "effect";
import { GeminiAdapterLayer } from "./GeminiAdapter.ts";
import { HarnessAdapter } from "./HarnessAdapter.ts";
import { TurnRequest, type HarnessEvent } from "./schema.ts";

const logEvent = Match.type<HarnessEvent>().pipe(
  Match.tagsExhaustive({
    SessionReady: (e) => Effect.logInfo(`session ready: ${e.sessionId}`),
    TextDelta: (e) => Effect.logInfo(`delta: ${e.text}`),
    ToolStarted: (e) => Effect.logInfo(`tool started: ${e.name} (${e.toolCallId})`),
    ToolSucceeded: (e) => Effect.logInfo(`tool ok: ${e.toolCallId}`),
    ToolFailed: (e) => Effect.logWarning(`tool failed: ${e.toolCallId} -> ${e.error}`),
    SubagentUpdated: ({ subagent }) =>
      Effect.logInfo(`subagent ${subagent.status}: ${subagent.description}`),
    ContextCompacted: () => Effect.logInfo("context compacted"),
    ContextUsageUpdated: (e) =>
      Effect.logInfo(
        `context: ${e.usage.usedTokens}${Predicate.isNotUndefined(e.usage.maxTokens) ? `/${e.usage.maxTokens}` : ""}`,
      ),
    RateLimitUpdated: (e) =>
      Effect.logInfo(`rate limit (${e.harness}): ${e.window.label} ${e.window.usedPercent}%`),
    TurnCompleted: (e) =>
      Effect.logInfo(
        `turn completed: ${e.sessionId}${Predicate.isNotUndefined(e.costUsd) ? ` ($${e.costUsd.toFixed(4)})` : ""}`,
      ),
  }),
);

const program = Effect.gen(function* () {
  const request = yield* Schema.decodeUnknownEffect(TurnRequest)({
    target: { _tag: "Gemini", model: "gemini-4-neon" },
    prompt: "Reply with the exact word OK and nothing else.",
    cwd: process.cwd(),
    mode: "plan",
    setup: "slim",
    mcpServers: [],
  });
  const adapter = yield* HarnessAdapter;
  yield* adapter.runTurn(request).pipe(Stream.runForEach(logEvent));
}).pipe(Effect.provide(GeminiAdapterLayer.pipe(Layer.provide(NodeServices.layer))));

NodeRuntime.runMain(program);
