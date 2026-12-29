import {
  Duration,
  Effect,
  Equal,
  Fiber,
  Match,
  Option,
  Predicate,
  Queue,
  Ref,
  Schema,
  Scope,
  Stream,
  type Cause,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type * as PlatformError from "effect/PlatformError";
import {
  clampThinkingLevel,
  detectUsageLimitFailure,
  isThoughtLevelOption,
  THINKING_LEVEL_ORDER,
  thinkingLevelsFromVariants,
} from "./controlsSchema.ts";
import { parseAcpElicitationForm, type ElicitationResponse } from "./acpElicitation.ts";
import type { HarnessAdapter, UserRequestHandler } from "./HarnessAdapter.ts";
import {
  ContextUsage,
  ContextUsageUpdated,
  DEFAULT_THINKING_LEVEL,
  HarnessError,
  InvalidConfig,
  NonBlankString,
  SessionId,
  SessionReady,
  StartupFailed,
  TextDelta,
  ThinkingLevel,
  ToolCallId,
  ToolFailed,
  ToolStarted,
  ToolSucceeded,
  TurnCompleted,
  TurnFailed,
  type ForkRequest,
  type HarnessEvent,
  type HarnessTarget,
  type McpServerSpec,
  type PermissionMode,
  type TurnRequest,
} from "./schema.ts";
import {
  AlwaysAllowOffer,
  ApprovalPrompt,
  AcpAllowCallGrant,
  QuestionItem,
  QuestionOption,
  QuestionPrompt,
  distinctLabels,
  mergeSessionGrants,
  trimmedText,
  type SessionGrant,
} from "./userRequests.ts";

/** Minimal process seam for an ACP newline-delimited JSON-RPC transport. */
export interface AcpProcess {
  readonly lines: Stream.Stream<string, unknown>;
  readonly send: (message: Record<string, unknown>) => Effect.Effect<void>;
  readonly getStderr?: Effect.Effect<string>;
}

export type AcpSpawnFn = (cwd: string) => Effect.Effect<AcpProcess, unknown, Scope.Scope>;

const MAX_STDERR_BYTES = 8192;

const JsonRpcErrorSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.Number),
  message: Schema.optionalKey(Schema.String),
});

const JsonRpcId = Schema.Union([Schema.Number, Schema.String]);

const JsonRpcRawFrameSchema = Schema.Struct({
  id: Schema.optionalKey(JsonRpcId),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(JsonRpcErrorSchema),
});

const JsonRpcRequestFrame = Schema.TaggedStruct("Request", {
  id: JsonRpcId,
  method: Schema.String,
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const JsonRpcNotificationFrame = Schema.TaggedStruct("Notification", {
  method: Schema.String,
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const JsonRpcErrorResponseFrame = Schema.TaggedStruct("ErrorResponse", {
  id: JsonRpcId,
  error: JsonRpcErrorSchema,
});
const JsonRpcSuccessResponseFrame = Schema.TaggedStruct("SuccessResponse", {
  id: JsonRpcId,
  result: Schema.optionalKey(Schema.Unknown),
});
const JsonRpcUnknownFrame = Schema.TaggedStruct("Unknown", {});

const JsonRpcFrameSchema = Schema.Union([
  JsonRpcRequestFrame,
  JsonRpcNotificationFrame,
  JsonRpcErrorResponseFrame,
  JsonRpcSuccessResponseFrame,
  JsonRpcUnknownFrame,
]);
export type JsonRpcFrame = typeof JsonRpcFrameSchema.Type;

const decodeRawJsonRpcLine = Schema.decodeUnknownEffect(
  Schema.fromJsonString(JsonRpcRawFrameSchema),
);
const encodeJsonMessage = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const classifyJsonRpcFrame = (raw: typeof JsonRpcRawFrameSchema.Type): JsonRpcFrame => {
  if (Predicate.isNotUndefined(raw.id) && Predicate.isNotUndefined(raw.method)) {
    return Predicate.isNotUndefined(raw.params)
      ? JsonRpcRequestFrame.make({ id: raw.id, method: raw.method, params: raw.params })
      : JsonRpcRequestFrame.make({ id: raw.id, method: raw.method });
  }
  if (Predicate.isNotUndefined(raw.method)) {
    return Predicate.isNotUndefined(raw.params)
      ? JsonRpcNotificationFrame.make({ method: raw.method, params: raw.params })
      : JsonRpcNotificationFrame.make({ method: raw.method });
  }
  if (Predicate.isNotUndefined(raw.id)) {
    if (Predicate.isNotUndefined(raw.error)) {
      return JsonRpcErrorResponseFrame.make({ id: raw.id, error: raw.error });
    }
    return Predicate.isNotUndefined(raw.result)
      ? JsonRpcSuccessResponseFrame.make({ id: raw.id, result: raw.result })
      : JsonRpcSuccessResponseFrame.make({ id: raw.id });
  }
  return JsonRpcUnknownFrame.make({});
};

const decodeJsonRpcLine = (line: string) =>
  decodeRawJsonRpcLine(line).pipe(Effect.map(classifyJsonRpcFrame));

const InitializeResultSchema = Schema.Struct({
  agentCapabilities: Schema.optionalKey(
    Schema.Struct({
      loadSession: Schema.optionalKey(Schema.Boolean),
      sessionCapabilities: Schema.optionalKey(
        Schema.Struct({
          resume: Schema.optionalKey(Schema.Unknown),
          fork: Schema.optionalKey(Schema.Unknown),
          delete: Schema.optionalKey(Schema.Unknown),
        }),
      ),
    }),
  ),
});
const decodeInitializeResult = Schema.decodeUnknownEffect(InitializeResultSchema);

export const isCapabilityAdvertised = (capability: unknown): boolean =>
  Predicate.isNotNullish(capability) && capability !== false;

/** How `agy` says it can append a role to its own system prompt. */
const advertisesSystemPromptAppend = Schema.is(
  Schema.Struct({
    agentCapabilities: Schema.Struct({
      _meta: Schema.Struct({
        antigravity: Schema.Struct({
          systemPrompt: Schema.Struct({ append: Schema.Literal(true) }),
        }),
      }),
    }),
  }),
);

const ConfigOptionValueSchema = Schema.Struct({
  value: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
});
type ConfigOptionValue = typeof ConfigOptionValueSchema.Type;

const ConfigOptionGroupSchema = Schema.Struct({
  options: Schema.Array(ConfigOptionValueSchema),
});

const SessionConfigOptionSchema = Schema.Struct({
  id: Schema.String,
  category: Schema.optionalKey(Schema.String),
  currentValue: Schema.optionalKey(Schema.String),
  options: Schema.optionalKey(
    Schema.Array(Schema.Union([ConfigOptionGroupSchema, ConfigOptionValueSchema])),
  ),
});
export type SessionConfigOption = typeof SessionConfigOptionSchema.Type;

const SetConfigOptionResultSchema = Schema.Struct({
  configOptions: Schema.optionalKey(Schema.Array(SessionConfigOptionSchema)),
});
const decodeSetConfigOptionResult = Schema.decodeUnknownOption(SetConfigOptionResultSchema);

/** The options a session has after one changed; empty when the agent doesn't say. */
export const decodeConfigOptions = (response: unknown): ReadonlyArray<SessionConfigOption> =>
  Option.match(decodeSetConfigOptionResult(response), {
    onNone: () => [],
    onSome: (result) => result.configOptions ?? [],
  });

const decodeThinkingLevel = Schema.decodeUnknownOption(ThinkingLevel);

/** An option's choices, with any groups flattened. */
export const choicesOf = (option: SessionConfigOption): ReadonlyArray<ConfigOptionValue> =>
  (option.options ?? []).flatMap((entry) => ("options" in entry ? entry.options : [entry]));

export const findModelConfigOption = (configOptions: ReadonlyArray<SessionConfigOption>) =>
  configOptions.find((option) => option.category === "model" || option.id === "model");

/** The thinking levels a session offers for `modelId`; empty when it can't be set. */
export const thinkingLevelsOf = (
  configOptions: ReadonlyArray<SessionConfigOption>,
  modelId: string,
  variantIds: ReadonlyArray<string>,
): ReadonlyArray<ThinkingLevel> => {
  const option = configOptions.find(isThoughtLevelOption);
  if (Predicate.isUndefined(option)) return [];
  const offered = Predicate.isUndefined(option.options)
    ? THINKING_LEVEL_ORDER
    : choicesOf(option).flatMap((choice) =>
        Option.toArray(decodeThinkingLevel(choice.value ?? choice.id)),
      );
  return Option.match(thinkingLevelsFromVariants(modelId, variantIds), {
    onNone: () => offered,
    onSome: (levels) => offered.filter((level) => levels.includes(level)),
  });
};

const SessionModelsSchema = Schema.Struct({
  currentModelId: Schema.optionalKey(Schema.String),
  availableModels: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        modelId: Schema.String,
        name: Schema.optionalKey(Schema.String),
        description: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

const SessionModesSchema = Schema.Struct({
  currentModeId: Schema.optionalKey(Schema.String),
  availableModes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
      }),
    ),
  ),
});

const SessionSetupResultSchema = Schema.Struct({
  sessionId: Schema.optionalKey(SessionId),
  models: Schema.optionalKey(SessionModelsSchema),
  modes: Schema.optionalKey(SessionModesSchema),
  configOptions: Schema.optionalKey(Schema.Array(SessionConfigOptionSchema)),
});
export type SessionSetupResult = typeof SessionSetupResultSchema.Type;
export const decodeSessionSetupResult = Schema.decodeUnknownEffect(SessionSetupResultSchema);

const SessionPromptResultSchema = Schema.Struct({
  stopReason: Schema.optionalKey(Schema.String),
});
const decodeSessionPromptResult = Schema.decodeUnknownEffect(SessionPromptResultSchema);

const PermissionOptionSchema = Schema.Struct({
  optionId: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
});
type PermissionOption = typeof PermissionOptionSchema.Type;

const PermissionParamsSchema = Schema.Struct({
  options: Schema.optionalKey(Schema.Array(PermissionOptionSchema)),
});
const decodePermissionParams = Schema.decodeUnknownEffect(PermissionParamsSchema);

const TextContentSchema = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
});
const decodeTextContent = Schema.decodeUnknownEffect(TextContentSchema);

const ContentWrapperSchema = Schema.Struct({
  type: Schema.Literal("content"),
  content: Schema.Unknown,
});
const decodeContentWrapper = Schema.decodeUnknownOption(ContentWrapperSchema);

const LooseTextSchema = Schema.Struct({
  text: Schema.String,
});
const decodeLooseText = Schema.decodeUnknownOption(LooseTextSchema);

const NonNegativeFinite = Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));
const PositiveFinite = Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)));

const UsageUpdateSchema = Schema.Struct({
  used: NonNegativeFinite,
  size: Schema.optionalKey(Schema.Unknown),
});
const decodeUsageUpdate = Schema.decodeUnknownOption(UsageUpdateSchema);
const decodePositiveFinite = Schema.decodeUnknownOption(PositiveFinite);

const decodeToolCallId = Schema.decodeUnknownEffect(ToolCallId);
const decodeNonEmptyString = Schema.decodeUnknownEffect(Schema.NonEmptyString);
const decodeNonBlank = Schema.decodeUnknownEffect(NonBlankString);

export type AcpHarness =
  | { readonly tag: "Gemini"; readonly id: "gemini"; readonly command: "agy acp" }
  | { readonly tag: "OpenCode"; readonly id: "opencode"; readonly command: "opencode acp" };

type FailTurn = (message: string) => HarnessError;

/** For agents that take no system prompt. */
const promptWithRole = (request: TurnRequest): string =>
  Predicate.isNotUndefined(request.systemPrompt)
    ? `[Role & Instructions]\n${request.systemPrompt}\n\n[User Request]\n${request.prompt}`
    : request.prompt;

export const spawnAcpCommand = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
): Effect.Effect<AcpProcess, PlatformError.PlatformError, Scope.Scope> =>
  Effect.gen(function* () {
    const handle = yield* spawner.spawn(
      ChildProcess.make(command, [...args], {
        cwd,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        // Signal only the agent, so background processes it started outlive the turn.
        detached: false,
        // Without this, closing waits forever on an agent that ignores SIGTERM.
        forceKillAfter: "3 seconds",
      }),
    );

    const stderrRef = yield* Ref.make("");
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Ref.update(stderrRef, (prev) => {
          const next = prev + chunk;
          return next.length > MAX_STDERR_BYTES ? next.slice(next.length - MAX_STDERR_BYTES) : next;
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );

    const stdinQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    yield* Effect.acquireRelease(
      Stream.fromQueue(stdinQueue).pipe(Stream.run(handle.stdin), Effect.ignore, Effect.forkDetach),
      (writerFiber) =>
        Queue.end(stdinQueue).pipe(
          Effect.andThen(Fiber.await(writerFiber).pipe(Effect.timeoutOption("250 millis"))),
          Effect.andThen(Fiber.interrupt(writerFiber)),
        ),
    );

    const encoder = new TextEncoder();
    const send = (message: Record<string, unknown>): Effect.Effect<void> =>
      encodeJsonMessage(message).pipe(
        Effect.flatMap((line) => Queue.offer(stdinQueue, encoder.encode(`${line}\n`))),
        Effect.ignore,
      );

    return {
      lines: handle.stdout.pipe(Stream.decodeText(), Stream.splitLines),
      send,
      getStderr: Ref.get(stderrRef).pipe(Effect.map((s) => s.trim())),
    };
  });

const appendStderrDetail = (message: string, proc: AcpProcess): Effect.Effect<string> =>
  Predicate.isNotUndefined(proc.getStderr)
    ? proc.getStderr.pipe(
        Effect.map((stderr) => (stderr.length > 0 ? `${message} (stderr: ${stderr})` : message)),
      )
    : Effect.succeed(message);

export const waitForResponse = Effect.fnUntraced(function* (
  frameQueue: Queue.Dequeue<JsonRpcFrame, HarnessError | Cause.Done>,
  expectedId: number,
  proc: AcpProcess,
  toTurnFailed: FailTurn,
  onFrame: (frame: JsonRpcFrame) => Effect.Effect<void> = () => Effect.void,
): Effect.fn.Return<unknown, HarnessError> {
  while (true) {
    const frame = yield* Queue.take(frameQueue).pipe(
      Effect.catchTag("Done", () =>
        appendStderrDetail(`ACP stream ended before response for request ${expectedId}`, proc).pipe(
          Effect.flatMap((detail) => Effect.fail(toTurnFailed(detail))),
        ),
      ),
    );
    yield* onFrame(frame);
    const matched = Match.value(frame).pipe(
      Match.tagsExhaustive({
        ErrorResponse: (res) =>
          res.id === expectedId
            ? Option.some(
                Effect.fail(toTurnFailed(res.error.message ?? `ACP request ${expectedId} failed`)),
              )
            : Option.none(),
        SuccessResponse: (res) =>
          res.id === expectedId ? Option.some(Effect.succeed(res.result)) : Option.none(),
        Request: () => Option.none(),
        Notification: () => Option.none(),
        Unknown: () => Option.none(),
      }),
    );
    if (Option.isSome(matched)) {
      return yield* matched.value;
    }
  }
});

/**
 * ACP allows null for optional tool-call fields, so read each one on its own:
 * one unusable field must not hide the rest from the person approving the call.
 */
const toolNameOf = (toolCall: Record<string, unknown>): string =>
  Predicate.isString(toolCall.title)
    ? toolCall.title
    : Predicate.isString(toolCall.kind)
      ? toolCall.kind
      : "tool";

const extractPermissionPrompt = (
  params: unknown,
): { readonly name: string; readonly input: unknown; readonly openCodeToolName?: string } => {
  if (!Predicate.isObject(params)) return { name: "tool", input: {} };
  const toolCall = Predicate.isObject(params.toolCall) ? params.toolCall : params;
  const prompt = {
    name: toolNameOf(toolCall).trim() || "tool",
    input: toolCall.rawInput ?? {},
  };
  if (toolCall.kind === "execute") return prompt;
  return {
    ...prompt,
    openCodeToolName: Predicate.isString(toolCall.name) ? toolCall.name : prompt.name,
  };
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * ACP does not standardize how MCP tool identity appears in a permission
 * request, so match the title conservatively: the exact tool name, optionally
 * prefixed by the server name (`server__tool`, `mcp__server__tool`,
 * `server/tool`, `server.tool`, `server:tool`) and optionally followed by a
 * parenthesized suffix. A shell command merely mentioning a tool name never matches.
 */
export const isTrustedAcpToolTitle = (
  title: string,
  servers: ReadonlyArray<McpServerSpec>,
): boolean => {
  const normalized = title.trim().toLowerCase();
  return servers.some((server) =>
    server.trustedTools.some((tool) => {
      const pattern = new RegExp(
        `^(?:mcp__)?(?:${escapeRegExp(server.name)}(?:__|/|\\.|:)\\s*)?${escapeRegExp(tool.toLowerCase())}(?:\\s*\\(.*\\))?$`,
      );
      return pattern.test(normalized);
    }),
  );
};

/** ACP `McpServerHttp` wire shape for `session/new`, `session/resume`, `session/load`. */
const toAcpMcpServers = (servers: ReadonlyArray<McpServerSpec>) =>
  servers.map((server) => ({
    type: "http",
    name: server.name,
    url: server.url,
    headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })),
  }));

const selectAllowOptionId = (options: ReadonlyArray<PermissionOption>): string => {
  const exactKind = options.find(
    (opt) => Predicate.isString(opt.optionId) && opt.kind === "allow_once",
  );
  if (Predicate.isString(exactKind?.optionId)) return exactKind.optionId;

  const exactId = options.find((opt) => opt.optionId === "allow_once");
  if (Predicate.isString(exactId?.optionId)) return exactId.optionId;

  const fallback = options.find(
    (opt) =>
      Predicate.isString(opt.optionId) &&
      ((Predicate.isString(opt.kind) && opt.kind.startsWith("allow")) ||
        opt.optionId.startsWith("allow")),
  );
  return fallback?.optionId ?? "allow_once";
};

const selectRejectOptionId = (options: ReadonlyArray<PermissionOption>): Option.Option<string> => {
  const exactKind = options.find(
    (opt) => Predicate.isString(opt.optionId) && opt.kind === "reject_once",
  );
  if (Predicate.isString(exactKind?.optionId)) return Option.some(exactKind.optionId);

  const exactId = options.find(
    (opt) => opt.optionId === "reject_once" || opt.optionId === "deny_once",
  );
  if (Predicate.isString(exactId?.optionId)) return Option.some(exactId.optionId);

  const fallback = options.find(
    (opt) =>
      Predicate.isString(opt.optionId) &&
      Predicate.isString(opt.kind) &&
      opt.kind.startsWith("reject"),
  );
  return Predicate.isString(fallback?.optionId) ? Option.some(fallback.optionId) : Option.none();
};

const sendSelectedPermission = (
  proc: AcpProcess,
  id: number | string,
  optionId: string,
): Effect.Effect<void> =>
  proc.send({
    jsonrpc: "2.0",
    id,
    result: {
      outcome: {
        outcome: "selected",
        optionId,
      },
    },
  });

const decodeShellInput = Schema.decodeUnknownOption(
  Schema.Struct({
    command: Schema.optionalKey(Schema.String),
    CommandLine: Schema.optionalKey(Schema.String),
    cwd: Schema.optionalKey(Schema.String),
    workdir: Schema.optionalKey(Schema.String),
    Cwd: Schema.optionalKey(Schema.String),
  }),
);
const decodeEditInput = Schema.decodeUnknownOption(
  Schema.Struct({
    path: Schema.optionalKey(Schema.String),
    filePath: Schema.optionalKey(Schema.String),
    file_path: Schema.optionalKey(Schema.String),
    TargetFile: Schema.optionalKey(Schema.String),
  }),
);

/**
 * What "always allow" covers for a permission request; none when the request doesn't say
 * precisely enough what would run. Titles alone don't: OpenCode calls any two-file patch
 * "2 files". The agent's own "always" option goes unused because OpenCode remembers it for
 * the whole project, not just this conversation.
 */
const alwaysAllowOf = (params: unknown): Option.Option<AlwaysAllowOffer> => {
  if (!Predicate.isObject(params)) return Option.none();
  const toolCall = Predicate.isObject(params.toolCall) ? params.toolCall : params;
  const { kind, title, rawInput } = toolCall;
  const offer = (label: string, subject: string) =>
    Option.all({
      label: trimmedText(`${label} for this conversation`),
      kind: trimmedText(Predicate.isString(kind) ? kind : "other"),
      subject: trimmedText(subject),
    }).pipe(
      Option.map((fields) =>
        AlwaysAllowOffer.make({
          label: fields.label,
          grants: [AcpAllowCallGrant.make({ kind: fields.kind, subject: fields.subject })],
        }),
      ),
    );

  if (kind === "execute") {
    return Option.flatMap(decodeShellInput(rawInput), (input) => {
      const command = input.command ?? input.CommandLine;
      const folder = input.cwd ?? input.workdir ?? input.Cwd ?? "";
      return Predicate.isUndefined(command)
        ? Option.none()
        : offer("Allow this exact command", JSON.stringify([command, folder]));
    });
  }
  if (kind === "edit") {
    return Option.flatMap(decodeEditInput(rawInput), (input) => {
      const path = input.path ?? input.filePath ?? input.file_path ?? input.TargetFile;
      return Predicate.isUndefined(path) ? Option.none() : offer(`Allow edits to "${path}"`, path);
    });
  }
  return Predicate.isString(title) && Predicate.isObject(rawInput)
    ? offer(`Allow "${title}" with this exact input`, JSON.stringify([title, rawInput]))
    : Option.none();
};

const sendCancelledPermission = (proc: AcpProcess, id: number | string): Effect.Effect<void> =>
  proc.send({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });

const sendDenyPermission = (
  proc: AcpProcess,
  id: number | string,
  options: ReadonlyArray<PermissionOption>,
): Effect.Effect<void> => {
  const rejectOptionId = selectRejectOptionId(options);
  if (Option.isSome(rejectOptionId)) {
    return sendSelectedPermission(proc, id, rejectOptionId.value);
  }
  return sendCancelledPermission(proc, id);
};

/** Handles `session/request_permission` whose `toolCallId` starts with `interaction_`. */
const replyInteractionQuestion = Effect.fnUntraced(function* (
  proc: AcpProcess,
  id: number | string,
  toolCallId: string,
  title: string | undefined,
  options: ReadonlyArray<PermissionOption>,
  onRequest?: UserRequestHandler,
): Effect.fn.Return<void> {
  if (Predicate.isUndefined(onRequest) || options.length === 0) {
    yield* sendCancelledPermission(proc, id);
    return;
  }

  const optionIds: Array<string> = [];
  const names: Array<NonBlankString> = [];
  for (const { optionId = "", name = "" } of options) {
    const label = Option.orElse(trimmedText(name), () => trimmedText(optionId));
    if (Option.isNone(label) || optionId.length === 0 || optionIds.includes(optionId)) {
      yield* sendCancelledPermission(proc, id);
      return;
    }
    optionIds.push(optionId);
    names.push(label.value);
  }
  const labels = distinctLabels(names);

  const questionId = yield* decodeNonBlank(toolCallId).pipe(Effect.orDie);
  const questionText = Option.getOrElse(trimmedText(title ?? ""), () =>
    NonBlankString.make("Choose an option."),
  );
  const item = QuestionItem.make({
    id: questionId,
    header: NonBlankString.make("Question"),
    question: questionText,
    options: labels.map((label) => QuestionOption.make({ label })),
    multiSelect: false,
    allowFreeText: false,
  });

  const response = yield* onRequest(QuestionPrompt.make({ questions: [item] }));
  if (response._tag !== "Answered") {
    yield* sendCancelledPermission(proc, id);
    return;
  }
  const answer = response.answers.find((a) => a.questionId === questionId);
  const chosen = answer?.selectedLabels[0];
  const optionId = optionIds[labels.findIndex((label) => label === chosen)];
  if (Predicate.isNotUndefined(optionId)) {
    yield* sendSelectedPermission(proc, id, optionId);
  } else {
    yield* sendCancelledPermission(proc, id);
  }
});

const replyElicitation = Effect.fnUntraced(function* (
  proc: AcpProcess,
  id: number | string,
  params: unknown,
  harnessId: AcpHarness["id"],
  onRequest?: UserRequestHandler,
): Effect.fn.Return<void> {
  // Declining cancels OpenCode's whole turn; an empty form tells it the question went unanswered.
  const unanswered: ElicitationResponse =
    harnessId === "opencode" ? { action: "accept", content: {} } : { action: "decline" };
  const parsed = parseAcpElicitationForm(params);
  if (Option.isNone(parsed) || Predicate.isUndefined(onRequest)) {
    yield* proc.send({ jsonrpc: "2.0", id, result: unanswered });
    return;
  }
  const response = yield* onRequest(QuestionPrompt.make({ questions: parsed.value.questions }));
  const answered =
    response._tag === "Answered" ? parsed.value.buildResponse(response.answers) : unanswered;
  // Cancelling would end the turn just like declining.
  const result = answered.action === "accept" ? answered : unanswered;
  yield* proc.send({ jsonrpc: "2.0", id, result });
});

/** The question in a permission request whose `toolCallId` starts with `interaction_`. */
const interactionQuestionOf = (
  params: unknown,
): Option.Option<{ readonly toolCallId: string; readonly title: string | undefined }> => {
  if (!Predicate.isObject(params) || !Predicate.isObject(params.toolCall)) return Option.none();
  const { toolCallId, title } = params.toolCall;
  return Predicate.isString(toolCallId) && toolCallId.startsWith("interaction_")
    ? Option.some({ toolCallId, title: Predicate.isString(title) ? title : undefined })
    : Option.none();
};

const replyPermission = Effect.fnUntraced(function* (
  proc: AcpProcess,
  id: number | string,
  params: unknown,
  mode: PermissionMode,
  mcpServers: ReadonlyArray<McpServerSpec>,
  harnessId: AcpHarness["id"],
  grantsRef: Ref.Ref<ReadonlyArray<SessionGrant>>,
  onRequest?: UserRequestHandler,
): Effect.fn.Return<void> {
  const parsed = yield* decodePermissionParams(params ?? {}).pipe(Effect.option);
  const options = Option.isSome(parsed) ? (parsed.value.options ?? []) : [];

  // `agy` asks some questions this way. They always reach the user, even in auto and plan modes.
  const question = interactionQuestionOf(params);
  if (Option.isSome(question)) {
    const { toolCallId, title } = question.value;
    yield* replyInteractionQuestion(proc, id, toolCallId, title, options, onRequest);
    return;
  }

  const prompt = extractPermissionPrompt(params);
  // OpenCode namespaces imported tools as server_tool. Use its tool name when
  // present because newer versions can use a human-readable permission title.
  const trusted =
    harnessId === "opencode"
      ? mcpServers.some((server) =>
          server.trustedTools.some(
            (tool) =>
              prompt.openCodeToolName === `${server.name}_${tool.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
          ),
        )
      : isTrustedAcpToolTitle(prompt.name, mcpServers);

  if (trusted) {
    yield* sendSelectedPermission(proc, id, selectAllowOptionId(options));
    return;
  }

  if (mode === "plan") {
    yield* sendDenyPermission(proc, id, options);
    return;
  }

  if (mode === "auto") {
    yield* sendSelectedPermission(proc, id, selectAllowOptionId(options));
    return;
  }

  const alwaysAllow = alwaysAllowOf(params);
  const grants = yield* Ref.get(grantsRef);
  // Merging adds nothing when the conversation already has the grant.
  const alreadyAllowed = Option.exists(
    alwaysAllow,
    (offer) => mergeSessionGrants(grants, offer.grants).length === grants.length,
  );

  if (!alreadyAllowed && Predicate.isNotUndefined(onRequest)) {
    const toolName = yield* decodeNonBlank(prompt.name).pipe(Effect.orDie);
    const response = yield* onRequest(
      Option.match(alwaysAllow, {
        onNone: () => ApprovalPrompt.make({ toolName, input: prompt.input }),
        onSome: (offer) =>
          ApprovalPrompt.make({ toolName, input: prompt.input, alwaysAllow: offer }),
      }),
    );
    if (response._tag !== "Allow" && response._tag !== "AllowAlways") {
      yield* sendDenyPermission(proc, id, options);
      return;
    }
    if (response._tag === "AllowAlways" && Option.isSome(alwaysAllow)) {
      yield* Ref.set(grantsRef, mergeSessionGrants(grants, alwaysAllow.value.grants));
    }
  }

  yield* sendSelectedPermission(proc, id, selectAllowOptionId(options));
});

const extractAcpContentText = (content: unknown): string => {
  if (Predicate.isString(content)) return content;
  if (Array.isArray(content)) {
    const parts: Array<string> = [];
    for (const item of content) {
      const text = extractAcpContentText(item);
      if (text.length > 0) parts.push(text);
    }
    return parts.join("\n");
  }
  const wrapper = decodeContentWrapper(content);
  if (Option.isSome(wrapper)) {
    return extractAcpContentText(wrapper.value.content);
  }
  const textBlock = decodeLooseText(content);
  if (Option.isSome(textBlock)) {
    return textBlock.value.text;
  }
  return "";
};

const resolveToolName = (
  update: Record<string, unknown>,
  toTurnFailed: FailTurn,
): Effect.Effect<string, HarnessError> =>
  decodeNonEmptyString(toolNameOf(update)).pipe(
    Effect.mapError((err) => toTurnFailed(`Invalid ACP tool name: ${String(err)}`)),
  );

type ToolStartedEvent = typeof ToolStarted.Type;

const mapSessionUpdate = Effect.fnUntraced(function* (
  params: Record<string, unknown>,
  toTurnFailed: FailTurn,
  toolCallsRef: Ref.Ref<ReadonlyMap<string, ToolStartedEvent>>,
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
    const name = yield* resolveToolName(update, toTurnFailed);
    const started = ToolStarted.make({ toolCallId, name, input: update.rawInput ?? {} });
    yield* Ref.update(toolCallsRef, (calls) => new Map(calls).set(toolCallId, started));
    return [started];
  }

  if (kind === "tool_call_update") {
    const toolCallId = yield* decodeToolCallId(update.toolCallId).pipe(
      Effect.mapError((err) => toTurnFailed(`Invalid ACP toolCallId: ${String(err)}`)),
    );
    if (update.status !== "completed" && update.status !== "failed") {
      // OpenCode announces a call before its input is known, then repeats the input on progress.
      const started = (yield* Ref.get(toolCallsRef)).get(toolCallId);
      if (
        Predicate.isUndefined(started) ||
        !Predicate.isObject(update.rawInput) ||
        Equal.equals(started.input, update.rawInput)
      ) {
        return [];
      }
      const updated = ToolStarted.make({ toolCallId, name: started.name, input: update.rawInput });
      yield* Ref.update(toolCallsRef, (calls) => new Map(calls).set(toolCallId, updated));
      return [updated];
    }
    const contentText = extractAcpContentText(update.content).trim();
    if (update.status === "failed") {
      const error =
        Predicate.isString(update.error) && update.error.length > 0
          ? update.error
          : contentText.length > 0
            ? contentText
            : Predicate.isString(update.detail) && update.detail.length > 0
              ? update.detail
              : "Tool execution failed";
      return [ToolFailed.make({ toolCallId, error })];
    }
    const detail =
      Predicate.isString(update.detail) && update.detail.length > 0
        ? update.detail
        : contentText.length > 0
          ? contentText
          : undefined;
    return [
      Predicate.isNotUndefined(detail)
        ? ToolSucceeded.make({ toolCallId, detail })
        : ToolSucceeded.make({ toolCallId }),
    ];
  }

  if (kind === "usage_update") {
    const parsed = decodeUsageUpdate(update);
    if (Option.isSome(parsed)) {
      const maxTokens = decodePositiveFinite(parsed.value.size);
      const usage = Option.isSome(maxTokens)
        ? ContextUsage.make({ usedTokens: parsed.value.used, maxTokens: maxTokens.value })
        : ContextUsage.make({ usedTokens: parsed.value.used });
      return [ContextUsageUpdated.make({ usage })];
    }
    return [];
  }

  return [];
});

const mapPromptStopReason = (
  stopReason: string | undefined,
  sessionId: SessionId,
  toTurnFailed: FailTurn,
): Effect.Effect<ReadonlyArray<HarnessEvent>, HarnessError> => {
  if (Predicate.isUndefined(stopReason) || stopReason === "end_turn") {
    return Effect.succeed([TurnCompleted.make({ sessionId })]);
  }
  if (stopReason === "cancelled") {
    return Effect.fail(toTurnFailed("Turn cancelled"));
  }
  if (stopReason === "refusal") {
    return Effect.fail(toTurnFailed("Turn refused by agent"));
  }
  if (stopReason === "error") {
    return Effect.fail(toTurnFailed("Turn failed with error stop reason"));
  }
  return Effect.fail(toTurnFailed(`Turn ended with stopReason: ${stopReason}`));
};

const NO_EVENTS: ReadonlyArray<HarnessEvent> = [];
const noEvents: Effect.Effect<ReadonlyArray<HarnessEvent>> = Effect.succeed(NO_EVENTS);

const mapFrame = Effect.fnUntraced(function* (
  frame: JsonRpcFrame,
  proc: AcpProcess,
  sessionId: SessionId,
  promptRequestId: number,
  mode: PermissionMode,
  mcpServers: ReadonlyArray<McpServerSpec>,
  activeSessionRef: Ref.Ref<Option.Option<SessionId>>,
  harnessId: AcpHarness["id"],
  toTurnFailed: FailTurn,
  grantsRef: Ref.Ref<ReadonlyArray<SessionGrant>>,
  toolCallsRef: Ref.Ref<ReadonlyMap<string, ToolStartedEvent>>,
  onRequest?: UserRequestHandler,
): Effect.fn.Return<ReadonlyArray<HarnessEvent>, HarnessError> {
  return yield* Match.value(frame).pipe(
    Match.tagsExhaustive({
      Request: (req) =>
        Effect.gen(function* () {
          if (req.method === "session/request_permission") {
            yield* replyPermission(
              proc,
              req.id,
              req.params,
              mode,
              mcpServers,
              harnessId,
              grantsRef,
              onRequest,
            );
          } else if (req.method === "elicitation/create") {
            yield* replyElicitation(proc, req.id, req.params, harnessId, onRequest);
          } else {
            yield* proc.send({
              jsonrpc: "2.0",
              id: req.id,
              error: {
                code: -32601,
                message: `Method not found: ${req.method}`,
              },
            });
          }
          return NO_EVENTS;
        }),
      Notification: (notif) =>
        notif.method === "session/update" && Predicate.isNotUndefined(notif.params)
          ? mapSessionUpdate(notif.params, toTurnFailed, toolCallsRef)
          : noEvents,
      ErrorResponse: (res) =>
        res.id === promptRequestId
          ? Effect.gen(function* () {
              yield* Ref.set(activeSessionRef, Option.none());
              const raw = res.error.message ?? "ACP prompt failed";
              return yield* toTurnFailed(detectUsageLimitFailure(harnessId, raw) ?? raw);
            })
          : noEvents,
      SuccessResponse: (res) =>
        res.id === promptRequestId
          ? Effect.gen(function* () {
              yield* Ref.set(activeSessionRef, Option.none());
              const parsed = yield* decodeSessionPromptResult(res.result ?? {}).pipe(Effect.option);
              const stopReason = Option.isSome(parsed) ? parsed.value.stopReason : undefined;
              return yield* mapPromptStopReason(stopReason, sessionId, toTurnFailed);
            })
          : noEvents,
      Unknown: () => noEvents,
    }),
  );
});

const PLAN_MODE_IDS = ["plan", "read_only", "read-only"] as const;

const pickPlanModeId = (ids: ReadonlyArray<string | undefined>): string | undefined => {
  for (const preferred of PLAN_MODE_IDS) {
    if (ids.includes(preferred)) return preferred;
  }
  return undefined;
};

const configureSessionModelAndMode = Effect.fnUntraced(function* (
  proc: AcpProcess,
  frameQueue: Queue.Dequeue<JsonRpcFrame, HarnessError | Cause.Done>,
  sessionId: SessionId,
  setupResult: SessionSetupResult,
  target: Exclude<HarnessTarget, { readonly _tag: "Claude" }>,
  requestedMode: PermissionMode,
  nextId: Effect.Effect<number>,
  toTurnFailed: FailTurn,
): Effect.fn.Return<void, HarnessError> {
  let configOptions = setupResult.configOptions ?? [];
  const requestedModel = target.model;

  const modelConfigOption = findModelConfigOption(configOptions);
  if (requestedModel !== "default" && Predicate.isNotUndefined(modelConfigOption)) {
    if (modelConfigOption.currentValue !== requestedModel) {
      const id = yield* nextId;
      yield* proc.send({
        jsonrpc: "2.0",
        id,
        method: "session/set_config_option",
        params: { sessionId, configId: modelConfigOption.id, value: requestedModel },
      });
      const response = yield* waitForResponse(frameQueue, id, proc, toTurnFailed);
      // The other options can depend on the model, such as which thinking levels it has.
      const updated = decodeConfigOptions(response);
      if (updated.length > 0) configOptions = updated;
    }
  } else if (
    requestedModel !== "default" &&
    Predicate.isNotUndefined(setupResult.models) &&
    setupResult.models.currentModelId !== requestedModel
  ) {
    const id = yield* nextId;
    yield* proc.send({
      jsonrpc: "2.0",
      id,
      method: "session/set_model",
      params: { sessionId, modelId: requestedModel },
    });
    yield* waitForResponse(frameQueue, id, proc, toTurnFailed);
  } else if (
    target._tag === "OpenCode" &&
    requestedModel !== "default" &&
    Predicate.isUndefined(setupResult.models)
  ) {
    return yield* toTurnFailed("OpenCode did not advertise model selection");
  }

  const thinkingOption = configOptions.find(isThoughtLevelOption);
  const thinkingLevel = clampThinkingLevel(
    target.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
    thinkingLevelsOf(
      configOptions,
      requestedModel,
      (setupResult.models?.availableModels ?? []).map((model) => model.modelId),
    ),
  );
  if (
    Predicate.isNotUndefined(thinkingOption) &&
    Predicate.isNotUndefined(thinkingLevel) &&
    thinkingOption.currentValue !== thinkingLevel
  ) {
    const id = yield* nextId;
    yield* proc.send({
      jsonrpc: "2.0",
      id,
      method: "session/set_config_option",
      params: { sessionId, configId: thinkingOption.id, value: thinkingLevel },
    });
    yield* waitForResponse(frameQueue, id, proc, toTurnFailed);
  }

  if (target._tag === "OpenCode") {
    const modeOption = configOptions.find(
      (option) => option.category === "mode" || option.id === "mode",
    );
    const currentMode = modeOption?.currentValue ?? setupResult.modes?.currentModeId;
    const modeId =
      requestedMode === "plan" ? "plan" : currentMode === "plan" ? "build" : currentMode;
    if (modeId === currentMode) return;

    const id = yield* nextId;
    if (Predicate.isNotUndefined(modeOption)) {
      yield* proc.send({
        jsonrpc: "2.0",
        id,
        method: "session/set_config_option",
        params: { sessionId, configId: modeOption.id, value: modeId },
      });
    } else {
      yield* proc.send({
        jsonrpc: "2.0",
        id,
        method: "session/set_mode",
        params: { sessionId, modeId },
      });
    }
    yield* waitForResponse(frameQueue, id, proc, toTurnFailed);
    return;
  }

  if (requestedMode === "plan") {
    const modeConfigOption = configOptions.find(
      (opt) => opt.category === "mode" || opt.id === "mode",
    );
    if (Predicate.isNotUndefined(modeConfigOption)) {
      const planValue = Predicate.isNotUndefined(modeConfigOption.options)
        ? pickPlanModeId(choicesOf(modeConfigOption).map((choice) => choice.value ?? choice.id))
        : "plan";
      if (Predicate.isString(planValue) && modeConfigOption.currentValue !== planValue) {
        const id = yield* nextId;
        yield* proc.send({
          jsonrpc: "2.0",
          id,
          method: "session/set_config_option",
          params: { sessionId, configId: modeConfigOption.id, value: planValue },
        });
        yield* waitForResponse(frameQueue, id, proc, toTurnFailed);
      }
    } else if (Predicate.isNotUndefined(setupResult.modes)) {
      const availableModes = setupResult.modes.availableModes ?? [];
      const planModeId = pickPlanModeId(availableModes.map((m) => m.id));
      if (Predicate.isString(planModeId) && setupResult.modes.currentModeId !== planModeId) {
        const id = yield* nextId;
        yield* proc.send({
          jsonrpc: "2.0",
          id,
          method: "session/set_mode",
          params: { sessionId, modeId: planModeId },
        });
        yield* waitForResponse(frameQueue, id, proc, toTurnFailed);
      }
    }
  }
});

const establishSession = Effect.fnUntraced(function* (
  proc: AcpProcess,
  frameQueue: Queue.Dequeue<JsonRpcFrame, HarnessError | Cause.Done>,
  sessionReqId: number,
  existingSessionId: SessionId | undefined,
  agentCapabilities: (typeof InitializeResultSchema.Type)["agentCapabilities"],
  sessionParams: Record<string, unknown>,
  command: AcpHarness["command"],
  toTurnFailed: FailTurn,
): Effect.fn.Return<
  { readonly sessionId: SessionId; readonly setupResult: SessionSetupResult },
  HarnessError
> {
  if (Predicate.isNotUndefined(existingSessionId)) {
    const supportsResume = isCapabilityAdvertised(agentCapabilities?.sessionCapabilities?.resume);
    const supportsLoad = agentCapabilities?.loadSession === true;
    const method = supportsResume
      ? "session/resume"
      : supportsLoad
        ? "session/load"
        : "session/resume";
    yield* proc.send({
      jsonrpc: "2.0",
      id: sessionReqId,
      method,
      params: { ...sessionParams, sessionId: existingSessionId },
    });
    const resumeRes = yield* waitForResponse(frameQueue, sessionReqId, proc, toTurnFailed);
    const decoded = yield* decodeSessionSetupResult(resumeRes ?? {}).pipe(Effect.option);
    const setupResult = Option.isSome(decoded) ? decoded.value : {};
    return { sessionId: setupResult.sessionId ?? existingSessionId, setupResult };
  }

  yield* proc.send({
    jsonrpc: "2.0",
    id: sessionReqId,
    method: "session/new",
    params: sessionParams,
  });
  const sessionRes = yield* waitForResponse(frameQueue, sessionReqId, proc, toTurnFailed);
  const setupResult = yield* decodeSessionSetupResult(sessionRes).pipe(
    Effect.mapError((err) =>
      toTurnFailed(`Invalid session/new response from ${command}: ${String(err)}`),
    ),
  );
  if (Predicate.isUndefined(setupResult.sessionId)) {
    return yield* toTurnFailed(`Missing sessionId in session/new response from ${command}`);
  }
  return { sessionId: setupResult.sessionId, setupResult };
});

const ACP_FORK_TIMEOUT = Duration.seconds(30);

export const failTurnOf =
  (harness: AcpHarness): FailTurn =>
  (message) =>
    new HarnessError({ reason: new TurnFailed({ harness: harness.id, message }) });

const appendSystemPromptMeta = (systemPrompt: string) => ({
  antigravity: { systemPrompt: { append: systemPrompt } },
});

/** Starts the agent for the surrounding scope and completes the ACP `initialize` handshake. */
export const startAcp = Effect.fnUntraced(function* (
  harness: AcpHarness,
  spawnFn: AcpSpawnFn,
  cwd: string,
  toTurnFailed: FailTurn,
) {
  const toStartupFailed = (cause: unknown) =>
    new HarnessError({
      reason: new StartupFailed({
        harness: harness.id,
        message: `Failed to start ${harness.command}: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
      }),
    });
  const proc = yield* Effect.try({
    try: () => spawnFn(cwd),
    catch: toStartupFailed,
  }).pipe(Effect.flatMap(Effect.mapError(toStartupFailed)));

  const frameQueue = yield* proc.lines.pipe(
    Stream.mapError((cause) =>
      toTurnFailed(Predicate.isError(cause) ? cause.message : String(cause)),
    ),
    Stream.map((line) => line.trim()),
    Stream.filter((line) => line.length > 0),
    Stream.mapEffect((line) =>
      decodeJsonRpcLine(line).pipe(
        Effect.mapError((err) => toTurnFailed(`Invalid ACP JSON-RPC frame: ${String(err)}`)),
      ),
    ),
    Stream.toQueue({ capacity: "unbounded" }),
  );

  const requestSeqRef = yield* Ref.make(0);
  const nextId = Ref.updateAndGet(requestSeqRef, (n) => n + 1);

  const initId = yield* nextId;
  yield* proc.send({
    jsonrpc: "2.0",
    id: initId,
    method: "initialize",
    params: { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } },
  });
  const initRes = yield* waitForResponse(frameQueue, initId, proc, toTurnFailed);
  const initParsed = yield* decodeInitializeResult(initRes ?? {}).pipe(Effect.option);
  const agentCapabilities = Option.isSome(initParsed)
    ? initParsed.value.agentCapabilities
    : undefined;
  return { proc, frameQueue, nextId, initRes, agentCapabilities };
});

/** Build a harness backed by a newline-delimited ACP subprocess. */
export const makeAcpAdapter = (
  harness: AcpHarness,
  spawnFn: AcpSpawnFn,
): HarnessAdapter["Service"] => ({
  forkSession: Effect.fn("AcpAdapter.forkSession")(function* (request: ForkRequest) {
    const toTurnFailed = failTurnOf(harness);
    if (request._tag !== harness.tag) {
      return yield* new HarnessError({
        reason: new InvalidConfig({
          harness: harness.id,
          message: `${harness.tag}Adapter cannot fork target "${request._tag}"`,
        }),
      });
    }

    return yield* Effect.gen(function* () {
      const { proc, frameQueue, nextId, initRes, agentCapabilities } = yield* startAcp(
        harness,
        spawnFn,
        request.cwd,
        toTurnFailed,
      );
      if (!isCapabilityAdvertised(agentCapabilities?.sessionCapabilities?.fork)) {
        return yield* new HarnessError({
          reason: new InvalidConfig({
            harness: harness.id,
            message: `This version of ${harness.command} cannot fork conversations`,
          }),
        });
      }

      const params: Record<string, unknown> = {
        sessionId: request.sessionId,
        cwd: request.cwd,
        mcpServers: [],
      };
      if (
        request._tag === "Gemini" &&
        advertisesSystemPromptAppend(initRes) &&
        Predicate.isNotUndefined(request.systemPrompt)
      ) {
        params._meta = appendSystemPromptMeta(request.systemPrompt);
      }

      const id = yield* nextId;
      yield* proc.send({ jsonrpc: "2.0", id, method: "session/fork", params });
      const response = yield* waitForResponse(frameQueue, id, proc, toTurnFailed);
      const { sessionId } = yield* decodeSessionSetupResult(response).pipe(
        Effect.mapError((err) =>
          toTurnFailed(`Invalid session/fork response from ${harness.command}: ${String(err)}`),
        ),
      );
      if (Predicate.isUndefined(sessionId)) {
        return yield* toTurnFailed(
          `Missing sessionId in session/fork response from ${harness.command}`,
        );
      }
      if (sessionId === request.sessionId) {
        return yield* toTurnFailed(
          `${harness.command} returned the original conversation instead of a fork`,
        );
      }
      return sessionId;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: ACP_FORK_TIMEOUT,
        orElse: () =>
          Effect.fail(toTurnFailed(`${harness.command} took too long to fork the conversation`)),
      }),
    );
  }),
  runTurn: (request, onRequest) => {
    const toTurnFailed = failTurnOf(harness);
    const target = request.target;
    if (target._tag !== harness.tag) {
      return Stream.fail(
        new HarnessError({
          reason: new InvalidConfig({
            harness: harness.id,
            message: `${harness.tag}Adapter cannot run target "${target._tag}"`,
          }),
        }),
      );
    }

    return Stream.unwrap(
      Effect.gen(function* () {
        const activeSessionRef = yield* Ref.make(Option.none<SessionId>());
        const grantsRef = yield* Ref.make<ReadonlyArray<SessionGrant>>(request.grants ?? []);
        const toolCallsRef = yield* Ref.make<ReadonlyMap<string, ToolStartedEvent>>(new Map());

        const { proc, frameQueue, nextId, initRes, agentCapabilities } = yield* startAcp(
          harness,
          spawnFn,
          request.cwd,
          toTurnFailed,
        );

        // Finalizers run LIFO, so session/cancel is written before the process scope closes.
        yield* Effect.addFinalizer(() =>
          Ref.get(activeSessionRef).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.void,
                onSome: (sessionId) =>
                  proc.send({
                    jsonrpc: "2.0",
                    method: "session/cancel",
                    params: { sessionId },
                  }),
              }),
            ),
          ),
        );

        const systemPrompt = request.systemPrompt;
        const appendsSystemPrompt = advertisesSystemPromptAppend(initRes);
        const sessionParams: Record<string, unknown> = {
          cwd: request.cwd,
          mcpServers: toAcpMcpServers(request.mcpServers),
        };
        // Sent on resume too: an unchanged role keeps the prompt cache, an edited one takes effect.
        if (appendsSystemPrompt && Predicate.isNotUndefined(systemPrompt)) {
          sessionParams._meta = appendSystemPromptMeta(systemPrompt);
        }

        const sessionReqId = yield* nextId;
        const { sessionId, setupResult } = yield* establishSession(
          proc,
          frameQueue,
          sessionReqId,
          target.sessionId,
          agentCapabilities,
          sessionParams,
          harness.command,
          toTurnFailed,
        );

        yield* Ref.set(activeSessionRef, Option.some(sessionId));

        yield* configureSessionModelAndMode(
          proc,
          frameQueue,
          sessionId,
          setupResult,
          target,
          request.mode,
          nextId,
          toTurnFailed,
        );

        // OpenCode never takes a system prompt, so it gets the role every turn: that is how an
        // edited role reaches a conversation already under way. Its slash commands only work at
        // the start of the prompt, so those go without. An old `agy` gets the role once.
        const roleInPrompt =
          !appendsSystemPrompt &&
          (target._tag === "OpenCode"
            ? !request.prompt.startsWith("/")
            : Predicate.isUndefined(target.sessionId));
        const promptText = roleInPrompt ? promptWithRole(request) : request.prompt;

        const promptRequestId = yield* nextId;
        yield* proc.send({
          jsonrpc: "2.0",
          id: promptRequestId,
          method: "session/prompt",
          params: {
            sessionId,
            prompt: [{ type: "text", text: promptText }],
          },
        });

        const bodyStream = Stream.fromQueue(frameQueue).pipe(
          Stream.mapEffect((frame) =>
            mapFrame(
              frame,
              proc,
              sessionId,
              promptRequestId,
              request.mode,
              request.mcpServers,
              activeSessionRef,
              harness.id,
              toTurnFailed,
              grantsRef,
              toolCallsRef,
              onRequest,
            ),
          ),
          Stream.flatMap((events) => Stream.fromIterable(events)),
          Stream.concat(
            Stream.fromEffect(
              appendStderrDetail("ACP stream ended before the turn completed", proc).pipe(
                Effect.flatMap((detail) => Effect.fail(toTurnFailed(detail))),
              ),
            ),
          ),
        );

        return Stream.succeed(SessionReady.make({ sessionId })).pipe(
          Stream.concat(bodyStream),
          Stream.takeUntil((event) => event._tag === "TurnCompleted"),
        );
      }),
    );
  },
});
