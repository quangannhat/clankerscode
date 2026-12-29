import { Clock, Duration, Effect, Option, Predicate, Queue, Ref, Schema } from "effect";
import {
  choicesOf,
  decodeSessionSetupResult,
  failTurnOf,
  findModelConfigOption,
  isCapabilityAdvertised,
  startAcp,
  thinkingLevelsOf,
  waitForResponse,
  type AcpHarness,
  type AcpSpawnFn,
  type JsonRpcFrame,
  type SessionSetupResult,
  decodeConfigOptions,
} from "./AcpAdapter.ts";
import { redactEmails } from "./claudeInfo.ts";
import {
  FALLBACK_MODELS,
  HarnessCommandsReady,
  HarnessCommandsUnavailable,
  HarnessModelsFallback,
  HarnessModelsReady,
  ModelOption,
  OPENCODE_DEFAULT_MODEL,
  SlashCommandOption,
  type HarnessCommandList,
  type HarnessModelStatus,
} from "./controlsSchema.ts";
import { NonBlankString, type HarnessError, type ThinkingLevel } from "./schema.ts";

const DEFAULT_PROBE_TIMEOUT = Duration.seconds(20);
const DEFAULT_COMMANDS_GRACE = Duration.millis(750);
const MAX_COMMAND_DESC_CHARS = 180;

const decodeNonBlank = Schema.decodeUnknownOption(NonBlankString);

type AcpHarnessId = AcpHarness["id"];

const PROBLEMS = {
  gemini: {
    missing: NonBlankString.make("Antigravity CLI (agy) is not installed or not on PATH."),
    signedOut: NonBlankString.make("Sign in with Google in agy to load this data."),
  },
  opencode: {
    missing: NonBlankString.make("OpenCode is not installed or not on PATH."),
    signedOut: NonBlankString.make("Run `opencode auth login` to load this data."),
  },
} satisfies Record<AcpHarnessId, unknown>;

/** Says in plain words why a harness couldn't be asked, with any account email removed. */
export const describeAcpError = (
  harness: AcpHarnessId,
  raw: string,
  fallback: string,
): NonBlankString => {
  if (/ENOENT|command not found|cannot find|NotFound/i.test(raw)) return PROBLEMS[harness].missing;
  if (/please sign in|authentication required|not signed in|unauthenticated/i.test(raw)) {
    return PROBLEMS[harness].signedOut;
  }
  if (/unexpected argument "usage"|unknown command/i.test(raw)) {
    return NonBlankString.make("Installed agy version does not support `agy usage --json`.");
  }
  return Option.getOrElse(decodeNonBlank(redactEmails(raw).trim()), () =>
    NonBlankString.make(fallback),
  );
};

/** Opens a throwaway conversation without running a turn, and deletes it afterwards. */
const withProbeSession = <A>(
  harness: AcpHarness,
  spawnFn: AcpSpawnFn,
  cwd: string,
  timeout: Duration.Input,
  use: (session: {
    readonly setup: SessionSetupResult;
    readonly request: (method: string, params: object) => Effect.Effect<unknown, HarnessError>;
    /** The next message that isn't an answer to a request. */
    readonly nextFrame: Effect.Effect<JsonRpcFrame, unknown>;
    readonly seenFrames: Effect.Effect<ReadonlyArray<JsonRpcFrame>>;
  }) => Effect.Effect<A, HarnessError>,
): Effect.Effect<A, NonBlankString> =>
  Effect.gen(function* () {
    const toTurnFailed = failTurnOf(harness);
    const { proc, frameQueue, nextId, agentCapabilities } = yield* startAcp(
      harness,
      spawnFn,
      cwd,
      toTurnFailed,
    );
    const seenRef = yield* Ref.make<ReadonlyArray<JsonRpcFrame>>([]);
    const request = Effect.fnUntraced(function* (method: string, params: object) {
      const id = yield* nextId;
      yield* proc.send({ jsonrpc: "2.0", id, method, params });
      return yield* waitForResponse(frameQueue, id, proc, toTurnFailed, (frame) =>
        Ref.update(seenRef, (seen) => [...seen, frame]),
      );
    });

    const response = yield* request("session/new", { cwd, mcpServers: [] });
    const setup = yield* decodeSessionSetupResult(response).pipe(
      Effect.mapError(() =>
        toTurnFailed(`${harness.command} returned an unexpected session/new payload.`),
      ),
    );
    const result = yield* use({
      setup,
      request,
      nextFrame: Queue.take(frameQueue),
      seenFrames: Ref.get(seenRef),
    });
    if (
      Predicate.isNotUndefined(setup.sessionId) &&
      isCapabilityAdvertised(agentCapabilities?.sessionCapabilities?.delete)
    ) {
      yield* request("session/delete", { sessionId: setup.sessionId }).pipe(
        Effect.timeoutOption("1 second"),
        Effect.ignore,
      );
    }
    return result;
  }).pipe(
    Effect.scoped,
    Effect.mapError((err) =>
      describeAcpError(harness.id, err.reason.message, `${harness.command} did not answer.`),
    ),
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.fail(NonBlankString.make(`Timed out waiting for ${harness.command}.`)),
    }),
  );

interface OfferedModel {
  readonly id: string;
  readonly name: string | undefined;
  readonly description: string | undefined;
}

const offeredModels = (setup: SessionSetupResult): ReadonlyArray<OfferedModel> => {
  const option = findModelConfigOption(setup.configOptions ?? []);
  const entries = Predicate.isNotUndefined(option)
    ? choicesOf(option).map((choice) => ({
        id: choice.value ?? choice.id ?? "",
        name: choice.name,
        description: choice.description,
      }))
    : (setup.models?.availableModels ?? []).map((model) => ({
        id: model.modelId,
        name: model.name,
        description: model.description,
      }));
  const seen = new Set<string>();
  return entries.filter(({ id }) => {
    if (id.trim().length === 0 || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
};

const variantIdsOf = (setup: SessionSetupResult): ReadonlyArray<string> =>
  (setup.models?.availableModels ?? []).map((model) => model.modelId);

/** Turns the models a session offers into picker entries, asking `levelsOf` for each one's levels. */
const toModelOptions = (
  models: ReadonlyArray<OfferedModel>,
  levelsOf: (modelId: string) => ReadonlyArray<ThinkingLevel>,
): ReadonlyArray<ModelOption> => {
  const seenNames = new Set<string>();
  return models.flatMap((model) => {
    const id = decodeNonBlank(model.id.trim());
    if (Option.isNone(id)) return [];
    const name = model.name?.trim() || id.value;
    const displayName = Option.getOrElse(
      decodeNonBlank(seenNames.has(name) ? `${name} (${id.value})` : name),
      () => id.value,
    );
    seenNames.add(name);
    const base = { id: id.value, displayName, supportedThinkingLevels: [...levelsOf(model.id)] };
    const description = model.description?.trim() ?? "";
    return [
      description.length > 0 ? ModelOption.make({ ...base, description }) : ModelOption.make(base),
    ];
  });
};

/** Lists the models `agy` offers, with the thinking levels each one really has. */
export const decodeGeminiModels = (setup: SessionSetupResult): ReadonlyArray<ModelOption> =>
  toModelOptions(offeredModels(setup), (id) =>
    thinkingLevelsOf(setup.configOptions ?? [], id, variantIdsOf(setup)),
  );

const modelsReadyOr = (
  harness: AcpHarnessId,
  models: ReadonlyArray<ModelOption>,
  fetchedAt: number,
): HarnessModelStatus =>
  models.length > 0
    ? HarnessModelsReady.make({ models: [...models], fetchedAt })
    : HarnessModelsFallback.make({
        models: [...FALLBACK_MODELS[harness]],
        reason: NonBlankString.make("It reported no models."),
        fetchedAt,
      });

const orFallbackModels =
  (harness: AcpHarnessId, fetchedAt: number) =>
  (self: Effect.Effect<HarnessModelStatus, NonBlankString>): Effect.Effect<HarnessModelStatus> =>
    self.pipe(
      Effect.catch((reason) =>
        Effect.succeed(
          HarnessModelsFallback.make({
            models: [...FALLBACK_MODELS[harness]],
            reason,
            fetchedAt,
          }),
        ),
      ),
    );

export const probeGeminiModels = Effect.fn("acpInfo.probeGeminiModels")(function* (
  harness: AcpHarness,
  cwd: string,
  spawnFn: AcpSpawnFn,
  timeout: Duration.Input = DEFAULT_PROBE_TIMEOUT,
): Effect.fn.Return<HarnessModelStatus> {
  const now = yield* Clock.currentTimeMillis;
  return yield* withProbeSession(harness, spawnFn, cwd, timeout, ({ setup }) =>
    Effect.succeed(modelsReadyOr(harness.id, decodeGeminiModels(setup), now)),
  ).pipe(orFallbackModels(harness.id, now));
});

/**
 * OpenCode tells which thinking levels a model has only once it is picked, so this picks each in
 * turn. That is local bookkeeping in OpenCode, a few milliseconds a model.
 */
export const probeOpenCodeModels = Effect.fn("acpInfo.probeOpenCodeModels")(function* (
  harness: AcpHarness,
  cwd: string,
  spawnFn: AcpSpawnFn,
  timeout: Duration.Input = DEFAULT_PROBE_TIMEOUT,
): Effect.fn.Return<HarnessModelStatus> {
  const now = yield* Clock.currentTimeMillis;
  return yield* withProbeSession(harness, spawnFn, cwd, timeout, ({ setup, request }) =>
    Effect.gen(function* () {
      const models = offeredModels(setup);
      const configId = findModelConfigOption(setup.configOptions ?? [])?.id ?? "model";
      const levels = new Map<string, ReadonlyArray<ThinkingLevel>>();
      for (const { id } of models) {
        const picked = yield* request("session/set_config_option", {
          sessionId: setup.sessionId,
          configId,
          value: id,
        });
        levels.set(id, thinkingLevelsOf(decodeConfigOptions(picked), id, []));
      }
      const managed = ModelOption.make({
        ...OPENCODE_DEFAULT_MODEL,
        supportedThinkingLevels: [...thinkingLevelsOf(setup.configOptions ?? [], "default", [])],
      });
      return modelsReadyOr(
        harness.id,
        [managed, ...toModelOptions(models, (id) => levels.get(id) ?? [])],
        now,
      );
    }),
  ).pipe(orFallbackModels(harness.id, now));
});

const RawAcpCommandSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ hint: Schema.optionalKey(Schema.String) })),
  ),
});
const decodeRawAcpCommands = Schema.decodeUnknownOption(Schema.Array(RawAcpCommandSchema));

/** Commands that need a terminal or a browser sign-in, which these sessions don't have. */
const INTERACTIVE_COMMANDS = new Set(["login", "logout"]);

const clipDescription = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_COMMAND_DESC_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_COMMAND_DESC_CHARS - 1).trimEnd()}…`;
};

/** Decodes an ACP `available_commands_update` list. */
export const decodeAcpCommands = (raw: unknown, fetchedAt: number): HarnessCommandList => {
  const decoded = decodeRawAcpCommands(raw);
  if (Option.isNone(decoded)) {
    return HarnessCommandsUnavailable.make({
      reason: NonBlankString.make("The command list came back in an unexpected format."),
      fetchedAt,
    });
  }
  const seen = new Set<string>();
  const commands: Array<SlashCommandOption> = [];
  for (const item of decoded.value) {
    const name = decodeNonBlank(item.name.trim().replace(/^\/+/, ""));
    if (Option.isNone(name) || seen.has(name.value)) continue;
    if (/\s/.test(name.value) || INTERACTIVE_COMMANDS.has(name.value)) continue;
    seen.add(name.value);
    const description = clipDescription(item.description ?? "");
    const argumentHint = item.input?.hint?.trim() ?? "";
    commands.push(
      argumentHint.length > 0
        ? SlashCommandOption.make({ name: name.value, description, argumentHint })
        : SlashCommandOption.make({ name: name.value, description }),
    );
  }
  return HarnessCommandsReady.make({ commands, fetchedAt });
};

const commandsInFrame = (frame: JsonRpcFrame): Option.Option<unknown> => {
  if (frame._tag !== "Notification" || frame.method !== "session/update") return Option.none();
  const update = Predicate.isObject(frame.params?.update) ? frame.params.update : frame.params;
  return update?.sessionUpdate === "available_commands_update"
    ? Option.fromUndefinedOr(update.availableCommands)
    : Option.none();
};

export const probeAcpCommands = Effect.fn("acpInfo.probeAcpCommands")(function* (
  harness: AcpHarness,
  cwd: string,
  spawnFn: AcpSpawnFn,
  timeout: Duration.Input = DEFAULT_PROBE_TIMEOUT,
  grace: Duration.Input = DEFAULT_COMMANDS_GRACE,
): Effect.fn.Return<HarnessCommandList> {
  const now = yield* Clock.currentTimeMillis;
  return yield* withProbeSession(harness, spawnFn, cwd, timeout, ({ seenFrames, nextFrame }) =>
    Effect.gen(function* () {
      // The list is a separate message that can arrive just before or just after the session.
      const early = (yield* seenFrames).map(commandsInFrame).find(Option.isSome);
      if (Predicate.isNotUndefined(early)) return decodeAcpCommands(early.value, now);
      const late = yield* nextFrame.pipe(
        Effect.map(commandsInFrame),
        Effect.repeat({ until: Option.isSome }),
        Effect.timeoutOption(grace),
        Effect.map(Option.flatten),
        Effect.orElseSucceed(() => Option.none<unknown>()),
      );
      return Option.match(late, {
        onNone: () => HarnessCommandsReady.make({ commands: [], fetchedAt: now }),
        onSome: (raw) => decodeAcpCommands(raw, now),
      });
    }),
  ).pipe(
    Effect.catch((reason) =>
      Effect.succeed(HarnessCommandsUnavailable.make({ reason, fetchedAt: now })),
    ),
  );
});
