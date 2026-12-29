import { Effect, Schema } from "effect";
import { Route } from "effect/ui";
import { BotId, ChatSessionId, ProjectId, WorkTaskId } from "../orchestrator/schema.ts";
import { RoutineId } from "../routines/schema.ts";

export const SidebarTab = Schema.Literals(["sessions", "tasks"]);
export type SidebarTab = typeof SidebarTab.Type;

/** Where you are, as the URL says it. */
export const AppRoute = Route.union({
  Home: Route.make("/"),
  NewProject: Route.make("/new-project"),
  Usage: Route.make("/usage"),
  Routines: Route.make("/routines", { search: { routine: Schema.optional(RoutineId) } }),
  /** Each tab keeps what it shows while you look at the other. */
  Project: Route.make("/projects/:projectId", {
    params: { projectId: ProjectId },
    search: {
      tab: SidebarTab.pipe(Schema.withDecodingDefaultKey(Effect.succeed("sessions" as const))),
      bot: Schema.optional(BotId),
      /** A one-off chat; it's shown instead of the bot. */
      chat: Schema.optional(ChatSessionId),
      task: Schema.optional(WorkTaskId),
    },
  }),
  NotFound: Route.make("/*"),
});
export type AppRoute = typeof AppRoute.Type;
export const ProjectRoute = AppRoute.cases.Project;
export type ProjectRoute = typeof ProjectRoute.Type;
