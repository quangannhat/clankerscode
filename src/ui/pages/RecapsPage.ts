import { Effect, Predicate, Schema } from "effect";
import { Command, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button, Collapsible, ToastProvider } from "effect/ui/kit";
import { Dashboard, DashboardAction, type RecapView } from "../../domain/dashboard.ts";
import { RecapId, type RecapRun, RecapState } from "../../domain/recap.ts";
import { ScheduleLine } from "../components/Controls.ts";
import { Act, ActResult, formatTime } from "../dashboardState.ts";

const RecapsPageMessage = UiSchema.TaggedEnum({
  ClickedAction: { action: DashboardAction },
  CompletedAct: { result: ActResult },
  ToggledResult: { recapId: RecapId, open: Schema.Boolean },
  ClickedCopy: { recapId: RecapId, tsv: Schema.String },
  SucceededCopy: { recapId: RecapId },
  FailedCopy: {},
});

const CopyTsv = Command.make(
  "CopyTsv",
  { args: { recapId: RecapId, tsv: Schema.String } },
  ({ recapId, tsv }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(tsv)).pipe(
      Effect.match({
        onSuccess: () => RecapsPageMessage.SucceededCopy({ recapId }),
        onFailure: () => RecapsPageMessage.FailedCopy(),
      }),
    ),
);

const RecapsPageDef = Html.component({
  name: "RecapsPage",
  props: Schema.Struct({ dashboard: Dashboard }),
  model: Schema.Struct({
    copied: Schema.NullOr(RecapId),
    expanded: Schema.Array(RecapId),
  }),
  message: RecapsPageMessage,
});

const actionButton = RecapsPageDef.fragment((h, label: string, action: DashboardAction) =>
  Button(h, {
    props: { disabled: h.isRunning(Act, { action }) },
    onPress: RecapsPageMessage.ClickedAction({ action }),
  }).children(label),
);

const recapStatus = (h: Html.H<typeof RecapsPageMessage.Type>, run: RecapRun) =>
  RecapState.match(run.state, {
    Gathering: () =>
      h.span.class("badge", "badge-working").children("Gathering Jira, PRs and commits"),
    Formatting: () => h.span.class("badge", "badge-working").children("Writing rows"),
    Succeeded: ({ finishedAt }) =>
      h.span.class("badge", "badge-good").children(`Ready since ${formatTime(finishedAt)}`),
    Failed: () => h.span.class("badge", "badge-attention").children("Failed"),
  });

const recapCard = RecapsPageDef.fragment(
  (h, recap: RecapView, copied: boolean, expanded: boolean) => {
    const { recapId, latestRun, latestSuccess } = recap;
    const running =
      Predicate.isNotNull(latestRun) &&
      RecapState.isAnyOf(["Gathering", "Formatting"])(latestRun.state);
    const succeeded = latestSuccess?.state._tag === "Succeeded" ? latestSuccess.state : null;
    const rows = Predicate.isNotNull(succeeded)
      ? succeeded.output.tsv.split("\n").filter((line) => line.length > 0)
      : [];
    return h.section
      .key(recapId)
      .class("recap")
      .attr("aria-label", recap.name)
      .children(
        h.div
          .class("ticket-head")
          .children(
            h.h2(recap.name),
            Predicate.isNull(latestRun)
              ? h.span.class("badge", "badge-muted").children("Never ran")
              : recapStatus(h, latestRun),
          ),
        h.p.class("muted").children(recap.description),
        h.div.class("toolbar").children(
          running
            ? Button(h, { props: { disabled: true } }).children("Running…")
            : actionButton(h, "Run now", { _tag: "RunRecap", recapId }),
          ScheduleLine(h, {
            name: "Schedule",
            schedule: recap.schedule,
            disabled: h.isRunning(Act, {
              action: {
                _tag: "SetPaused",
                scheduleId: recap.schedule.id,
                paused: recap.schedule.state._tag !== "Paused",
              },
            }),
            onToggle: (action) => RecapsPageMessage.ClickedAction({ action }),
          }),
        ),
        latestRun?.state._tag === "Failed" &&
          h.p.class("detail", "danger").children(latestRun.state.error),
        Predicate.isNotNull(succeeded) &&
          Collapsible(h, {
            key: recapId,
            props: { open: expanded },
            onEmit: {
              Toggled: ({ open }) => RecapsPageMessage.ToggledResult({ recapId, open }),
              Settled: () => undefined,
            },
            view: (collapsible) =>
              collapsible.root(h.div.class("latest-output")).children(
                h.div.class("output-head").children(
                  h.span.class("muted").children(`Rows from ${formatTime(succeeded.finishedAt)}`),
                  h.span.class("actions").children(
                    collapsible
                      .trigger(h.button.class("proof-trigger"))
                      .children(collapsible.open ? "Hide rows" : `Show rows (${rows.length})`),
                    Button(h, {
                      onPress: RecapsPageMessage.ClickedCopy({
                        recapId,
                        tsv: succeeded.output.tsv,
                      }),
                    })
                      .class("primary")
                      .children(copied ? "Copied" : "Copy TSV"),
                  ),
                ),
                succeeded.output.warnings.map((warning) =>
                  h.p.key(warning).class("detail", "danger").children(`Incomplete. ${warning}`),
                ),
                collapsible
                  .panel(h.div.class("output"))
                  ?.children(
                    h.table(
                      h.tbody(
                        rows.map((row, index) =>
                          h.tr
                            .key(String(index))
                            .children(
                              row
                                .split("\t")
                                .map((cell, column) => h.td.key(String(column)).children(cell)),
                            ),
                        ),
                      ),
                    ),
                  ),
              ),
          }),
      );
  },
);

export const RecapsPage = RecapsPageDef.make({
  init: () => ({ copied: null, expanded: [] }),
  head: () => [Head.title("Recaps")],
  update: {
    ClickedAction: ($, { action }) =>
      $.run(
        Command.map(Act.make({ action }), (result) => RecapsPageMessage.CompletedAct({ result })),
      ),
    CompletedAct: ($, { result }) =>
      ActResult.match(result, {
        SucceededAct: () => $.model,
        FailedAct: ({ reason }) =>
          $.send(ToastProvider, {
            _tag: "RequestedAdd",
            toast: { id: `error:${reason}`, title: reason, type: "error", priority: "high" },
          }),
      }),
    ToggledResult: ($, { recapId, open }) =>
      $.evolve({
        expanded: open
          ? $.model.expanded.includes(recapId)
            ? $.model.expanded
            : [...$.model.expanded, recapId]
          : $.model.expanded.filter((id) => id !== recapId),
      }),
    ClickedCopy: ($, { recapId, tsv }) => $.run(CopyTsv.make({ recapId, tsv })),
    SucceededCopy: ($, { recapId }) =>
      $.evolve({ copied: recapId }).send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `copied:${recapId}`, title: "Copied TSV rows", type: "success" },
      }),
    FailedCopy: ($) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: {
          id: "copy-failed",
          title: "The browser refused to copy. Select the rows instead.",
          type: "error",
          priority: "high",
        },
      }),
  },
  view: (h, model) =>
    h.main(
      h.props.dashboard.recaps.map((recap) =>
        recapCard(h, recap, model.copied === recap.recapId, model.expanded.includes(recap.recapId)),
      ),
    ),
});
