import { Route, Router } from "effect/ui";

export const DashboardRoute = Route.union({
  Jira: Route.make("/"),
  Pipeline: Route.make("/pipeline"),
  Notifications: Route.make("/notifications"),
  Recaps: Route.make("/recaps"),
  NotFound: Route.make("/*"),
});
export type DashboardRoute = typeof DashboardRoute.Type;

export const DashboardNavigation = Router.navigable(DashboardRoute);
