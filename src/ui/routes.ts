import { Effect, Option, Predicate, Schema } from "effect";
import { Route, Router } from "effect/ui";
import { JiraProjectKey } from "../domain/ticket.ts";

export const AssigneeFilter = Schema.Literals(["anyone", "mine", "unassigned"]);
export type AssigneeFilter = typeof AssigneeFilter.Type;

export const DashboardRoute = Route.union({
  Jira: Route.make("/", {
    search: {
      q: Schema.optional(Schema.String),
      assignee: AssigneeFilter.pipe(
        Schema.withDecodingDefaultKey(Effect.succeed("anyone" as const)),
      ),
      status: Schema.optional(Schema.String),
      projects: Schema.optional(Schema.String),
    },
  }),
  Pipeline: Route.make("/pipeline"),
  Notifications: Route.make("/notifications"),
  Recaps: Route.make("/recaps"),
  NotFound: Route.make("/*"),
});
export type DashboardRoute = typeof DashboardRoute.Type;

export const JiraRoute = DashboardRoute.subset(["Jira"]);
export type JiraRoute = typeof JiraRoute.Type;

export const DashboardNavigation = Router.navigable(DashboardRoute);

export const parseProjectsParam = (raw: string | undefined): ReadonlyArray<JiraProjectKey> =>
  Predicate.isUndefined(raw) || raw.trim() === ""
    ? []
    : raw.split(",").flatMap((part) =>
        Option.match(Schema.decodeUnknownOption(JiraProjectKey)(part.trim()), {
          onNone: () => [],
          onSome: (key) => [key],
        }),
      );

export const formatProjectsParam = (projects: ReadonlyArray<string>): string | undefined => {
  const unique = Array.from(new Set(projects.filter((item) => item.trim().length > 0)));
  return unique.length === 0 ? undefined : unique.join(",");
};
