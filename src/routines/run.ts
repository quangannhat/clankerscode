import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Config, Console, Effect, Layer, Match, Path, Predicate, Runtime, Schema } from "effect";
import { RoutingAdapterLayer } from "../harness/RoutingAdapter.ts";
import { sqliteDatabase } from "../orchestrator/Store.ts";
import { Routines } from "./Routines.ts";
import { RoutineId, type RoutineError, type RoutineRunState } from "./schema.ts";

class RoutineCliError extends Schema.TaggedError<RoutineCliError>()("RoutineCliError", {
  message: Schema.String,
}) {
  // Already printed to stderr, so `runMain` only needs to set the exit code.
  readonly [Runtime.errorReported] = false;
}

const failCli = (message: string) =>
  Console.error(message).pipe(Effect.andThen(Effect.fail(new RoutineCliError({ message }))));

const formatError = (err: RoutineError): string =>
  Match.type<RoutineError["reason"]>().pipe(
    Match.tagsExhaustive({
      RoutineNotFound: (r) => `Routine not found: "${r.routineId}"`,
      RoutineAlreadyRunning: (r) => `Routine "${r.routineId}" is already running`,
      RoutineExecutionFailed: (r) => `Routine "${r.routineId}" failed: ${r.message}`,
    }),
  )(err.reason);

const AppLayer = Layer.unwrap(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const dbPath = yield* Config.String("DB_PATH").pipe(
      Config.withDefault(path.join(process.cwd(), ".data", "clankerscode.sqlite")),
    );
    const Database = sqliteDatabase(dbPath);
    return Routines.layer({ enableScheduler: false }).pipe(
      Layer.provide(Database),
      Layer.provide(RoutingAdapterLayer),
    );
  }),
).pipe(Layer.provide(NodeServices.layer));

const program = Effect.gen(function* () {
  const rawId = process.argv[2];
  if (Predicate.isUndefined(rawId) || rawId.length === 0) {
    return yield* failCli("Usage: node src/routines/run.ts <routine-id>");
  }
  const routineId = yield* Schema.decodeUnknownEffect(RoutineId)(rawId).pipe(
    Effect.catchTag("SchemaError", () => failCli(`Invalid routine id "${rawId}"`)),
  );

  const runResult = yield* Effect.gen(function* () {
    const routines = yield* Routines;
    return yield* routines
      .runNow(routineId, "cli")
      .pipe(Effect.catchTag("RoutineError", (err) => failCli(formatError(err))));
  }).pipe(Effect.provide(AppLayer));

  yield* Match.type<RoutineRunState>().pipe(
    Match.tagsExhaustive({
      Done: (state) => Console.log(state.output),
      Running: () => Effect.void,
      Failed: () => Effect.void,
    }),
  )(runResult.state);
});

NodeRuntime.runMain(program);
