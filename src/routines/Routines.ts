import { randomUUID } from "node:crypto";
import {
  Cause,
  Clock,
  Config,
  Context,
  Cron,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Match,
  Path,
  Predicate,
  PubSub,
  Ref,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SqlClient } from "effect/sql";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import { NonBlankString, type TurnRequest } from "../harness/schema.ts";
import {
  ApprovalDeny,
  PlanFinishReadOnly,
  QuestionDismissed,
  type HarnessPrompt,
  type UserResponse,
} from "../harness/userRequests.ts";
import { DEFAULT_ROUTINES_DIR, loadRoutinesFromDir, type LoadedRoutine } from "./loader.ts";
import {
  RoutineAlreadyRunning,
  RoutineError,
  RoutineExecutionFailed,
  RoutineId,
  RoutineListResult,
  RoutineNotFound,
  RoutineRun,
  RoutineRunDone,
  RoutineRunFailed,
  RoutineRunId,
  RoutineRunRunning,
  type RoutineRunState,
  RoutinesChangedEvent,
  RoutineSummary,
  type RoutineTrigger,
} from "./schema.ts";
import {
  RoutineLlm,
  type RoutineLlmRequest,
  type RoutineOutput,
  RoutineOutputSchema,
  RoutineShell,
  type RoutineShellOptions,
  RoutineStepError,
} from "./sdk.ts";

const MAX_RUNS_PER_ROUTINE = 30;
const SHELL_TIMEOUT = "5 minutes";
const LLM_TIMEOUT = "5 minutes";
const CRON_TICK_INTERVAL = "30 seconds";
const ROUTINE_LLM_SYSTEM_PROMPT = NonBlankString.make(
  "You are formatting data for an automated personal routine. Respond with the requested output directly and do not invoke tools or ask follow-up questions.",
);

const RoutineRunJson = Schema.fromJsonString(RoutineRun);
const encodeRun = Schema.encodeEffect(RoutineRunJson);
const decodeRunRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ data: RoutineRunJson })),
);
const decodeStateRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ routine_id: RoutineId, paused: Schema.Number })),
);
const decodeRunId = Schema.decodeUnknownEffect(RoutineRunId);
const decodeNonBlank = Schema.decodeUnknownEffect(NonBlankString);
const decodeRoutineReturn = Schema.decodeUnknownEffect(
  Schema.Union([Schema.String, RoutineOutputSchema]),
);

class RoutineOutputError extends Schema.TaggedError<RoutineOutputError>()("RoutineOutputError", {
  message: Schema.String,
}) {}

const collectStream = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);

const makeRoutineShell = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  RoutineShell.of({
    run: (command: string, options?: RoutineShellOptions) =>
      Effect.gen(function* () {
        const spawnOptions: {
          stdin: "ignore";
          forceKillAfter: "3 seconds";
          extendEnv?: boolean;
          cwd?: string;
          env?: Record<string, string | undefined>;
        } = {
          stdin: "ignore",
          forceKillAfter: "3 seconds",
        };
        if (Predicate.isNotUndefined(options?.cwd)) {
          spawnOptions.cwd = options.cwd;
        }
        if (Predicate.isNotUndefined(options?.env)) {
          spawnOptions.extendEnv = true;
          spawnOptions.env = options.env;
        }
        const [stdout, stderr, exitCode] = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make("bash", ["-euo", "pipefail", "-c", command], spawnOptions),
            );
            return yield* Effect.all(
              [collectStream(handle.stdout), collectStream(handle.stderr), handle.exitCode],
              { concurrency: "unbounded" },
            );
          }),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new RoutineStepError({
                step: "shell",
                message: `Failed to run shell command: ${cause.message}`,
              }),
          ),
        );
        if (exitCode !== 0) {
          const detail = stderr.trim() || stdout.trim() || `Exited with code ${exitCode}`;
          return yield* new RoutineStepError({ step: "shell", message: detail });
        }
        return stdout.trimEnd();
      }).pipe(
        Effect.timeoutOrElse({
          duration: SHELL_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new RoutineStepError({
                step: "shell",
                message: `Command timed out after ${SHELL_TIMEOUT}`,
              }),
            ),
        }),
      ),
  });

const makeRoutineLlm = (adapter: HarnessAdapter["Service"], defaultCwd: string) =>
  RoutineLlm.of({
    complete: (request: RoutineLlmRequest) =>
      Effect.gen(function* () {
        const fullPromptText =
          Predicate.isNotUndefined(request.input) && request.input.trim().length > 0
            ? `${request.prompt.trim()}\n\n---\n\n${request.input}`
            : request.prompt.trim();
        const prompt = yield* decodeNonBlank(fullPromptText).pipe(
          Effect.mapError(
            () => new RoutineStepError({ step: "llm", message: "LLM prompt must not be blank" }),
          ),
        );
        const cwd = yield* decodeNonBlank(request.cwd ?? defaultCwd).pipe(
          Effect.mapError(
            () =>
              new RoutineStepError({
                step: "llm",
                message: "Working directory must not be blank",
              }),
          ),
        );
        const turnRequest: TurnRequest = {
          target: request.target,
          cwd,
          prompt,
          mode: "plan",
          systemPrompt: ROUTINE_LLM_SYSTEM_PROMPT,
          setup: "full",
          mcpServers: [],
        };

        const declineUnattendedRequest = (prompt: HarnessPrompt): Effect.Effect<UserResponse> =>
          Effect.succeed(
            Match.type<HarnessPrompt>().pipe(
              Match.tagsExhaustive({
                Approval: () => ApprovalDeny.make({}),
                Question: () => QuestionDismissed.make({}),
                Plan: () => PlanFinishReadOnly.make({}),
              }),
            )(prompt),
          );

        const streamedText = yield* adapter.runTurn(turnRequest, declineUnattendedRequest).pipe(
          Stream.runFold(
            () => "",
            (acc, event) =>
              Match.type<typeof event>().pipe(
                Match.tagsExhaustive({
                  SessionReady: () => acc,
                  TextDelta: (e) => `${acc}${e.text}`,
                  ToolStarted: () => acc,
                  ToolSucceeded: () => acc,
                  ToolFailed: () => acc,
                  SubagentUpdated: () => acc,
                  ContextUsageUpdated: () => acc,
                  ContextCompacted: () => acc,
                  RateLimitUpdated: () => acc,
                  TurnCompleted: () => acc,
                }),
              )(event),
          ),
          Effect.mapError(
            (err) =>
              new RoutineStepError({
                step: "llm",
                message: `LLM completion failed (${err.reason.harness}): ${err.reason.message}`,
              }),
          ),
          Effect.timeoutOrElse({
            duration: LLM_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new RoutineStepError({
                  step: "llm",
                  message: `LLM completion timed out after ${LLM_TIMEOUT}`,
                }),
              ),
          }),
        );

        const result = streamedText.trim();
        if (result.length === 0) {
          return yield* new RoutineStepError({
            step: "llm",
            message: "LLM returned an empty response",
          });
        }
        return result;
      }),
  });

const normalizeOutput = (value: RoutineOutput | string): RoutineOutput =>
  Predicate.isString(value) ? { output: value } : value;

const formatFailure = (cause: Cause.Cause<unknown>): string => {
  const err = Cause.squash(cause);
  if (Schema.is(RoutineStepError)(err)) {
    return `[${err.step}] ${err.message}`;
  }
  if (Predicate.isError(err)) {
    return err.message;
  }
  return Cause.pretty(cause);
};

const minuteKeyOf = (ms: number): number => Math.floor(ms / 60_000);

export interface RoutinesOptions {
  readonly routinesDir?: string;
  readonly enableScheduler?: boolean;
}

/**
 * Discovers personal Effect-TS routines from `local/routines/*.ts`, executes
 * them on schedule or on demand, and persists run history & pause state in SQLite.
 */
export class Routines extends Context.Service<
  Routines,
  {
    readonly list: () => Effect.Effect<RoutineListResult>;
    readonly listRuns: (routineId: RoutineId) => Effect.Effect<ReadonlyArray<RoutineRun>>;
    readonly runNow: (
      routineId: RoutineId,
      trigger?: RoutineTrigger,
    ) => Effect.Effect<RoutineRun, RoutineError>;
    readonly setPaused: (
      routineId: RoutineId,
      paused: boolean,
    ) => Effect.Effect<void, RoutineError>;
    readonly changes: Stream.Stream<RoutinesChangedEvent>;
  }
>()("clankerscode/routines/Routines") {
  static readonly layer = (options?: RoutinesOptions) =>
    Layer.effect(
      Routines,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const adapter = yield* HarnessAdapter;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const configuredRoutinesDir = yield* Config.String("ROUTINES_DIR").pipe(
          Config.withDefault(DEFAULT_ROUTINES_DIR),
          Effect.orElseSucceed(() => DEFAULT_ROUTINES_DIR),
        );
        const routinesDir = options?.routinesDir ?? configuredRoutinesDir;
        const enableScheduler = options?.enableScheduler ?? true;
        const defaultCwd = process.cwd();

        const shellService = makeRoutineShell(spawner);
        const llmService = makeRoutineLlm(adapter, defaultCwd);

        const loaderContext = Context.make(FileSystem.FileSystem, fs).pipe(
          Context.add(Path.Path, path),
        );
        const routineRunContext = loaderContext.pipe(
          Context.add(RoutineShell, shellService),
          Context.add(RoutineLlm, llmService),
        );

        const runningIds = yield* Ref.make<ReadonlySet<RoutineId>>(new Set());
        const lastFiredMinute = yield* Ref.make<ReadonlyMap<RoutineId, number>>(new Map());
        const changesPubSub = yield* Effect.acquireRelease(
          PubSub.unbounded<RoutinesChangedEvent>(),
          PubSub.shutdown,
        );

        const notifyChanged = PubSub.publish(changesPubSub, RoutinesChangedEvent.make({})).pipe(
          Effect.asVoid,
        );

        const loadRoutines = loadRoutinesFromDir(routinesDir).pipe(Effect.provide(loaderContext));

        const readPausedMap = Effect.gen(function* () {
          const rows = yield* sql`SELECT routine_id, paused FROM routine_state`;
          const decoded = yield* decodeStateRows(rows);
          return new Map<RoutineId, boolean>(decoded.map((r) => [r.routine_id, r.paused !== 0]));
        }).pipe(Effect.orDie);

        const saveRun = (run: RoutineRun) =>
          Effect.gen(function* () {
            const encoded = yield* encodeRun(run);
            yield* sql`INSERT INTO routine_runs (id, routine_id, data, started_at)
              VALUES (${run.id}, ${run.routineId}, ${encoded}, ${run.state.startedAt})
              ON CONFLICT(id) DO UPDATE SET data = excluded.data`;
          }).pipe(Effect.orDie);

        const listRuns = Effect.fn("Routines.listRuns")(function* (routineId: RoutineId) {
          const rows = yield* sql`SELECT data FROM routine_runs
            WHERE routine_id = ${routineId}
            ORDER BY started_at DESC
            LIMIT ${MAX_RUNS_PER_ROUTINE}`;
          const decoded = yield* decodeRunRows(rows);
          return decoded.map((r) => r.data);
        }, Effect.orDie);

        const latestRunByRoutine = Effect.gen(function* () {
          const rows = yield* sql`SELECT r.data FROM routine_runs r
            INNER JOIN (
              SELECT routine_id, MAX(started_at) AS max_started
              FROM routine_runs
              GROUP BY routine_id
            ) latest
            ON r.routine_id = latest.routine_id AND r.started_at = latest.max_started`;
          const decoded = yield* decodeRunRows(rows);
          const byId = new Map<RoutineId, RoutineRun>();
          for (const row of decoded) {
            if (!byId.has(row.data.routineId)) {
              byId.set(row.data.routineId, row.data);
            }
          }
          return byId;
        }).pipe(Effect.orDie);

        const list = Effect.fn("Routines.list")(function* () {
          const loaded = yield* loadRoutines;
          const pausedMap = yield* readPausedMap;
          const latestMap = yield* latestRunByRoutine;
          const now = new Date(yield* Clock.currentTimeMillis);

          const routines: Array<RoutineSummary> = loaded.routines.map((r) => {
            const paused = pausedMap.get(r.id) ?? false;
            const nextRunAt = paused ? null : Cron.next(r.cron, now).getTime();
            const latestRun = latestMap.get(r.id) ?? null;
            return Predicate.isNotUndefined(r.description)
              ? RoutineSummary.make({
                  id: r.id,
                  name: r.name,
                  description: r.description,
                  cron: r.cronExpression,
                  filePath: r.filePath,
                  paused,
                  nextRunAt,
                  latestRun,
                })
              : RoutineSummary.make({
                  id: r.id,
                  name: r.name,
                  cron: r.cronExpression,
                  filePath: r.filePath,
                  paused,
                  nextRunAt,
                  latestRun,
                });
          });

          return RoutineListResult.make({
            routinesDir: loaded.routinesDir,
            routines,
            loadErrors: [...loaded.loadErrors],
          });
        });

        const executeLoaded = Effect.fn("Routines.executeLoaded")(function* (
          routine: LoadedRoutine,
          trigger: RoutineTrigger,
        ) {
          const acquired = yield* Ref.modify(runningIds, (set) => {
            if (set.has(routine.id)) return [false, set] as const;
            const next = new Set(set);
            next.add(routine.id);
            return [true, next] as const;
          });
          if (!acquired) {
            return yield* new RoutineError({
              reason: RoutineAlreadyRunning.make({ routineId: routine.id }),
            });
          }

          return yield* Effect.gen(function* () {
            const startedAt = yield* Clock.currentTimeMillis;
            const runId = yield* decodeRunId(`run-${startedAt}-${randomUUID().slice(0, 8)}`).pipe(
              Effect.orDie,
            );
            const runningRecord = RoutineRun.make({
              id: runId,
              routineId: routine.id,
              trigger,
              state: RoutineRunRunning.make({ startedAt }),
            });
            yield* saveRun(runningRecord);
            yield* notifyChanged;

            const exit = yield* routine.run.pipe(
              Effect.flatMap((raw) =>
                decodeRoutineReturn(raw).pipe(
                  Effect.mapError(
                    () =>
                      new RoutineOutputError({
                        message:
                          "Routine must return a string or `{ output: string, rawInput?: string }`",
                      }),
                  ),
                ),
              ),
              Effect.provide(routineRunContext),
              Effect.exit,
            );

            const finishedAt = yield* Clock.currentTimeMillis;
            const finalRecord = Exit.match(exit, {
              onSuccess: (rawResult) => {
                const normalized = normalizeOutput(rawResult);
                const state = Predicate.isNotUndefined(normalized.rawInput)
                  ? RoutineRunDone.make({
                      startedAt,
                      finishedAt,
                      output: normalized.output,
                      rawInput: normalized.rawInput,
                    })
                  : RoutineRunDone.make({
                      startedAt,
                      finishedAt,
                      output: normalized.output,
                    });
                return RoutineRun.make({
                  id: runId,
                  routineId: routine.id,
                  trigger,
                  state,
                });
              },
              onFailure: (cause) =>
                RoutineRun.make({
                  id: runId,
                  routineId: routine.id,
                  trigger,
                  state: RoutineRunFailed.make({
                    startedAt,
                    finishedAt,
                    error: formatFailure(cause),
                  }),
                }),
            });

            yield* saveRun(finalRecord);
            yield* notifyChanged;

            return yield* Match.type<RoutineRunState>().pipe(
              Match.tagsExhaustive({
                Failed: (state) =>
                  Effect.fail(
                    new RoutineError({
                      reason: RoutineExecutionFailed.make({
                        routineId: routine.id,
                        message: state.error,
                      }),
                    }),
                  ),
                Done: () => Effect.succeed(finalRecord),
                Running: () => Effect.succeed(finalRecord),
              }),
            )(finalRecord.state);
          }).pipe(
            Effect.ensuring(
              Ref.update(runningIds, (set) => {
                const next = new Set(set);
                next.delete(routine.id);
                return next;
              }),
            ),
          );
        });

        const runNow = Effect.fn("Routines.runNow")(function* (
          routineId: RoutineId,
          trigger: RoutineTrigger = "manual",
        ) {
          const loaded = yield* loadRoutines;
          const routine = loaded.routines.find((r) => r.id === routineId);
          if (Predicate.isUndefined(routine)) {
            return yield* new RoutineError({
              reason: RoutineNotFound.make({ routineId }),
            });
          }
          return yield* executeLoaded(routine, trigger);
        });

        const setPaused = Effect.fn("Routines.setPaused")(function* (
          routineId: RoutineId,
          paused: boolean,
        ) {
          const loaded = yield* loadRoutines;
          if (!loaded.routines.some((r) => r.id === routineId)) {
            return yield* new RoutineError({
              reason: RoutineNotFound.make({ routineId }),
            });
          }
          const now = yield* Clock.currentTimeMillis;
          yield* sql`INSERT INTO routine_state (routine_id, paused, updated_at)
            VALUES (${routineId}, ${paused ? 1 : 0}, ${now})
            ON CONFLICT(routine_id) DO UPDATE SET
              paused = excluded.paused,
              updated_at = excluded.updated_at`.pipe(Effect.orDie);
          yield* notifyChanged;
        });

        const tickScheduler = Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          const minuteKey = minuteKeyOf(nowMs);
          // Match on the minute boundary (:00s) so 5-field cron expressions fire reliably
          // regardless of which second within the minute the polling tick lands on.
          const minuteDate = new Date(minuteKey * 60_000);
          const loaded = yield* loadRoutines;
          const pausedMap = yield* readPausedMap;

          for (const routine of loaded.routines) {
            if (pausedMap.get(routine.id) ?? false) continue;
            if (!Cron.match(routine.cron, minuteDate)) continue;
            const shouldFire = yield* Ref.modify(lastFiredMinute, (map) => {
              if (map.get(routine.id) === minuteKey) return [false, map] as const;
              const next = new Map(map);
              next.set(routine.id, minuteKey);
              return [true, next] as const;
            });
            if (!shouldFire) continue;
            yield* executeLoaded(routine, "cron").pipe(
              Effect.catch((err) =>
                Effect.logWarning(`Scheduled routine "${routine.id}" failed: ${err.reason._tag}`),
              ),
              Effect.forkScoped,
            );
          }
        });

        const recoverOrphanedRuns = Effect.gen(function* () {
          const rows = yield* sql`SELECT data FROM routine_runs`;
          const decoded = yield* decodeRunRows(rows);
          const now = yield* Clock.currentTimeMillis;
          for (const row of decoded) {
            const run = row.data;
            yield* Match.type<RoutineRunState>().pipe(
              Match.tagsExhaustive({
                Running: (state) =>
                  run.trigger !== "cli"
                    ? saveRun(
                        RoutineRun.make({
                          id: run.id,
                          routineId: run.routineId,
                          trigger: run.trigger,
                          state: RoutineRunFailed.make({
                            startedAt: state.startedAt,
                            finishedAt: now,
                            error: "Interrupted by server restart",
                          }),
                        }),
                      )
                    : Effect.void,
                Done: () => Effect.void,
                Failed: () => Effect.void,
              }),
            )(run.state);
          }
        }).pipe(Effect.orDie);

        if (enableScheduler) {
          yield* recoverOrphanedRuns;
          yield* tickScheduler.pipe(
            Effect.repeat(Schedule.spaced(CRON_TICK_INTERVAL)),
            Effect.forkScoped,
          );
        }

        return Routines.of({
          list,
          listRuns,
          runNow,
          setPaused,
          changes: Stream.fromPubSub(changesPubSub),
        });
      }),
    );
}
