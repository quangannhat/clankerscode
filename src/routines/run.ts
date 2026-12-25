import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Config, Console, Effect, Layer, Match, Path, Predicate, Schema } from "effect";
import { RoutingAdapterLayer } from "../harness/RoutingAdapter.ts";
import { sqliteDatabase } from "../orchestrator/Store.ts";
import { Routines } from "./Routines.ts";
import { RoutineId, type RoutineError } from "./schema.ts";

const formatError = (err: RoutineError): string =>
  Match.type<RoutineError["reason"]>().pipe(
    Match.tagsExhaustive({
      RoutineNotFound: (r) => `Routine not found: "${r.routineId}"`,
      RoutineAlreadyRunning: (r) => `Routine "${r.routineId}" is already running`,
      RoutineExecutionFailed: (r) => `Routine "${r.routineId}" failed: ${r.message}`,
    }),
  )(err.reason);

const program = Effect.gen(function* () {
  const rawId = process.argv[2];
  if (Predicate.isUndefined(rawId) || rawId.length === 0) {
    yield* Console.error("Usage: node src/routines/run.ts <routine-id>");
    process.exitCode = 1;
    return;
  }
  const routineId = yield* Schema.decodeUnknownEffect(RoutineId)(rawId).pipe(
    Effect.mapError(() => new Error(`Invalid routine id "${rawId}"`)),
  );
  const path = yield* Path.Path;
  const dbPath = yield* Config.String("DB_PATH").pipe(
    Config.withDefault(path.join(process.cwd(), ".data", "clankerscode.sqlite")),
  );

  const Database = sqliteDatabase(dbPath);
  const RoutinesLive = Routines.layer({ enableScheduler: false }).pipe(
    Layer.provide(Database),
    Layer.provide(RoutingAdapterLayer),
  );

  const runResult = yield* Effect.gen(function* () {
    const routines = yield* Routines;
    return yield* routines.runNow(routineId, "cli");
  }).pipe(
    Effect.provide(RoutinesLive),
    Effect.catchTag("RoutineError", (err) =>
      Console.error(formatError(err)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            process.exitCode = 1;
            return null;
          }),
        ),
      ),
    ),
  );

  if (Predicate.isNotNull(runResult) && runResult.state._tag === "Done") {
    yield* Console.log(runResult.state.output);
  }
}).pipe(Effect.provide(NodeServices.layer));

NodeRuntime.runMain(program);
