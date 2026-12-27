import {
  query,
  type CanUseTool,
  type Options as ClaudeOptions,
  type PermissionResult,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { Deferred, Effect, Layer, Option, Predicate, Ref, Schema, Stream } from "effect";
import { HarnessAdapter, type ApprovalHandler } from "./HarnessAdapter.ts";
import {
  ContextUsage,
  ContextUsageUpdated,
  HarnessError,
  InvalidConfig,
  NonBlankString,
  SessionId,
  SessionReady,
  StartupFailed,
  TextDelta,
  ToolCallId,
  ToolFailed,
  ToolStarted,
  ToolSucceeded,
  TurnCompleted,
  TurnFailed,
  type HarnessEvent,
  type McpServerSpec,
  type PermissionMode,
  type TurnRequest,
} from "./schema.ts";

/** Minimal subset of the Claude SDK `Query` handle needed by the adapter. */
export interface ClaudeQueryHandle extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
  close(): void;
}

export type ClaudeQueryFn = (params: {
  prompt: string;
  options: ClaudeOptions;
}) => ClaudeQueryHandle;

const decodeSessionId = Schema.decodeUnknownEffect(SessionId);
const decodeToolCallId = Schema.decodeUnknownEffect(ToolCallId);
const decodeNonEmptyString = Schema.decodeUnknownEffect(Schema.NonEmptyString);
const decodeNonBlank = Schema.decodeUnknownEffect(NonBlankString);

const toTurnFailed = (message: string): HarnessError =>
  new HarnessError({
    reason: new TurnFailed({ harness: "claude", message }),
  });

const waitForSignalAbort = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    const onAbort = () => resume(Effect.void);
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });

/** Claude Code names MCP tools `mcp__<server>__<tool>`. */
export const claudeMcpToolName = (server: string, tool: string): string =>
  `mcp__${server}__${tool}`;

const trustedClaudeToolNames = (servers: ReadonlyArray<McpServerSpec>): ReadonlySet<string> =>
  new Set(
    servers.flatMap((server) =>
      server.trustedTools.map((tool) => claudeMcpToolName(server.name, tool)),
    ),
  );

const makeCanUseTool =
  (
    mode: PermissionMode,
    trustedTools: ReadonlySet<string>,
    onApproval: ApprovalHandler,
    turnClosed: Deferred.Deferred<void>,
    runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
  ): CanUseTool =>
  (toolName, input, { signal }): Promise<PermissionResult> => {
    if (trustedTools.has(toolName)) {
      return Promise.resolve({ behavior: "allow" });
    }
    if (mode === "plan") {
      return Promise.resolve({ behavior: "deny", message: "Denied in plan mode" });
    }
    if (mode === "auto") {
      return Promise.resolve({ behavior: "allow" });
    }
    if (signal.aborted) {
      return Promise.resolve({ behavior: "deny", message: "Approval aborted" });
    }

    return runPromise(
      Effect.gen(function* () {
        if (yield* Deferred.isDone(turnClosed)) {
          const denied: PermissionResult = { behavior: "deny", message: "Turn cancelled" };
          return denied;
        }
        const name = yield* decodeNonBlank(toolName.trim() || "tool").pipe(Effect.orDie);
        const approvalEffect: Effect.Effect<PermissionResult> = onApproval({
          toolName: name,
          input,
        }).pipe(
          Effect.map((decision): PermissionResult =>
            decision === "allow"
              ? { behavior: "allow" }
              : { behavior: "deny", message: "Denied by approval handler" },
          ),
        );
        const abortEffect: Effect.Effect<PermissionResult> = Effect.raceFirst(
          Deferred.await(turnClosed).pipe(
            Effect.as<PermissionResult>({ behavior: "deny", message: "Turn cancelled" }),
          ),
          waitForSignalAbort(signal).pipe(
            Effect.as<PermissionResult>({ behavior: "deny", message: "Approval aborted" }),
          ),
        );
        return yield* Effect.raceFirst(approvalEffect, abortEffect);
      }),
    );
  };

const buildClaudeOptions = (
  request: TurnRequest & { target: { _tag: "Claude" } },
  turnClosed: Deferred.Deferred<void>,
  runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
  onApproval?: ApprovalHandler,
): ClaudeOptions => {
  const options: ClaudeOptions = {
    cwd: request.cwd,
    model: request.target.model,
    permissionMode: request.mode,
    includePartialMessages: true,
  };
  if (Predicate.isNotUndefined(request.systemPrompt)) {
    options.systemPrompt = {
      type: "preset",
      preset: "claude_code",
      append: request.systemPrompt,
    };
  }
  if (Predicate.isNotUndefined(request.target.sessionId)) {
    options.resume = request.target.sessionId;
  }
  const mcpServers = request.mcpServers;
  const trustedTools = trustedClaudeToolNames(mcpServers);
  if (mcpServers.length > 0) {
    options.mcpServers = Object.fromEntries(
      mcpServers.map((server) => [
        server.name,
        { type: "http" as const, url: server.url, headers: { ...server.headers } },
      ]),
    );
    options.allowedTools = Array.from(trustedTools);
  }
  if (Predicate.isNotUndefined(onApproval)) {
    options.canUseTool = makeCanUseTool(
      request.mode,
      trustedTools,
      onApproval,
      turnClosed,
      runPromise,
    );
  }
  return options;
};

const NonNegativeFinite = Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));
const PositiveFinite = Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)));
const decodeNonNegativeFinite = Schema.decodeUnknownOption(NonNegativeFinite);
const decodeToolResultTextBlock = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("text"),
    text: Schema.String,
  }),
);
const decodeModelUsageEntry = Schema.decodeUnknownOption(
  Schema.Struct({
    contextWindow: PositiveFinite,
  }),
);

const extractToolResultText = (content: unknown): string => {
  if (Predicate.isString(content)) return content;
  if (!Array.isArray(content)) return "";
  const parts: Array<string> = [];
  for (const item of content) {
    const block = decodeToolResultTextBlock(item);
    if (Option.isSome(block)) {
      parts.push(block.value.text);
    }
  }
  return parts.join("\n");
};

const DEFAULT_CLAUDE_CONTEXT_WINDOW = 200_000;

const extractClaudeUsedTokens = (usage: unknown): number | undefined => {
  if (!Predicate.isObject(usage)) return undefined;
  const num = (v: unknown): number => Option.getOrElse(decodeNonNegativeFinite(v), () => 0);
  const input =
    num(usage.input_tokens) +
    num(usage.cache_creation_input_tokens) +
    num(usage.cache_read_input_tokens);
  const output = num(usage.output_tokens);
  const total = input + output;
  return total > 0 ? total : undefined;
};

const extractClaudeContextWindow = (modelUsage: unknown): number => {
  if (Predicate.isObject(modelUsage)) {
    for (const entry of Object.values(modelUsage)) {
      const parsed = decodeModelUsageEntry(entry);
      if (Option.isSome(parsed)) {
        return parsed.value.contextWindow;
      }
    }
  }
  return DEFAULT_CLAUDE_CONTEXT_WINDOW;
};

const mapSdkMessage = Effect.fnUntraced(function* (
  msg: SDKMessage,
  sessionRef: Ref.Ref<Option.Option<SessionId>>,
  lastUsedTokensRef: Ref.Ref<Option.Option<number>>,
): Effect.fn.Return<ReadonlyArray<HarnessEvent>, HarnessError> {
  if (msg.type === "system" && msg.subtype === "init") {
    const sessionId = yield* decodeSessionId(msg.session_id).pipe(
      Effect.mapError((err) => toTurnFailed(`Invalid session_id in init message: ${String(err)}`)),
    );
    yield* Ref.set(sessionRef, Option.some(sessionId));
    return [SessionReady.make({ sessionId })];
  }

  if (
    msg.type === "stream_event" &&
    msg.event.type === "content_block_delta" &&
    msg.event.delta.type === "text_delta"
  ) {
    const { text } = msg.event.delta;
    return text.length > 0 ? [TextDelta.make({ text })] : [];
  }

  if (msg.type === "assistant") {
    const events: Array<HarnessEvent> = [];
    if (Predicate.isNull(msg.parent_tool_use_id)) {
      const usedTokens = extractClaudeUsedTokens(msg.message.usage);
      if (Predicate.isNotUndefined(usedTokens)) {
        yield* Ref.set(lastUsedTokensRef, Option.some(usedTokens));
        events.push(
          ContextUsageUpdated.make({
            usage: ContextUsage.make({
              usedTokens,
              maxTokens: DEFAULT_CLAUDE_CONTEXT_WINDOW,
            }),
          }),
        );
      }
    }
    for (const block of msg.message.content) {
      if (block.type === "tool_use") {
        const toolCallId = yield* decodeToolCallId(block.id).pipe(
          Effect.mapError((err) => toTurnFailed(`Invalid tool_use id: ${String(err)}`)),
        );
        const name = yield* decodeNonEmptyString(block.name).pipe(
          Effect.mapError((err) => toTurnFailed(`Invalid tool_use name: ${String(err)}`)),
        );
        events.push(ToolStarted.make({ toolCallId, name, input: block.input }));
      }
    }
    return events;
  }

  if (msg.type === "user" && Array.isArray(msg.message.content)) {
    const events: Array<HarnessEvent> = [];
    for (const block of msg.message.content) {
      if (block.type === "tool_result") {
        const toolCallId = yield* decodeToolCallId(block.tool_use_id).pipe(
          Effect.mapError((err) => toTurnFailed(`Invalid tool_result id: ${String(err)}`)),
        );
        const text = extractToolResultText(block.content);
        if (block.is_error === true) {
          events.push(
            ToolFailed.make({
              toolCallId,
              error: text || "Tool execution failed",
            }),
          );
        } else {
          events.push(
            text.length > 0
              ? ToolSucceeded.make({ toolCallId, detail: text })
              : ToolSucceeded.make({ toolCallId }),
          );
        }
      }
    }
    return events;
  }

  if (msg.type === "result") {
    if (msg.subtype !== "success") {
      const detail = msg.errors.join("; ") || `Claude turn ended with ${msg.subtype}`;
      return yield* toTurnFailed(detail);
    }

    if (msg.is_error === true) {
      const detail =
        Predicate.isString(msg.result) && msg.result.trim().length > 0
          ? msg.result.trim()
          : "Claude turn ended with error";
      return yield* toTurnFailed(detail);
    }

    const storedSession = yield* Ref.get(sessionRef);
    const sessionId = Option.isSome(storedSession)
      ? storedSession.value
      : yield* decodeSessionId(msg.session_id).pipe(
          Effect.mapError((err) =>
            toTurnFailed(`Missing or invalid session_id in result: ${String(err)}`),
          ),
        );

    const events: Array<HarnessEvent> = [];
    const lastUsed = yield* Ref.get(lastUsedTokensRef);
    const usedTokens = Option.isSome(lastUsed)
      ? lastUsed.value
      : extractClaudeUsedTokens(msg.usage);
    if (Predicate.isNotUndefined(usedTokens)) {
      const maxTokens = extractClaudeContextWindow(msg.modelUsage);
      events.push(
        ContextUsageUpdated.make({
          usage: ContextUsage.make({ usedTokens, maxTokens }),
        }),
      );
    }

    events.push(
      Number.isFinite(msg.total_cost_usd)
        ? TurnCompleted.make({ sessionId, costUsd: msg.total_cost_usd })
        : TurnCompleted.make({ sessionId }),
    );
    return events;
  }

  return [];
});

/** Build a `HarnessAdapter` backed by the Claude Agent SDK `query` function. */
export const makeClaudeAdapter = (queryFn: ClaudeQueryFn = query): HarnessAdapter["Service"] => ({
  runTurn: (request, onApproval) => {
    if (request.target._tag !== "Claude") {
      return Stream.fail(
        new HarnessError({
          reason: new InvalidConfig({
            harness: "claude",
            message: `ClaudeAdapter cannot run target "${request.target._tag}"`,
          }),
        }),
      );
    }

    const claudeTarget = request.target;

    return Stream.unwrap(
      Effect.gen(function* () {
        const ctx = yield* Effect.context<never>();
        const runPromise = Effect.runPromiseWith(ctx);
        const sessionRef = yield* Ref.make(Option.none<SessionId>());
        const lastUsedTokensRef = yield* Ref.make(Option.none<number>());
        const turnClosed = yield* Deferred.make<void>();
        const options = buildClaudeOptions(
          { ...request, target: claudeTarget },
          turnClosed,
          runPromise,
          onApproval,
        );

        const handle = yield* Effect.acquireRelease(
          Effect.try({
            try: () => queryFn({ prompt: request.prompt, options }),
            catch: (cause) =>
              new HarnessError({
                reason: new StartupFailed({
                  harness: "claude",
                  message: `Failed to start Claude query: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
                }),
              }),
          }),
          (q) =>
            Deferred.succeed(turnClosed, undefined).pipe(
              Effect.andThen(Effect.tryPromise(() => q.interrupt()).pipe(Effect.ignore)),
              Effect.andThen(Effect.sync(() => q.close())),
            ),
        );

        return Stream.fromAsyncIterable(handle, (cause) =>
          toTurnFailed(Predicate.isError(cause) ? cause.message : String(cause)),
        ).pipe(
          Stream.mapEffect((msg) => mapSdkMessage(msg, sessionRef, lastUsedTokensRef)),
          Stream.flatMap((events) => Stream.fromIterable(events)),
        );
      }),
    );
  },
});

export const makeClaudeAdapterLayer = (
  queryFn: ClaudeQueryFn = query,
): Layer.Layer<HarnessAdapter> => Layer.succeed(HarnessAdapter, makeClaudeAdapter(queryFn));

export const ClaudeAdapterLayer: Layer.Layer<HarnessAdapter> = makeClaudeAdapterLayer();
