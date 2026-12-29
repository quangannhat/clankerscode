import { Effect, Equal, Match, Option, Predicate, Schema, Stream } from "effect";
import {
  connectAcp,
  type AcpConnection,
  type AcpHarness,
  type AcpSpawnFn,
  type JsonRpcFrame,
} from "./acpConnection.ts";
import { makeAcpResponder, toolNameOf } from "./acpPermissions.ts";
import {
  clampThinkingLevel,
  detectUsageLimitFailure,
  isThoughtLevelOption,
  THINKING_LEVEL_ORDER,
  thinkingLevelsFromVariants,
} from "./controlsSchema.ts";
import {
  decodeOrFail,
  failTurnOf,
  invalidConfig,
  withForkTimeout,
  wrongTarget,
  type FailTurn,
} from "./failures.ts";
import type { HarnessAdapter, UserRequestHandler } from "./HarnessAdapter.ts";
import {
  ContextUsage,
  ContextUsageUpdated,
  DEFAULT_THINKING_LEVEL,
  PositiveFinite,
  SessionId,
  SessionReady,
  TextDelta,
  ThinkingLevel,
  ToolCallId,
  ToolFailed,
  ToolStarted,
  ToolSucceeded,
  TurnCompleted,
  type ForkRequest,
  type HarnessError,
  type HarnessEvent,
  type HarnessTarget,
  type McpServerSpec,
  type PermissionMode,
  type TurnRequest,
} from "./schema.ts";

const ConfigOptionValue = Schema.Struct({
  value: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
});
type ConfigOptionValue = typeof ConfigOptionValue.Type;

const SessionConfigOption = Schema.Struct({
  id: Schema.String,
  category: Schema.optionalKey(Schema.String),
  currentValue: Schema.optionalKey(Schema.String),
  options: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        Schema.Struct({ options: Schema.Array(ConfigOptionValue) }),
        ConfigOptionValue,
      ]),
    ),
  ),
});
type SessionConfigOption = typeof SessionConfigOption.Type;
type SessionConfigOptions = ReadonlyArray<SessionConfigOption>;

const decodeSetConfigOptionResult = Schema.decodeUnknownOption(
  Schema.Struct({ configOptions: Schema.Array(SessionConfigOption) }),
);

/** The options a session has after one changed; empty when the agent doesn't say. */
export const decodeConfigOptions = (response: unknown): SessionConfigOptions =>
  Option.match(decodeSetConfigOptionResult(response), {
    onNone: () => [],
    onSome: (result) => result.configOptions,
  });

const decodeThinkingLevel = Schema.decodeUnknownOption(ThinkingLevel);

/** An option's choices, with any groups flattened. */
export const choicesOf = (option: SessionConfigOption): ReadonlyArray<ConfigOptionValue> =>
  (option.options ?? []).flatMap((entry) => ("options" in entry ? entry.options : [entry]));

const findOption = (options: SessionConfigOptions, name: "model" | "mode") =>
  options.find((option) => option.category === name || option.id === name);

export const findModelConfigOption = (options: SessionConfigOptions) =>
  findOption(options, "model");

/** The thinking levels a session offers for `modelId`; empty when it can't be set. */
export const thinkingLevelsOf = (
  configOptions: SessionConfigOptions,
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

const SessionSetup = Schema.Struct({
  sessionId: Schema.optionalKey(SessionId),
  models: Schema.optionalKey(
    Schema.Struct({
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
    }),
  ),
  modes: Schema.optionalKey(
    Schema.Struct({
      currentModeId: Schema.optionalKey(Schema.String),
      availableModes: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))),
    }),
  ),
  configOptions: Schema.optionalKey(Schema.Array(SessionConfigOption)),
});
export type SessionSetupResult = typeof SessionSetup.Type;
export const decodeSessionSetupResult = Schema.decodeUnknownEffect(SessionSetup);

const decodeStopReason = Schema.decodeUnknownOption(Schema.Struct({ stopReason: Schema.String }));

const decodeTextContent = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
);

const decodeUsedTokens = Schema.decodeUnknownOption(ContextUsage.fields.usedTokens);
const decodeMaxTokens = Schema.decodeUnknownOption(PositiveFinite);
const decodeToolCallId = decodeOrFail(ToolCallId);
const decodeToolName = decodeOrFail(Schema.NonEmptyString);
const decodeSetup = decodeOrFail(SessionSetup);

/** For agents that take no system prompt. */
const promptWithRole = (request: TurnRequest): string =>
  Predicate.isNotUndefined(request.systemPrompt)
    ? `[Role & Instructions]\n${request.systemPrompt}\n\n[User Request]\n${request.prompt}`
    : request.prompt;

/** ACP `McpServerHttp` wire shape for `session/new`, `session/resume`, `session/load`. */
const toAcpMcpServers = (servers: ReadonlyArray<McpServerSpec>) =>
  servers.map((server) => ({
    type: "http",
    name: server.name,
    url: server.url,
    headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })),
  }));

/** What a tool call returned as text, wherever the agent nested it. */
const contentTextOf = (content: unknown): string => {
  if (Predicate.isString(content)) return content;
  if (Array.isArray(content)) {
    return content
      .map(contentTextOf)
      .filter((text) => text.length > 0)
      .join("\n");
  }
  if (!Predicate.isObject(content)) return "";
  if (content.type === "content" && "content" in content) return contentTextOf(content.content);
  return Predicate.isString(content.text) ? content.text : "";
};

const firstText = (...candidates: ReadonlyArray<unknown>): string | undefined =>
  candidates.filter(Predicate.isString).find((text) => text.length > 0);

/** Turns `session/update` notifications into events, remembering the tool calls it has seen. */
const makeUpdateMapper = (failTurn: FailTurn) => {
  const toolCalls = new Map<ToolCallId, ToolStarted>();
  const announce = (started: ToolStarted) => {
    toolCalls.set(started.toolCallId, started);
    return [started];
  };

  return Effect.fnUntraced(function* (
    params: Record<string, unknown>,
  ): Effect.fn.Return<ReadonlyArray<HarnessEvent>, HarnessError> {
    const update = Predicate.isObject(params.update) ? params.update : params;
    const kind = update.sessionUpdate ?? update.type;

    if (kind === "agent_message_chunk") {
      const text = Option.getOrUndefined(decodeTextContent(update.content))?.text ?? "";
      return text.length > 0 ? [TextDelta.make({ text })] : [];
    }

    if (kind === "usage_update") {
      const usedTokens = decodeUsedTokens(update.used);
      if (Option.isNone(usedTokens)) return [];
      const usage = ContextUsage.make({
        usedTokens: usedTokens.value,
        maxTokens: Option.getOrUndefined(decodeMaxTokens(update.size)),
      });
      return [ContextUsageUpdated.make({ usage })];
    }

    if (kind !== "tool_call" && kind !== "tool_call_update") return [];
    const toolCallId = yield* decodeToolCallId(
      update.toolCallId,
      "Invalid ACP toolCallId",
      failTurn,
    );

    if (kind === "tool_call") {
      const name = yield* decodeToolName(toolNameOf(update), "Invalid ACP tool name", failTurn);
      return announce(ToolStarted.make({ toolCallId, name, input: update.rawInput ?? {} }));
    }

    const text = contentTextOf(update.content).trim();
    if (update.status === "failed") {
      const error = firstText(update.error, text, update.detail) ?? "Tool execution failed";
      return [ToolFailed.make({ toolCallId, error })];
    }
    if (update.status === "completed") {
      return [ToolSucceeded.make({ toolCallId, detail: firstText(update.detail, text) })];
    }
    // OpenCode announces a call before its input is known, then repeats the input on progress.
    const started = toolCalls.get(toolCallId);
    return Predicate.isUndefined(started) ||
      !Predicate.isObject(update.rawInput) ||
      Equal.equals(started.input, update.rawInput)
      ? []
      : announce(ToolStarted.make({ toolCallId, name: started.name, input: update.rawInput }));
  });
};

const STOP_REASON_FAILURES = new Map([
  ["cancelled", "Turn cancelled"],
  ["refusal", "Turn refused by agent"],
  ["error", "Turn failed with error stop reason"],
]);

const PLAN_MODE_IDS = ["plan", "read_only", "read-only"];

const pickPlanModeId = (ids: ReadonlyArray<string | undefined>): string | undefined =>
  PLAN_MODE_IDS.find((id) => ids.includes(id));

type AcpTarget = Exclude<HarnessTarget, { readonly _tag: "Claude" }>;

/** The mode the session has to switch to for `requested`; undefined to leave it as it is. */
const modeToSet = (
  target: AcpTarget,
  requested: PermissionMode,
  option: SessionConfigOption | undefined,
  modes: SessionSetupResult["modes"],
): string | undefined => {
  if (target._tag === "OpenCode") {
    const current = option?.currentValue ?? modes?.currentModeId;
    if (requested === "plan") return current === "plan" ? undefined : "plan";
    return current === "plan" ? "build" : undefined;
  }
  if (requested !== "plan") return undefined;
  if (Predicate.isUndefined(option)) {
    return pickPlanModeId((modes?.availableModes ?? []).map((mode) => mode.id));
  }
  return Predicate.isUndefined(option.options)
    ? "plan"
    : pickPlanModeId(choicesOf(option).map((choice) => choice.value ?? choice.id));
};

/** Switches the session to the model, thinking level and mode this turn needs. */
const configureSession = Effect.fnUntraced(function* (
  { request, failTurn }: AcpConnection,
  sessionId: SessionId,
  { models, modes, configOptions: initialOptions = [] }: SessionSetupResult,
  target: AcpTarget,
  mode: PermissionMode,
) {
  let options: SessionConfigOptions = initialOptions;
  /** Returns the options the session has now; empty when nothing changed or the agent doesn't say. */
  const setOption = (option: SessionConfigOption, value: string) =>
    option.currentValue === value
      ? Effect.succeed([])
      : request("session/set_config_option", { sessionId, configId: option.id, value }).pipe(
          Effect.map(decodeConfigOptions),
        );

  if (target.model !== "default") {
    const modelOption = findModelConfigOption(options);
    if (Predicate.isNotUndefined(modelOption)) {
      // The other options can depend on the model, such as which thinking levels it has.
      const updated = yield* setOption(modelOption, target.model);
      if (updated.length > 0) options = updated;
    } else if (Predicate.isNotUndefined(models)) {
      if (models.currentModelId !== target.model) {
        yield* request("session/set_model", { sessionId, modelId: target.model });
      }
    } else if (target._tag === "OpenCode") {
      return yield* failTurn("OpenCode did not advertise model selection");
    }
  }

  const thinkingOption = options.find(isThoughtLevelOption);
  const thinkingLevel = clampThinkingLevel(
    target.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
    thinkingLevelsOf(
      options,
      target.model,
      (models?.availableModels ?? []).map((model) => model.modelId),
    ),
  );
  if (Predicate.isNotUndefined(thinkingOption) && Predicate.isNotUndefined(thinkingLevel)) {
    yield* setOption(thinkingOption, thinkingLevel);
  }

  const modeOption = findOption(options, "mode");
  const modeId = modeToSet(target, mode, modeOption, modes);
  if (Predicate.isUndefined(modeId)) return;
  if (Predicate.isNotUndefined(modeOption)) {
    yield* setOption(modeOption, modeId);
  } else if (modes?.currentModeId !== modeId) {
    yield* request("session/set_mode", { sessionId, modeId });
  }
});

/** Opens a session with a method that must answer with its id. */
const openSession = Effect.fnUntraced(function* (
  { harness, request, failTurn }: AcpConnection,
  method: "session/new" | "session/fork",
  params: Record<string, unknown>,
) {
  const setup = yield* decodeSetup(
    yield* request(method, params),
    `Invalid ${method} response from ${harness.command}`,
    failTurn,
  );
  if (Predicate.isUndefined(setup.sessionId)) {
    return yield* failTurn(`Missing sessionId in ${method} response from ${harness.command}`);
  }
  return { sessionId: setup.sessionId, setup };
});

const resumeSession = Effect.fnUntraced(function* (
  { can, request }: AcpConnection,
  existing: SessionId,
  params: Record<string, unknown>,
) {
  const method = can.load && !can.resume ? "session/load" : "session/resume";
  const response = yield* request(method, { ...params, sessionId: existing });
  const setup: SessionSetupResult = yield* decodeSessionSetupResult(response).pipe(
    Effect.orElseSucceed(() => ({})),
  );
  return { sessionId: setup.sessionId ?? existing, setup };
});

const sessionParams = (
  { can }: AcpConnection,
  cwd: string,
  mcpServers: ReadonlyArray<McpServerSpec>,
  systemPrompt: string | undefined,
): Record<string, unknown> => {
  const params: Record<string, unknown> = { cwd, mcpServers: toAcpMcpServers(mcpServers) };
  if (can.takeSystemPrompt && Predicate.isNotUndefined(systemPrompt)) {
    params._meta = { antigravity: { systemPrompt: { append: systemPrompt } } };
  }
  return params;
};

const runAcpTurn = Effect.fnUntraced(function* (
  harness: AcpHarness,
  spawnFn: AcpSpawnFn,
  request: TurnRequest,
  target: AcpTarget,
  onRequest?: UserRequestHandler,
) {
  const connection = yield* connectAcp(harness, spawnFn, request.cwd);
  const { can, failTurn } = connection;

  let active: SessionId | undefined;
  // Finalizers run LIFO, so session/cancel is written before the process scope closes.
  yield* Effect.addFinalizer(() =>
    Predicate.isNotUndefined(active)
      ? connection.notify("session/cancel", { sessionId: active })
      : Effect.void,
  );

  // The role is sent on resume too: an unchanged one keeps the prompt cache, an edited one takes effect.
  const params = sessionParams(connection, request.cwd, request.mcpServers, request.systemPrompt);
  const { sessionId, setup } = yield* Predicate.isNotUndefined(target.sessionId)
    ? resumeSession(connection, target.sessionId, params)
    : openSession(connection, "session/new", params);
  active = sessionId;
  yield* configureSession(connection, sessionId, setup, target, request.mode);

  // OpenCode never takes a system prompt, so it gets the role every turn: that is how an
  // edited role reaches a conversation already under way. Its slash commands only work at
  // the start of the prompt, so those go without. An old `agy` gets the role once.
  const roleInPrompt =
    !can.takeSystemPrompt &&
    (target._tag === "OpenCode"
      ? !request.prompt.startsWith("/")
      : Predicate.isUndefined(target.sessionId));
  const promptId = yield* connection.start("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: roleInPrompt ? promptWithRole(request) : request.prompt }],
  });

  const respond = makeAcpResponder(connection, request, onRequest);
  const mapUpdate = makeUpdateMapper(failTurn);
  const none = Effect.succeed<ReadonlyArray<HarnessEvent>>([]);
  const mapFrame = Match.typeTags<
    JsonRpcFrame,
    Effect.Effect<ReadonlyArray<HarnessEvent>, HarnessError>
  >()({
    Request: (frame) => Effect.andThen(respond(frame), none),
    Notification: ({ method, params: update }) =>
      method === "session/update" ? mapUpdate(update) : none,
    ErrorResponse: ({ id, message = "ACP prompt failed" }) => {
      if (id !== promptId) return none;
      active = undefined;
      return Effect.fail(failTurn(detectUsageLimitFailure(harness.id, message) ?? message));
    },
    SuccessResponse: ({ id, result }) => {
      if (id !== promptId) return none;
      active = undefined;
      const reason = Option.getOrUndefined(decodeStopReason(result))?.stopReason ?? "end_turn";
      return reason === "end_turn"
        ? Effect.succeed([TurnCompleted.make({ sessionId })])
        : Effect.fail(
            failTurn(STOP_REASON_FAILURES.get(reason) ?? `Turn ended with stopReason: ${reason}`),
          );
    },
    Unknown: () => none,
  });

  return Stream.succeed<HarnessEvent>(SessionReady.make({ sessionId })).pipe(
    Stream.concat(
      Stream.fromQueue(connection.frames).pipe(
        Stream.mapEffect(mapFrame),
        Stream.flatMap(Stream.fromIterable),
      ),
    ),
    Stream.concat(
      Stream.fromEffect(connection.failEnded("ACP stream ended before the turn completed")),
    ),
    Stream.takeUntil((event) => event._tag === "TurnCompleted"),
  );
});

/** Build a harness backed by a newline-delimited ACP subprocess. */
export const makeAcpAdapter = (
  harness: AcpHarness,
  spawnFn: AcpSpawnFn,
): HarnessAdapter["Service"] => ({
  forkSession: Effect.fn("AcpAdapter.forkSession")(function* (request: ForkRequest) {
    if (request._tag !== harness.tag) {
      return yield* wrongTarget(harness.id, harness.tag, "fork", request._tag);
    }
    return yield* Effect.gen(function* () {
      const connection = yield* connectAcp(harness, spawnFn, request.cwd);
      if (!connection.can.fork) {
        return yield* invalidConfig(
          harness.id,
          `This version of ${harness.command} cannot fork conversations`,
        );
      }
      const systemPrompt = request._tag === "Gemini" ? request.systemPrompt : undefined;
      const { sessionId } = yield* openSession(connection, "session/fork", {
        ...sessionParams(connection, request.cwd, [], systemPrompt),
        sessionId: request.sessionId,
      });
      if (sessionId === request.sessionId) {
        return yield* connection.failTurn(
          `${harness.command} returned the original conversation instead of a fork`,
        );
      }
      return sessionId;
    }).pipe(Effect.scoped, withForkTimeout(harness.command, failTurnOf(harness.id)));
  }),
  runTurn: (request, onRequest) => {
    const { target } = request;
    return target._tag === harness.tag
      ? Stream.unwrap(runAcpTurn(harness, spawnFn, request, target, onRequest))
      : Stream.fail(wrongTarget(harness.id, harness.tag, "run", target._tag));
  },
});
