import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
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

/** Minimal process seam for an ACP newline-delimited JSON-RPC transport. */
export interface AcpProcess {
  readonly lines: AsyncIterable<string>;
  readonly send: (message: Record<string, unknown>) => void;
  readonly close: () => void;
}

export type AcpSpawnFn = (cwd: string) => AcpProcess;

const JsonRpcErrorSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.Number),
  message: Schema.optionalKey(Schema.String),
});

const JsonRpcId = Schema.Union([Schema.Number, Schema.String]);

const JsonRpcFrameSchema = Schema.Struct({
  id: Schema.optionalKey(JsonRpcId),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(JsonRpcErrorSchema),
});
type JsonRpcFrame = typeof JsonRpcFrameSchema.Type;

const decodeJsonRpcLine = Schema.decodeUnknownEffect(Schema.fromJsonString(JsonRpcFrameSchema));

const SessionNewResultSchema = Schema.Struct({
  sessionId: SessionId,
});
const decodeSessionNewResult = Schema.decodeUnknownEffect(SessionNewResultSchema);

const SessionPromptResultSchema = Schema.Struct({
  stopReason: Schema.optionalKey(Schema.String),
});
const decodeSessionPromptResult = Schema.decodeUnknownEffect(SessionPromptResultSchema);

const PermissionOptionSchema = Schema.Struct({
  optionId: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
});

const PermissionParamsSchema = Schema.Struct({
  options: Schema.optionalKey(Schema.Array(PermissionOptionSchema)),
});
const decodePermissionParams = Schema.decodeUnknownEffect(PermissionParamsSchema);

const TextContentSchema = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
});
const decodeTextContent = Schema.decodeUnknownEffect(TextContentSchema);

const decodeToolCallId = Schema.decodeUnknownEffect(ToolCallId);
const decodeNonEmptyString = Schema.decodeUnknownEffect(Schema.NonEmptyString);

const toTurnFailed = (message: string): HarnessError =>
  new HarnessError({
    reason: new TurnFailed({ harness: "gemini", message }),
  });

const formatAcpPrompt = (request: TurnRequest): string =>
  Predicate.isNotUndefined(request.systemPrompt)
    ? `[Role & Instructions]\n${request.systemPrompt}\n\n[User Request]\n${request.prompt}`
    : request.prompt;

export const spawnAcpProcess: AcpSpawnFn = (cwd) => {
  const child = spawn("agy", ["acp"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = createInterface({ input: child.stdout });

  return {
    lines: rl,
    send: (message) => {
      if (child.stdin.writable) {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      }
    },
    close: () => {
      rl.close();
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already exited
      }
    },
  };
};

const nextParsedFrame = Effect.fnUntraced(function* (
  iterator: AsyncIterator<string>,
): Effect.fn.Return<Option.Option<JsonRpcFrame>, HarnessError> {
  while (true) {
    const step = yield* Effect.tryPromise({
      try: () => iterator.next(),
      catch: (cause) => toTurnFailed(Predicate.isError(cause) ? cause.message : String(cause)),
    });
    if (step.done) return Option.none();
    const trimmed = step.value.trim();
    if (trimmed.length === 0) continue;
    const frame = yield* decodeJsonRpcLine(trimmed).pipe(
      Effect.mapError((err) => toTurnFailed(`Invalid ACP JSON-RPC frame: ${String(err)}`)),
    );
    return Option.some(frame);
  }
});

const waitForResponse = Effect.fnUntraced(function* (
  iterator: AsyncIterator<string>,
  expectedId: number,
): Effect.fn.Return<unknown, HarnessError> {
  while (true) {
    const next = yield* nextParsedFrame(iterator);
    if (Option.isNone(next)) {
      return yield* toTurnFailed(`ACP stream ended before response for request ${expectedId}`);
    }
    const frame = next.value;
    if (frame.id === expectedId && Predicate.isUndefined(frame.method)) {
      if (Predicate.isNotUndefined(frame.error)) {
        return yield* toTurnFailed(frame.error.message ?? `ACP request ${expectedId} failed`);
      }
      return frame.result;
    }
  }
});

const decodeNonBlank = Schema.decodeUnknownEffect(NonBlankString);

const extractPermissionPrompt = (
  params: unknown,
): { readonly name: string; readonly input: unknown } => {
  if (!Predicate.isObject(params)) return { name: "tool", input: {} };
  const toolCall = Predicate.isObject(params.toolCall) ? params.toolCall : params;
  const name = Predicate.isString(toolCall.title)
    ? toolCall.title
    : Predicate.isString(toolCall.kind)
      ? toolCall.kind
      : "tool";
  const input = Predicate.isNotUndefined(toolCall.rawInput) ? toolCall.rawInput : {};
  return { name: name.trim() || "tool", input };
};

const sendCancelledPermission = (proc: AcpProcess, id: number | string): void => {
  proc.send({
    jsonrpc: "2.0",
    id,
    result: { outcome: { outcome: "cancelled" } },
  });
};

const replyPermission = Effect.fnUntraced(function* (
  proc: AcpProcess,
  id: number | string,
  params: unknown,
  mode: PermissionMode,
  onApproval?: ApprovalHandler,
): Effect.fn.Return<void> {
  if (mode === "plan") {
    sendCancelledPermission(proc, id);
    return;
  }

  if (Predicate.isNotUndefined(onApproval)) {
    const prompt = extractPermissionPrompt(params);
    const toolName = yield* decodeNonBlank(prompt.name).pipe(Effect.orDie);
    const decision = yield* onApproval({ toolName, input: prompt.input });
    if (decision === "deny") {
      sendCancelledPermission(proc, id);
      return;
    }
  }

  const parsed = yield* decodePermissionParams(params ?? {}).pipe(Effect.option);
  const options = Option.isSome(parsed) ? (parsed.value.options ?? []) : [];
  const allowOption = options.find(
    (opt) =>
      Predicate.isString(opt.optionId) &&
      ((Predicate.isString(opt.kind) && opt.kind.startsWith("allow")) ||
        opt.optionId.startsWith("allow")),
  );

  proc.send({
    jsonrpc: "2.0",
    id,
    result: {
      outcome: {
        outcome: "selected",
        optionId: allowOption?.optionId ?? "allow_once",
      },
    },
  });
});

const resolveToolName = (update: Record<string, unknown>): Effect.Effect<string, HarnessError> => {
  const candidate = Predicate.isString(update.title)
    ? update.title
    : Predicate.isString(update.kind)
      ? update.kind
      : "tool";
  return decodeNonEmptyString(candidate).pipe(
    Effect.mapError((err) => toTurnFailed(`Invalid ACP tool name: ${String(err)}`)),
  );
};

const mapSessionUpdate = Effect.fnUntraced(function* (
  params: Record<string, unknown>,
): Effect.fn.Return<ReadonlyArray<HarnessEvent>, HarnessError> {
  const update = Predicate.isObject(params.update) ? params.update : params;
  const kind = update.sessionUpdate ?? update.type;

  if (kind === "agent_message_chunk") {
    const content = yield* decodeTextContent(update.content).pipe(Effect.option);
    if (Option.isSome(content) && content.value.text.length > 0) {
      return [TextDelta.make({ text: content.value.text })];
    }
    return [];
  }

  if (kind === "tool_call") {
    const toolCallId = yield* decodeToolCallId(update.toolCallId).pipe(
      Effect.mapError((err) => toTurnFailed(`Invalid ACP toolCallId: ${String(err)}`)),
    );
    const name = yield* resolveToolName(update);
    return [ToolStarted.make({ toolCallId, name, input: update.rawInput ?? {} })];
  }

  if (kind === "tool_call_update") {
    if (update.status !== "completed" && update.status !== "failed") {
      return [];
    }
    const toolCallId = yield* decodeToolCallId(update.toolCallId).pipe(
      Effect.mapError((err) => toTurnFailed(`Invalid ACP toolCallId: ${String(err)}`)),
    );
    if (update.status === "failed") {
      const error = Predicate.isString(update.error) ? update.error : "Tool execution failed";
      return [ToolFailed.make({ toolCallId, error })];
    }
    const detail = Predicate.isString(update.detail) ? update.detail : undefined;
    return [
      Predicate.isNotUndefined(detail) && detail.length > 0
        ? ToolSucceeded.make({ toolCallId, detail })
        : ToolSucceeded.make({ toolCallId }),
    ];
  }

  return [];
});

const mapFrame = Effect.fnUntraced(function* (
  frame: JsonRpcFrame,
  proc: AcpProcess,
  sessionId: SessionId,
  promptRequestId: number,
  mode: PermissionMode,
  activeSessionRef: Ref.Ref<Option.Option<SessionId>>,
  onApproval?: ApprovalHandler,
): Effect.fn.Return<ReadonlyArray<HarnessEvent>, HarnessError> {
  if (Predicate.isNotUndefined(frame.id) && Predicate.isNotUndefined(frame.method)) {
    if (frame.method === "session/request_permission") {
      yield* replyPermission(proc, frame.id, frame.params, mode, onApproval);
    } else {
      proc.send({ jsonrpc: "2.0", id: frame.id, result: {} });
    }
    return [];
  }

  if (frame.method === "session/update" && Predicate.isNotUndefined(frame.params)) {
    return yield* mapSessionUpdate(frame.params);
  }

  if (frame.id === promptRequestId && Predicate.isUndefined(frame.method)) {
    if (Predicate.isNotUndefined(frame.error)) {
      return yield* toTurnFailed(frame.error.message ?? "Gemini ACP prompt failed");
    }
    const parsed = yield* decodeSessionPromptResult(frame.result ?? {}).pipe(Effect.option);
    if (Option.isSome(parsed) && parsed.value.stopReason === "cancelled") {
      return yield* toTurnFailed("Turn cancelled");
    }
    yield* Ref.set(activeSessionRef, Option.none());
    return [TurnCompleted.make({ sessionId })];
  }

  return [];
});

/** Build a `HarnessAdapter` backed by the Antigravity `agy acp` JSON-RPC CLI. */
export const makeGeminiAdapter = (
  spawnFn: AcpSpawnFn = spawnAcpProcess,
): HarnessAdapter["Service"] => ({
  runTurn: (request, onApproval) => {
    if (request.target._tag !== "Gemini") {
      return Stream.fail(
        new HarnessError({
          reason: new InvalidConfig({
            harness: "gemini",
            message: `GeminiAdapter cannot run target "${request.target._tag}"`,
          }),
        }),
      );
    }

    return Stream.unwrap(
      Effect.gen(function* () {
        const activeSessionRef = yield* Ref.make(Option.none<SessionId>());

        const proc = yield* Effect.acquireRelease(
          Effect.try({
            try: () => spawnFn(request.cwd),
            catch: (cause) =>
              new HarnessError({
                reason: new StartupFailed({
                  harness: "gemini",
                  message: `Failed to start agy acp: ${String(cause)}`,
                }),
              }),
          }),
          (p) =>
            Effect.gen(function* () {
              const activeSession = yield* Ref.get(activeSessionRef);
              if (Option.isSome(activeSession)) {
                p.send({
                  jsonrpc: "2.0",
                  method: "session/cancel",
                  params: { sessionId: activeSession.value },
                });
              }
              p.close();
            }),
        );

        const iterator = proc.lines[Symbol.asyncIterator]();

        proc.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: 1, clientCapabilities: {} },
        });
        yield* waitForResponse(iterator, 1);

        proc.send({
          jsonrpc: "2.0",
          id: 2,
          method: "session/new",
          params: { cwd: request.cwd, mcpServers: [] },
        });
        const sessionRes = yield* waitForResponse(iterator, 2);
        const { sessionId } = yield* decodeSessionNewResult(sessionRes).pipe(
          Effect.mapError((err) =>
            toTurnFailed(`Invalid session/new response from agy acp: ${String(err)}`),
          ),
        );
        yield* Ref.set(activeSessionRef, Option.some(sessionId));

        const promptRequestId = 3;
        proc.send({
          jsonrpc: "2.0",
          id: promptRequestId,
          method: "session/prompt",
          params: {
            sessionId,
            prompt: [{ type: "text", text: formatAcpPrompt(request) }],
          },
        });

        const bodyStream = Stream.unfold(undefined, () =>
          nextParsedFrame(iterator).pipe(
            Effect.map(
              Option.match({
                onNone: () => undefined,
                onSome: (frame) => [frame, undefined] as const,
              }),
            ),
          ),
        ).pipe(
          Stream.mapEffect((frame) =>
            mapFrame(
              frame,
              proc,
              sessionId,
              promptRequestId,
              request.mode,
              activeSessionRef,
              onApproval,
            ),
          ),
          Stream.flatMap((events) => Stream.fromIterable(events)),
        );

        return Stream.succeed(SessionReady.make({ sessionId })).pipe(
          Stream.concat(bodyStream),
          Stream.takeUntil((event) => event._tag === "TurnCompleted"),
        );
      }),
    );
  },
});

export const makeGeminiAdapterLayer = (
  spawnFn: AcpSpawnFn = spawnAcpProcess,
): Layer.Layer<HarnessAdapter> => Layer.succeed(HarnessAdapter, makeGeminiAdapter(spawnFn));

export const GeminiAdapterLayer: Layer.Layer<HarnessAdapter> = makeGeminiAdapterLayer();
