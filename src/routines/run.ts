import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Config, Console, Effect, Layer, Match, Path, Predicate, Schema } from "effect";
import { RoutingAdapterLayer } from "../harness/RoutingAdapter.ts";
import { sqliteDatabase } from "../orchestrator/Store.ts";
import { Routines } from "./Routines.ts";
import { RoutineId, type RoutineError, type RoutineRunState } from "./schema.ts";

class RoutineCliError extends Schema.TaggedError<RoutineCliError>()("RoutineCliError", {
  message: Schema.String,
}) {}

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
    yield* Console.error("Usage: node src/routines/run.ts <routine-id>");
    return yield* new RoutineCliError({
      message: "Usage: node src/routines/run.ts <routine-id>",
    });
  }
  const routineId = yield* Schema.decodeUnknownEffect(RoutineId)(rawId).pipe(
    Effect.mapError(() => new RoutineCliError({ message: `Invalid routine id "${rawId}"` })),
  );

  const runResult = yield* Effect.gen(function* () {
    const routines = yield* Routines;
    return yield* routines
      .runNow(routineId, "cli")
      .pipe(Effect.tapError((err) => Console.error(formatError(err))));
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
