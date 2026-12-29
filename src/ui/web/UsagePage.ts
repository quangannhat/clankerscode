import { Predicate } from "effect";
import type { Html } from "effect/ui/html";
import {
  formatResetTime,
  type HarnessUsageStatus,
  SUBSCRIPTION_LABELS,
  usageWarningsOf,
} from "../../harness/controlsSchema.ts";
import type { UsageHarnessId, UsageWindow } from "../../harness/schema.ts";
import {
  ControlPlaneMessage,
  type ControlPlaneModel,
  LoadHarnessUsage,
} from "../ControlPlaneLogic.ts";
import { AppRoute } from "../routes.ts";
import { Button, formatTimestamp } from "./parts.ts";

type H = Html.H<ControlPlaneMessage>;

const HARNESSES = ["claude", "gemini"] as const;

const refreshButton = (h: H) => {
  const refreshing = h.isRunning(LoadHarnessUsage);
  return Button(h)
    .class("btn btn-sm")
    .disabled(refreshing)
    .on("click", ControlPlaneMessage.RequestedRefreshUsage())
    .children(refreshing ? "Refreshing…" : "Refresh");
};

const usageWindow = (h: H, title: string, win: UsageWindow) => {
  const pct = Math.min(100, Math.max(0, Math.round(win.usedPercent)));
  const high = pct >= 80;
  return h.div
    .key(win.id)
    .class("stack gap-5")
    .children(
      h.div
        .class("split gap-8")
        .children(
          h.span.class("usage-window-label").children(win.label),
          h.span
            .class(
              win.limitHit ? "badge badge-danger" : high ? "badge badge-warn" : "usage-window-pct",
            )
            .children(win.limitHit ? `${pct}% · Limit reached` : `${pct}% used`),
        ),
      h.div
        .class("usage-meter", win.limitHit ? "usage-meter-danger" : high && "usage-meter-warn")
        .attr("role", "progressbar")
        .attr("aria-label", `${title} ${win.label}`)
        .attr("aria-valuemin", "0")
        .attr("aria-valuemax", "100")
        .attr("aria-valuenow", String(pct))
        .children(h.span.class("usage-meter-fill").attr("style", `width: ${pct}%`)),
      (Predicate.isNotUndefined(win.resetsAt) || win.usedPercent === 0) &&
        h.span
          .class("flush muted usage-reset")
          .children(
            Predicate.isNotUndefined(win.resetsAt)
              ? `Resets ${formatResetTime(win.resetsAt)}`
              : "Window has not started",
          ),
    );
};

const usageCard = (h: H, harness: UsageHarnessId, status: HarnessUsageStatus | undefined) => {
  const title = SUBSCRIPTION_LABELS[harness];
  return h.article
    .key(harness)
    .class("stack gap-14 card usage-card")
    .attr("aria-label", title)
    .children(
      h.header
        .class("split gap-8")
        .children(
          h.div
            .class("row wrap gap-8")
            .children(
              h.h3.class("usage-card-title").children(title),
              status?._tag === "Available" &&
                status.plan &&
                h.span.class("chip").children(status.plan),
            ),
          status &&
            status.checkedAt > 0 &&
            h.span
              .class("flush muted usage-checked")
              .children(`Read ${formatTimestamp(status.checkedAt)}`),
        ),
      !status && h.p.attr("role", "status").class("flush muted").children("Loading usage…"),
      status?._tag === "Unavailable" &&
        h.div
          .class("stack gap-6 usage-unavailable")
          .children(
            h.span.class("badge badge-muted").children("Unavailable"),
            h.p.class("flush muted").children(status.reason),
          ),
      status?._tag === "Available" &&
        h.div
          .class("stack gap-12")
          .children(status.windows.map((win) => usageWindow(h, title, win))),
    );
};

const summaryOf = (status: HarnessUsageStatus | undefined): readonly [cls: string, string] => {
  if (!status) return ["badge badge-muted", "Loading…"];
  if (status._tag === "Unavailable") return ["badge badge-muted", "Unavailable"];
  if (status.windows.some((w) => w.limitHit)) return ["badge badge-danger", "Limit hit"];
  return status.windows.some((w) => w.usedPercent >= 80)
    ? ["badge badge-warn", "High"]
    : ["badge badge-ok", "OK"];
};

/** How much of each subscription is used up. */
export const usagePage = (h: H, model: ControlPlaneModel) =>
  h.div.class("contents").children(
    h.aside
      .attr("aria-label", "Usage & limits")
      .class("sidebar")
      .children(
        h.div.class("stack project-pane").children(
          h.header
            .class("stack gap-2 project-head")
            .children(
              h.div
                .class("split gap-8")
                .children(h.h2.class("project-title").children("Usage & limits"), refreshButton(h)),
            ),
          h.div.class("stack gap-10 sidebar-list").children(
            HARNESSES.map((harness) => {
              const [cls, text] = summaryOf(model.harnessUsage?.[harness]);
              return h.div
                .key(harness)
                .class("split gap-8 card usage-sidebar-row")
                .children(
                  h.span.class("clip bot-name").children(SUBSCRIPTION_LABELS[harness]),
                  h.span.class(cls).children(text),
                );
            }),
          ),
        ),
      ),
    h.section
      .attr("aria-label", "Usage & limits")
      .class("stack task-view")
      .children(
        h.header
          .class("chat-header")
          .children(
            h.div
              .class("split wrap gap-10")
              .children(h.strong.class("chat-title").children("Usage & limits"), refreshButton(h)),
          ),
        h.div.class("gap-16 usage-grid").children(
          HARNESSES.map((harness) => usageCard(h, harness, model.harnessUsage?.[harness])),
          h.p
            .class("flush muted")
            .children(
              "OpenCode doesn't report usage. Check the provider you signed in to OpenCode with.",
            ),
        ),
      ),
  );

/** Warns on every other page that a limit is near or hit. */
export const usageWarningBar = (h: H, model: ControlPlaneModel) => {
  const [top, ...more] = usageWarningsOf(model.harnessUsage);
  if (Predicate.isUndefined(top)) return false;
  const { label, usedPercent, resetsAt, limitHit } = top.window;
  const who = top.harness === "claude" ? "Claude" : "Antigravity";
  const level = limitHit ? "limit reached" : `at ${Math.round(usedPercent)}%`;
  const resets = Predicate.isNotUndefined(resetsAt) ? ` · resets ${formatResetTime(resetsAt)}` : "";
  const others = more.length > 0 ? ` (+${more.length} more)` : "";
  return h.div
    .attr("role", "status")
    .attr("aria-label", "Usage limit warning")
    .class("split gap-12 usage-warn-bar", limitHit && "usage-warn-bar-danger")
    .children(
      h.span.class("usage-warn-text").children(`${who} ${label} ${level}${resets}${others}`),
      Button(h)
        .class("btn btn-sm")
        .on("click", ControlPlaneMessage.Went({ route: AppRoute.Usage() }))
        .children("Usage & limits"),
    );
};
