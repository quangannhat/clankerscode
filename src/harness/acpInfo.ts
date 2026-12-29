import { Array as Arr, Duration, Effect, Option, Predicate, Queue, Schema } from "effect";
import {
  choicesOf,
  decodeConfigOptions,
  decodeSessionSetupResult,
  findModelConfigOption,
  thinkingLevelsOf,
  type SessionSetupResult,
} from "./AcpAdapter.ts";
import {
  connectAcp,
  type AcpConnection,
  type AcpHarness,
  type AcpSpawnFn,
  type JsonRpcFrame,
} from "./acpConnection.ts";
import {
  HarnessCommandsReady,
  HarnessModelsReady,
  ModelOption,
  OPENCODE_DEFAULT_MODEL,
  commandsUnavailable,
  modelsFallback,
  type HarnessCommandList,
  type HarnessModelStatus,
} from "./controlsSchema.ts";
import { commandsReady, maybe, probeCommands, probeModels, redacted, textOf } from "./probing.ts";
import { NonBlankString, type HarnessError, type ThinkingLevel } from "./schema.ts";

const DEFAULT_PROBE_TIMEOUT = Duration.seconds(20);
const DEFAULT_COMMANDS_GRACE = Duration.millis(750);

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
  return redacted(raw, fallback);
};

/** Opens a throwaway conversation without running a turn, and deletes it afterwards. */
const withProbeSession = <A>(
  harness: AcpHarness,
  spawnFn: AcpSpawnFn,
  cwd: string,
  timeout: Duration.Input,
  use: (session: {
    readonly setup: SessionSetupResult;
    readonly request: AcpConnection["request"];
    /** The next message that isn't an answer to a request. */
    readonly nextFrame: Effect.Effect<JsonRpcFrame, unknown>;
    readonly seenFrames: ReadonlyArray<JsonRpcFrame>;
  }) => Effect.Effect<A, HarnessError>,
): Effect.Effect<A, NonBlankString> =>
  Effect.gen(function* () {
    const { can, failTurn, frames, request } = yield* connectAcp(harness, spawnFn, cwd);
    const seenFrames: Array<JsonRpcFrame> = [];
    const response = yield* request("session/new", { cwd, mcpServers: [] }, (frame) =>
      seenFrames.push(frame),
    );
    const setup = yield* decodeSessionSetupResult(response).pipe(
      Effect.mapError(() =>
        failTurn(`${harness.command} returned an unexpected session/new payload.`),
      ),
    );
    const result = yield* use({
      setup,
      request,
      nextFrame: Queue.take(frames),
      seenFrames,
    });
    if (Predicate.isNotUndefined(setup.sessionId) && can.delete) {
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
  readonly name?: string | undefined;
  readonly description?: string | undefined;
}

const offeredModels = (setup: SessionSetupResult): ReadonlyArray<OfferedModel> => {
  const option = findModelConfigOption(setup.configOptions ?? []);
  const entries: ReadonlyArray<OfferedModel> = Predicate.isNotUndefined(option)
    ? choicesOf(option).map((choice) => ({ ...choice, id: choice.value ?? choice.id ?? "" }))
    : (setup.models?.availableModels ?? []).map((model) => ({ ...model, id: model.modelId }));
  return Arr.dedupeWith(
    entries.filter(({ id }) => id.trim().length > 0),
    (a, b) => a.id === b.id,
  );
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
    const id = textOf(model.id);
    if (Predicate.isUndefined(id)) return [];
    const name = textOf(model.name) ?? id;
    const displayName = seenNames.has(name) ? NonBlankString.make(`${name} (${id})`) : name;
    seenNames.add(name);
    return ModelOption.make({
      id,
      displayName,
      supportedThinkingLevels: levelsOf(model.id),
      description: textOf(model.description),
    });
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
    ? HarnessModelsReady.make({ models, fetchedAt })
    : modelsFallback(harness, "It reported no models.", fetchedAt);

export const probeGeminiModels = (
  harness: AcpHarness,
  cwd: string,
  spawnFn: AcpSpawnFn,
): Effect.Effect<HarnessModelStatus> =>
  probeModels(harness.id)((now) =>
    withProbeSession(harness, spawnFn, cwd, DEFAULT_PROBE_TIMEOUT, ({ setup }) =>
      Effect.succeed(modelsReadyOr(harness.id, decodeGeminiModels(setup), now)),
    ),
  ).pipe(Effect.withSpan("acpInfo.probeGeminiModels"));

/**
 * OpenCode tells which thinking levels a model has only once it is picked, so this picks each in
 * turn. That is local bookkeeping in OpenCode, a few milliseconds a model.
 */
export const probeOpenCodeModels = (
  harness: AcpHarness,
  cwd: string,
  spawnFn: AcpSpawnFn,
): Effect.Effect<HarnessModelStatus> =>
  probeModels(harness.id)((now) =>
    withProbeSession(
      harness,
      spawnFn,
      cwd,
      DEFAULT_PROBE_TIMEOUT,
      Effect.fnUntraced(function* ({ setup, request }) {
        const models = offeredModels(setup);
        const configOptions = setup.configOptions ?? [];
        const configId = findModelConfigOption(configOptions)?.id ?? "model";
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
          supportedThinkingLevels: thinkingLevelsOf(configOptions, "default", []),
        });
        const listed = toModelOptions(models, (id) => levels.get(id) ?? []);
        return modelsReadyOr(harness.id, [managed, ...listed], now);
      }),
    ),
  ).pipe(Effect.withSpan("acpInfo.probeOpenCodeModels"));

const RawAcpCommandSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  input: maybe(Schema.Struct({ hint: Schema.optionalKey(Schema.String) })),
});
const decodeRawAcpCommands = Schema.decodeUnknownOption(Schema.Array(RawAcpCommandSchema));

/** Commands that need a terminal or a browser sign-in, which these sessions don't have. */
const INTERACTIVE_COMMANDS = new Set(["login", "logout"]);

/** Decodes an ACP `available_commands_update` list. */
export const decodeAcpCommands = (raw: unknown, fetchedAt: number): HarnessCommandList =>
  Option.match(decodeRawAcpCommands(raw), {
    onNone: () =>
      commandsUnavailable("The command list came back in an unexpected format.", fetchedAt),
    onSome: (commands) =>
      commandsReady(
        commands.map(({ name, description, input }) => ({
          name,
          description,
          argumentHint: input?.hint,
        })),
        (name) => INTERACTIVE_COMMANDS.has(name),
        fetchedAt,
      ),
  });

const commandsInFrame = (frame: JsonRpcFrame): Option.Option<unknown> => {
  if (frame._tag !== "Notification" || frame.method !== "session/update") return Option.none();
  const update = Predicate.isObject(frame.params.update) ? frame.params.update : frame.params;
  return update.sessionUpdate === "available_commands_update"
    ? Option.fromUndefinedOr(update.availableCommands)
    : Option.none();
};

export const probeAcpCommands = (
  harness: AcpHarness,
  cwd: string,
  spawnFn: AcpSpawnFn,
  timeout: Duration.Input = DEFAULT_PROBE_TIMEOUT,
  grace: Duration.Input = DEFAULT_COMMANDS_GRACE,
): Effect.Effect<HarnessCommandList> =>
  probeCommands((now) =>
    withProbeSession(
      harness,
      spawnFn,
      cwd,
      timeout,
      Effect.fnUntraced(function* ({ seenFrames, nextFrame }) {
        // The list is a separate message that can arrive just before or just after the session.
        const early = Option.firstSomeOf(seenFrames.map(commandsInFrame));
        const list = Option.isSome(early)
          ? early
          : yield* nextFrame.pipe(
              Effect.map(commandsInFrame),
              Effect.repeat({ until: Option.isSome }),
              Effect.timeoutOption(grace),
              Effect.map(Option.flatten),
              Effect.orElseSucceed(() => Option.none<unknown>()),
            );
        return Option.match(list, {
          onNone: () => HarnessCommandsReady.make({ commands: [], fetchedAt: now }),
          onSome: (raw) => decodeAcpCommands(raw, now),
        });
      }),
    ),
  ).pipe(Effect.withSpan("acpInfo.probeAcpCommands"));
