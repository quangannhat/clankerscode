import { Option, Predicate } from "effect";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Dialog, Tabs } from "effect/ui/kit";
import { botGear } from "../../orchestrator/roles.ts";
import type { BotConfig, BotId, Role } from "../../orchestrator/schema.ts";
import { type ClankerMood, clankerAvatar } from "./ClankerAvatar.ts";

export const MODES = [
  ["default", "Default"],
  ["auto", "Auto"],
  ["plan", "Plan"],
] as const;
export const WORKER_SETUPS = [
  ["slim", "Core tools"],
  ["full", "All tools and connectors"],
] as const;

/** A button that never submits the form around it. */
export const Button = <M>(h: Html.H<M>) => h.button.attr("type", "button");

/** A bot's face, dressed by its role: the one picked at creation, else one seeded by its id. */
export const botAvatar = <M>(
  h: Html.H<M>,
  known: { readonly bots: ReadonlyArray<BotConfig>; readonly roles: ReadonlyArray<Role> },
  botId: BotId,
  look: { readonly mood?: ClankerMood; readonly size: "sm" | "md" | "lg" | "xl" },
) => {
  const bot = known.bots.find((b) => b.id === botId);
  return clankerAvatar(h, {
    ...look,
    seed: bot?.avatarSeed ?? botId,
    gear: bot && botGear(bot, new Map(known.roles.map((r) => [r.id, r]))),
  });
};

/** What went wrong, where the reader is looking; nothing when all is well. */
export const ErrorNote = <M>(h: Html.H<M>, error: string | null, style = "jira-error") =>
  Predicate.isNotNull(error) && h.p.attr("role", "alert").class(style).children(error);

/** A native select over known values. */
export const Select = <M, V extends string>(
  h: Html.H<M>,
  options: {
    readonly id?: string;
    /** Names it when no `<label>` does. */
    readonly label?: string;
    readonly class?: string;
    readonly disabled?: boolean;
    readonly value: V;
    readonly options: ReadonlyArray<readonly [V, string]>;
    readonly onPick: (value: V) => M;
  },
) =>
  h.select
    .attr("id", options.id)
    .attr("aria-label", options.label)
    .class(options.class)
    .disabled(options.disabled ?? false)
    .value(options.value)
    .on("change", ({ value }) => {
      const picked = options.options.find(([known]) => known === value);
      return picked && options.onPick(picked[0]);
    })
    .children(
      options.options.map(([value, label]) =>
        h.option.key(value).attr("value", value).children(label),
      ),
    );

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
                          .class("split gap-12 jira-dialog-head")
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
      tabs.list(h.div.class("gap-4 tab-bar")).children(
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
