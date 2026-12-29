import { Option } from "effect";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Dialog, Tabs } from "effect/ui/kit";

/** A button that never submits the form around it. */
export const Button = <M>(h: Html.H<M>) => h.button.attr("type", "button");

/** The frame every dialog shares: backdrop, title, a line above and under it, a close button. */
export const DialogFrame = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly id: string;
    readonly open: boolean;
    readonly title: string;
    readonly step?: string;
    readonly note?: string;
    readonly class?: string;
    readonly onClose: (outsidePress: boolean) => M;
    /** Mounted only while the dialog is open. */
    readonly children: C;
  },
) =>
  Dialog(h, {
    key: options.key,
    props: { open: options.open, id: options.id },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: ({ reason }) => options.onClose(reason === "outside-press"),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div
        .class("jira-dialog-host")
        .children(
          dialog
            .portal(h.div)
            ?.children(
              dialog.backdrop(h.div.class("jira-backdrop")),
              dialog
                .viewport(h.div.class("jira-viewport"))
                .children(
                  dialog
                    .popup(h.div.class("jira-dialog", options.class))
                    .children(
                      options.open &&
                        h.header
                          .class("jira-dialog-head")
                          .children(
                            h.div.children(
                              options.step &&
                                h.span.class("create-step-badge").children(options.step),
                              dialog.title(h.h2.class("jira-dialog-title")).children(options.title),
                              options.note &&
                                dialog.description(h.p.class("role-note")).children(options.note),
                            ),
                            dialog
                              .close(h.button.class("btn btn-sm").attr("aria-label", "Close"))
                              .children("×"),
                          ),
                      options.open && options.children,
                    ),
                ),
            ),
        ),
  });

/** Tabs above content the caller draws itself. */
export const TabBar = <M, V extends string>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly value: V;
    readonly tabs: ReadonlyArray<readonly [V, string]>;
    readonly onSelect: (value: V) => M;
  },
) =>
  Tabs(h, {
    key: options.key,
    props: { value: options.value, tabs: options.tabs.map(([value]) => ({ value })) },
    onEmit: {
      Selected: ({ value }) =>
        Option.getOrUndefined(
          Option.map(Option.fromUndefinedOr(options.tabs.find(([tab]) => tab === value)), ([tab]) =>
            options.onSelect(tab),
          ),
        ),
    },
    view: (tabs) =>
      tabs.list(h.div.class("tab-bar")).children(
        options.tabs.map(([value, label]) =>
          tabs
            .tab({ element: h.button.class("tab-btn"), value })
            .class(value === options.value && "tab-active")
            .children(label),
        ),
      ),
  });

/**
 * Paths are shown right-to-left so a long one is cut at the start, keeping the
 * folder name visible; a leading left-to-right mark keeps the "/" in place.
 */
export const pathText = (path: string): string => `\u200E${path}`;

export const formatTimestamp = (ms: number): string => {
  const d = new Date(ms);
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};

export const formatDurationMs = (startedAt: number, finishedAt: number): string => {
  const ms = Math.max(0, finishedAt - startedAt);
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
};
