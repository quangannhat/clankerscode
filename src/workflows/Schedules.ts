import { Effect, Layer } from "effect";
import { ClusterCron } from "effect/cluster";
import type { ScheduleId } from "../domain/dashboard.ts";
import type { RecapId } from "../domain/recap.ts";
import { ReadModel } from "../runtime/ReadModel.ts";
import { Tickets } from "./Tickets.ts";
import { cronExpressions, startRecap, toCron } from "./Workbench.ts";

/** The cron jobs. A pause skips runs but keeps the schedule, so resuming needs no catch-up. */
export const SchedulesLayer = Layer.unwrap(
  Effect.gen(function* () {
    const crons = yield* cronExpressions;
    const readModel = yield* ReadModel;
    const tickets = yield* Tickets;
    const unlessPaused = <E, R>(id: ScheduleId, job: Effect.Effect<void, E, R>) =>
      Effect.flatMap(readModel.isPaused(id), (paused) => (paused ? Effect.void : job));

    const recap = (id: RecapId) =>
      ClusterCron.make({
        name: id,
        cron: toCron(crons[id]),
        // The laptop may be off on Friday evening. A recap is still wanted on Monday.
        skipIfOlderThan: "4 days",
        execute: unlessPaused(
          id,
          Effect.flatMap(ClusterCron.CurrentScheduledTime, (at) =>
            Effect.asVoid(startRecap(id, at, "scheduled")),
          ),
        ),
      });

    return Layer.mergeAll(
      ClusterCron.make({
        name: "ticket-scan",
        cron: toCron(crons["ticket-scan"]),
        execute: unlessPaused("ticket-scan", Effect.asVoid(tickets.syncJira)),
      }),
      recap("friday-recap"),
      recap("monthly-recap"),
    );
  }),
);
