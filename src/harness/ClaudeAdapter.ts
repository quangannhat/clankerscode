import {
  query,
  type CanUseTool,
  type Options as ClaudeOptions,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { Effect, Layer, Option, Predicate, Ref, Schema, Stream } from "effect";
import { HarnessAdapter, type ApprovalHandler } from "./HarnessAdapter.ts";
import {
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

const toTurnFailed = (message: string): HarnessError =>
  new HarnessError({
    reason: new TurnFailed({ harness: "claude", message }),
  });

const decodeNonBlank = Schema.decodeUnknownEffect(NonBlankString);

const makeCanUseTool =
  (mode: PermissionMode, onApproval: ApprovalHandler): CanUseTool =>
  async (toolName, input) => {
    if (mode === "plan") {
      return { behavior: "deny", message: "Denied in plan mode" };
    }
    const decision = await Effect.runPromise(
      decodeNonBlank(toolName.trim() || "tool").pipe(
        Effect.orDie,
        Effect.flatMap((name) => onApproval({ toolName: name, input })),
      ),
    );
    return decision === "allow"
      ? { behavior: "allow" }
      : { behavior: "deny", message: "Denied by approval handler" };
  };

const buildClaudeOptions = (
  request: TurnRequest & { target: { _tag: "Claude" } },
  onApproval?: ApprovalHandler,
): ClaudeOptions => {
  const options: ClaudeOptions = {
    cwd: request.cwd,
    model: request.target.model,
    permissionMode: request.mode,
    includePartialMessages: true,
  };
  if (Predicate.isNotUndefined(request.systemPrompt)) {
    options.systemPrompt = request.systemPrompt;
  }
  if (Predicate.isNotUndefined(request.target.sessionId)) {
    options.resume = request.target.sessionId;
  }
  if (Predicate.isNotUndefined(onApproval)) {
    options.canUseTool = makeCanUseTool(request.mode, onApproval);
  }
  return options;
};

const extractToolResultText = (content: unknown): string => {
  if (Predicate.isString(content)) return content;
  if (!Array.isArray(content)) return "";
  const parts: Array<string> = [];
  for (const item of content) {
    if (Predicate.isObject(item) && item.type === "text" && Predicate.isString(item.text)) {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
};

const mapSdkMessage = Effect.fnUntraced(function* (
  msg: SDKMessage,
  sessionRef: Ref.Ref<Option.Option<SessionId>>,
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

    const storedSession = yield* Ref.get(sessionRef);
    const sessionId = Option.isSome(storedSession)
      ? storedSession.value
      : yield* decodeSessionId(msg.session_id).pipe(
          Effect.mapError((err) =>
            toTurnFailed(`Missing or invalid session_id in result: ${String(err)}`),
          ),
        );

    return [
      Number.isFinite(msg.total_cost_usd)
        ? TurnCompleted.make({ sessionId, costUsd: msg.total_cost_usd })
        : TurnCompleted.make({ sessionId }),
    ];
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

    const options = buildClaudeOptions({ ...request, target: request.target }, onApproval);

    return Stream.unwrap(
      Effect.gen(function* () {
        const sessionRef = yield* Ref.make(Option.none<SessionId>());

        const handle = yield* Effect.acquireRelease(
          Effect.try({
            try: () => queryFn({ prompt: request.prompt, options }),
            catch: (cause) =>
              new HarnessError({
                reason: new StartupFailed({
                  harness: "claude",
                  message: `Failed to start Claude query: ${String(cause)}`,
                }),
              }),
          }),
          (q) =>
            Effect.promise(() => q.interrupt().catch(() => undefined)).pipe(
              Effect.andThen(Effect.sync(() => q.close())),
            ),
        );

        return Stream.fromAsyncIterable(handle, (cause) =>
          toTurnFailed(Predicate.isError(cause) ? cause.message : String(cause)),
        ).pipe(
          Stream.mapEffect((msg) => mapSdkMessage(msg, sessionRef)),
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
