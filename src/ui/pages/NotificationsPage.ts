import { Predicate, Schema } from "effect";
import { Command, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button, ToastProvider } from "effect/ui/kit";
import {
  Dashboard,
  DashboardAction,
  type DashboardNotification,
  NotificationId,
} from "../../domain/dashboard.ts";
import { ExternalLink } from "../components/Controls.ts";
import { Act, ActResult, formatTime } from "../dashboardState.ts";
import { DashboardNavigation } from "../routes.ts";

const NotificationsPageMessage = UiSchema.TaggedEnum({
  ClickedAction: { action: DashboardAction },
  OpenedTicket: { id: NotificationId, unread: Schema.Boolean },
  CompletedOpenTicket: { result: ActResult },
  CompletedAct: { result: ActResult },
});

const NotificationsPageDef = Html.component({
  name: "NotificationsPage",
  props: Schema.Struct({ dashboard: Dashboard }),
  model: Schema.Null,
  message: NotificationsPageMessage,
});

const NOTIFICATION_TONE: Record<DashboardNotification["kind"], string> = {
  info: "badge-working",
  success: "badge-good",
  attention: "badge-attention",
};

const notificationBody = (h: Html.H<typeof NotificationsPageMessage.Type>, body: string) =>
  h.div.class("notification-body").children(
    body.split("\n").map((line, index) => {
      const match = /^([A-Za-z0-9 ]+):\s+(https?:\/\/\S+)$/.exec(line);
      const label = match?.[1];
      const href = match?.[2];
      if (Predicate.isNotUndefined(label) && Predicate.isNotUndefined(href)) {
        return h.p
          .key(String(index))
          .class("detail")
          .children(`${label}: `, ExternalLink(h, href, href));
      }
      return line.length === 0
        ? h.div.key(String(index)).class("notification-spacer")
        : h.p.key(String(index)).class("detail").children(line);
    }),
  );

export const NotificationsPage = NotificationsPageDef.make({
  init: () => null,
  head: () => [Head.title("Notifications")],
  update: {
    ClickedAction: ($, { action }) =>
      $.run(
        Command.map(Act.make({ action }), (result) =>
          NotificationsPageMessage.CompletedAct({ result }),
        ),
      ),
    OpenedTicket: ($, { id, unread }) =>
      unread
        ? $.run(
            Command.map(Act.make({ action: { _tag: "MarkNotificationRead", id } }), (result) =>
              NotificationsPageMessage.CompletedOpenTicket({ result }),
            ),
          )
        : $.run(DashboardNavigation.Pipeline.push().pipe(Command.asNoop)),
    CompletedOpenTicket: ($, { result }) =>
      ActResult.match(result, {
        SucceededAct: () => $.run(DashboardNavigation.Pipeline.push().pipe(Command.asNoop)),
        FailedAct: ({ reason }) =>
          $.send(ToastProvider, {
            _tag: "RequestedAdd",
            toast: { id: `error:${reason}`, title: reason, type: "error", priority: "high" },
          }).run(DashboardNavigation.Pipeline.push().pipe(Command.asNoop)),
      }),
    CompletedAct: ($, { result }) =>
      ActResult.match(result, {
        SucceededAct: () => $.model,
        FailedAct: ({ reason }) =>
          $.send(ToastProvider, {
            _tag: "RequestedAdd",
            toast: { id: `error:${reason}`, title: reason, type: "error", priority: "high" },
          }),
      }),
  },
  view: (h) => {
    const { dashboard } = h.props;
    const unreadCount = dashboard.notifications.filter((item) => !item.read).length;
    return h.main(
      h.div.class("toolbar").children(
        h.span
          .class("muted")
          .children(unreadCount === 0 ? "All caught up" : `${unreadCount} unread`),
        h.span.class("actions").children(
          Button(h, {
            props: {
              disabled:
                unreadCount === 0 ||
                h.isRunning(Act, { action: { _tag: "MarkAllNotificationsRead" } }),
            },
            onPress: NotificationsPageMessage.ClickedAction({
              action: { _tag: "MarkAllNotificationsRead" },
            }),
          }).children("Mark all read"),
          Button(h, {
            props: {
              disabled:
                dashboard.notifications.length === 0 ||
                h.isRunning(Act, { action: { _tag: "ClearNotifications" } }),
            },
            onPress: NotificationsPageMessage.ClickedAction({
              action: { _tag: "ClearNotifications" },
            }),
          }).children("Clear all"),
        ),
      ),
      dashboard.notifications.length === 0
        ? h.p.class("empty").children("No notifications yet.")
        : h.ul.class("tickets").children(
            dashboard.notifications.map((item) =>
              h.li
                .key(item.id)
                .class("ticket", !item.read && "notification-unread")
                .children(
                  h.div
                    .class("ticket-head")
                    .children(
                      h.strong(item.title),
                      h.span
                        .class("badge", item.read ? "badge-muted" : NOTIFICATION_TONE[item.kind])
                        .children(item.read ? "Read" : "New"),
                    ),
                  notificationBody(h, item.body),
                  h.div.class("ticket-foot").children(
                    h.span.class("muted").children(formatTime(item.at)),
                    h.span.class("actions").children(
                      Predicate.isNotNull(item.issueKey) &&
                        Button(h, {
                          onPress: NotificationsPageMessage.OpenedTicket({
                            id: item.id,
                            unread: !item.read,
                          }),
                        })
                          .class("primary")
                          .children("View in Pipeline"),
                      !item.read &&
                        Button(h, {
                          props: {
                            disabled: h.isRunning(Act, {
                              action: { _tag: "MarkNotificationRead", id: item.id },
                            }),
                          },
                          onPress: NotificationsPageMessage.ClickedAction({
                            action: { _tag: "MarkNotificationRead", id: item.id },
                          }),
                        }).children("Mark read"),
                    ),
                  ),
                ),
            ),
          ),
    );
  },
});
