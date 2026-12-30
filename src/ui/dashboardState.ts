import { DateTime, Effect, Schema } from "effect";
import { Command, Query, UiSchema } from "effect/ui";
import { Dashboard, DashboardAction } from "../domain/dashboard.ts";
import { DashboardClient } from "./DashboardClient.ts";

export const ActResult = UiSchema.TaggedEnum({
  SucceededAct: { action: DashboardAction },
  FailedAct: { reason: Schema.String },
});
export type ActResult = typeof ActResult.Type;

export class WatchDashboard extends Query.StreamService<WatchDashboard>()("WatchDashboard", {
  success: Dashboard,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      DashboardClient,
      ({ watch }) =>
        () =>
          watch,
    ),
  );
}

export class Act extends Command.Service<Act>()("Act", {
  args: { action: DashboardAction },
  success: ActResult,
  group: ["action"],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      DashboardClient,
      ({ act }) =>
        ({ action }) =>
          act(action).pipe(
            Effect.match({
              onSuccess: () => ActResult.SucceededAct({ action }),
              onFailure: ({ message }) => ActResult.FailedAct({ reason: message }),
            }),
          ),
    ),
  );
}

export const formatTime = (at: DateTime.Utc): string =>
  DateTime.formatLocal(at, {
    locale: "en-GB",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
