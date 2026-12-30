import { Layer, Predicate, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Head, Router, UiSchema } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { Button, NavigationLinks, ToastProvider } from "effect/ui/kit";
import { DashboardClient } from "./DashboardClient.ts";
import { Act, WatchDashboard } from "./dashboardState.ts";
import { JiraPage } from "./pages/JiraPage.ts";
import { NotificationsPage } from "./pages/NotificationsPage.ts";
import { PipelinePage } from "./pages/PipelinePage.ts";
import { RecapsPage } from "./pages/RecapsPage.ts";
import { DashboardNavigation, DashboardRoute } from "./routes.ts";

const DashboardMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: DashboardRoute },
  RequestedJira: {},
});

const DashboardContent = Html.component({
  name: "Dashboard",
  props: Schema.Struct({ route: DashboardRoute }),
  model: Schema.Struct({ route: DashboardRoute }),
  message: DashboardMessage,
  queries: { dashboard: { query: WatchDashboard, args: () => ({}) } },
}).make({
  init: ($) => ({ route: $.props.route }),
  subscriptions: ({ model }) => [
    Router.subscription(DashboardRoute, model.route, (route) =>
      DashboardMessage.ChangedRoute({ route }),
    ),
  ],
  update: {
    ChangedRoute: ($, { route }) => $.evolve({ route }),
    RequestedJira: ($) => $.run(DashboardNavigation.Jira.push().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const unreadNotifications = AsyncResult.isSuccess(h.queries.dashboard)
      ? h.queries.dashboard.value.notifications.filter((item) => !item.read).length
      : 0;
    const navItems = [
      {
        key: "Jira",
        href: DashboardRoute.Jira.href(),
        label: "Jira",
        active: model.route._tag === "Jira",
      },
      {
        key: "Pipeline",
        href: DashboardRoute.Pipeline.href(),
        label: "Pipeline",
        active: model.route._tag === "Pipeline",
      },
      {
        key: "Notifications",
        href: DashboardRoute.Notifications.href(),
        label: "Notifications",
        active: model.route._tag === "Notifications",
        badge: unreadNotifications,
      },
      {
        key: "Recaps",
        href: DashboardRoute.Recaps.href(),
        label: "Recaps",
        active: model.route._tag === "Recaps",
      },
    ];

    return h.div.class("page").children(
      h.header(
        h.img.attrs({ src: "/favicon.svg", alt: "" }),
        h.h1("clankerscode"),
        NavigationLinks(h, {
          view: (nav) =>
            nav.root(h.nav.attr("aria-label", "Main")).children(
              nav.list(h.ul.class("nav-list")).children(
                navItems.map((item) =>
                  nav.item(h.li.key(item.key)).children(
                    nav
                      .link({
                        element: h.a.class("nav-link").attr("href", item.href),
                        active: item.active,
                      })
                      .children(
                        item.label,
                        Predicate.isNotUndefined(item.badge) &&
                          item.badge > 0 && [
                            " ",
                            h.span.class("nav-badge").children(String(item.badge)),
                          ],
                      ),
                  ),
                ),
              ),
            ),
        }),
      ),
      AsyncResult.match(h.queries.dashboard, {
        onInitial: () => h.p.class("empty").children("Connecting…"),
        onFailure: () => h.p.class("empty").children("The dashboard stopped. Reload the page."),
        onSuccess: ({ value, waiting }) => [
          waiting &&
            h.p
              .class("offline")
              .attr("role", "status")
              .children("Lost the connection. This is the last known state."),
          DashboardRoute.match(model.route, {
            Jira: (route) =>
              JiraPage(h, {
                key: DashboardRoute.printPath(route),
                props: { route, dashboard: value },
              }),
            Pipeline: (route) =>
              PipelinePage(h, {
                key: DashboardRoute.printPath(route),
                props: { dashboard: value },
              }),
            Notifications: (route) =>
              NotificationsPage(h, {
                key: DashboardRoute.printPath(route),
                props: { dashboard: value },
              }),
            Recaps: (route) =>
              RecapsPage(h, {
                key: DashboardRoute.printPath(route),
                props: { dashboard: value },
              }),
            NotFound: () =>
              h.main(
                h.p.class("empty").children("Page not found."),
                h.div
                  .class("toolbar")
                  .children(
                    Button(h, { onPress: DashboardMessage.RequestedJira() }).children(
                      "Back to Jira",
                    ),
                  ),
              ),
          }),
        ],
      }),
    );
  },
});

export const DashboardNoDeps = Html.component({
  name: "DashboardShell",
  props: Schema.Struct({ route: DashboardRoute }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  head: () => [Head.titleTemplate((title) => `${title} · clankerscode`), HtmlHead.lang("en")],
  view: (h) =>
    ToastProvider(h, {
      props: { limit: 3, swipeDirections: ["right"] },
      view: (toastProvider) =>
        h.div(
          DashboardContent(h, { props: { route: h.props.route } }),
          toastProvider.viewport(h.div.class("toasts")).children(
            toastProvider.toasts.map((toast) =>
              toastProvider.root({ element: h.div.class("toast"), toast }).children(
                toastProvider.title({ element: h.strong, toast }).children(toast.title),
                Predicate.isNotUndefined(toast.description) &&
                  toastProvider.description({ element: h.p, toast }).children(toast.description),
                toastProvider
                  .close({
                    element: h.button.class("toast-close").attr("aria-label", "Dismiss"),
                    toast,
                  })
                  .children("×"),
              ),
            ),
          ),
        ),
    }),
});

export const DashboardApp = DashboardNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(WatchDashboard.layer, Act.layer).pipe(Layer.provide(DashboardClient.layerHttp)),
  ),
);
