import { Context, Cron, DateTime, Effect, Layer, Option, Result, Stream } from "effect";
import { WorkflowEngine } from "effect/workflow";
import { AppConfig, parseLocalCron } from "../config.ts";
import {
  ActionRejected,
  type Dashboard,
  type NotificationId,
  type Schedule,
  type ScheduleId,
} from "../domain/dashboard.ts";
import { type RecapId, RecapId as RecapIdSchema, RecapRunId } from "../domain/recap.ts";
import { ReadModel } from "../runtime/ReadModel.ts";
import { RecapWorkflow } from "./RecapWorkflow.ts";
import { RECAPS } from "./recaps.ts";

export const cronExpressions = Effect.map(
  AppConfig,
  ({ tickets, recaps }): Record<ScheduleId, string> => ({
    "ticket-scan": tickets.scanCron,
    "friday-recap": recaps.friday.cron,
    "monthly-recap": recaps.monthly.cron,
  }),
);
// The config schema already refused expressions that don't parse.
export const toCron = (expression: string) => Result.getOrThrow(parseLocalCron(expression));

export const startRecap = (recapId: RecapId, at: DateTime.Utc, trigger: "manual" | "scheduled") =>
  RecapWorkflow.execute(
    { recapId, at, runId: RecapRunId.make(`${recapId}/${trigger}/${DateTime.formatIso(at)}`) },
    { discard: true },
  );

/** Recap runs, and the state both dashboard views show. */
export class Workbench extends Context.Service<
  Workbench,
  {
    readonly runRecap: (id: RecapId) => Effect.Effect<void, ActionRejected>;
    readonly setPaused: (id: ScheduleId, paused: boolean) => Effect.Effect<void>;
    readonly markNotificationRead: (id: NotificationId) => Effect.Effect<void>;
    readonly markAllNotificationsRead: Effect.Effect<void>;
    readonly clearNotifications: Effect.Effect<void>;
    /** The whole dashboard, now and after every change. */
    readonly dashboard: Stream.Stream<Dashboard>;
  }
>()("clankerscode/workflows/Workbench") {
  static readonly layer = Layer.effect(
    Workbench,
    Effect.gen(function* () {
      const config = yield* AppConfig;
      const readModel = yield* ReadModel;
      const engine = yield* WorkflowEngine.WorkflowEngine;
      const crons = yield* cronExpressions;

      const runRecap = Effect.fn("Workbench.runRecap")(function* (id: RecapId) {
        const latest = yield* readModel.latestRecap(id);
        const running = Option.exists(
          latest,
          ({ state }) => state._tag === "Gathering" || state._tag === "Formatting",
        );
        if (running) {
          return yield* new ActionRejected({ message: `${RECAPS[id].name} is already running` });
        }
        yield* startRecap(id, yield* DateTime.now, "manual").pipe(
          Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
        );
      });

      const schedule = Effect.fnUntraced(function* (id: ScheduleId) {
        const cron = crons[id];
        const paused = yield* readModel.isPaused(id);
        const next = DateTime.fromDateUnsafe(Cron.next(toCron(cron), yield* DateTime.now));
        const state: Schedule["state"] = paused
          ? { _tag: "Paused" }
          : { _tag: "Active", nextRunAt: next };
        return { id, cron, state };
      });

      const snapshot = Effect.gen(function* () {
        return {
          jiraAvailableProjects: yield* readModel.jiraCatalog,
          jiraCatalogError: yield* readModel.jiraCatalogError,
          pickedJiraProjects: yield* readModel.pickedJiraProjects,
          jiraProjects: config.tickets.repositories.map(({ jiraProject }) => jiraProject),
          jiraUserEmail: config.recaps.userEmail,
          jiraIssues: yield* readModel.jiraIssues,
          jiraSync: Option.getOrNull(yield* readModel.jiraSync),
          ticketScan: yield* schedule("ticket-scan"),
          lastScan: Option.getOrNull(yield* readModel.lastScan),
          tickets: yield* readModel.tickets,
          notifications: yield* readModel.notifications,
          recaps: yield* Effect.forEach(RecapIdSchema.literals, (recapId) =>
            Effect.gen(function* () {
              return {
                recapId,
                name: RECAPS[recapId].name,
                description: RECAPS[recapId].description,
                schedule: yield* schedule(recapId),
                latestRun: Option.getOrNull(yield* readModel.latestRecap(recapId)),
                latestSuccess: Option.getOrNull(yield* readModel.latestRecapSuccess(recapId)),
              };
            }),
          ),
        };
      });

      return Workbench.of({
        runRecap,
        setPaused: readModel.setPaused,
        markNotificationRead: readModel.markNotificationRead,
        markAllNotificationsRead: readModel.markAllNotificationsRead,
        clearNotifications: readModel.clearNotifications,
        dashboard: readModel.changes.pipe(
          // A slow browser gets the newest state, not a queue of old ones.
          Stream.buffer({ capacity: 1, strategy: "sliding" }),
          Stream.mapEffect(() => snapshot),
        ),
      });
    }),
  );
}
