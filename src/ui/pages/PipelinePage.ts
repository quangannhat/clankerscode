import { Option, Predicate, Schema } from "effect";
import { Command, Head, UiSchema, Validation } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button, Field, Form, Input, ToastProvider } from "effect/ui/kit";
import { Dashboard, DashboardAction } from "../../domain/dashboard.ts";
import {
  isOpen,
  IssueKey,
  type ScanReport,
  stageLinks,
  type TicketRun,
} from "../../domain/ticket.ts";
import { ConfirmDialog, ExternalLink, ProofPanel, ScheduleLine } from "../components/Controls.ts";
import { Act, ActResult, formatTime } from "../dashboardState.ts";
import { ticketStatus } from "../ticketStatus.ts";

const StartTicketValidation = Validation.make(
  {
    issueKey: {
      required: "Enter a ticket key like PROJ-123",
      rules: [
        [
          (value) =>
            Option.isSome(Schema.decodeUnknownOption(IssueKey)(value.trim().toUpperCase())),
          "Enter a ticket key like PROJ-123",
        ],
      ],
    },
  },
  { mode: "onSubmit" },
);

const PipelinePageMessage = UiSchema.TaggedEnum({
  UpdatedIssueKey: { value: Schema.String },
  SubmittedIssueKey: {},
  ClickedAction: { action: DashboardAction },
  ClickedCancel: { issueKey: IssueKey },
  DismissedCancel: {},
  CompletedAct: { result: ActResult },
});

const PipelinePageDef = Html.component({
  name: "PipelinePage",
  props: Schema.Struct({ dashboard: Dashboard }),
  model: Schema.Struct({
    form: StartTicketValidation.State,
    cancelling: Schema.NullOr(IssueKey),
  }),
  message: PipelinePageMessage,
});

const actionButton = PipelinePageDef.fragment((h, label: string, action: DashboardAction) =>
  Button(h, {
    props: { disabled: h.isRunning(Act, { action }) },
    onPress: PipelinePageMessage.ClickedAction({ action }),
  }).children(label),
);

const scanLine = (h: Html.H<typeof PipelinePageMessage.Type>, report: ScanReport) =>
  report._tag === "ScanFailed"
    ? h.p
        .class("detail", "danger")
        .children(`The scan at ${formatTime(report.at)} failed: ${report.error}`)
    : h.div.class("muted").children(
        h.p(
          `Last scan ${formatTime(report.at)}: ${report.found} found, ${report.started.length} started`,
        ),
        report.skipped.map(({ issueKey, reason }) =>
          h.p.key(issueKey).children(`${issueKey} skipped. ${reason}`),
        ),
      );

const ticketRow = PipelinePageDef.fragment((h, run: TicketRun) => {
  const { issueKey } = run;
  const status = ticketStatus(run);
  const { thread, pr, proof } = stageLinks(run.stage);
  return h.li
    .key(issueKey)
    .class("ticket")
    .children(
      h.div
        .class("ticket-head")
        .children(
          h.strong(issueKey),
          h.span.class("ticket-summary").children(run.summary),
          h.span.class("badge", `badge-${status.tone}`).children(status.label),
        ),
      status.detail !== "" && h.p.class("detail").children(status.detail),
      h.div.class("ticket-foot").children(
        ExternalLink(h, run.issueUrl, "Jira"),
        Option.match(thread, {
          onNone: () => null,
          onSome: ({ url }) => (Predicate.isNull(url) ? null : ExternalLink(h, url, "T3 thread")),
        }),
        Option.match(pr, {
          onNone: () => null,
          onSome: ({ prId, url }) => ExternalLink(h, url, `PR #${prId}`),
        }),
        h.span.class("muted").children(`since ${formatTime(run.updatedAt)}`),
        h.span.class("actions").children(
          status.buttons.map((button) => actionButton(h, button.label, button.action)),
          isOpen(run.stage) &&
            Button(h, {
              onPress: PipelinePageMessage.ClickedCancel({ issueKey }),
            }).children("Cancel"),
        ),
      ),
      Option.match(proof, {
        onNone: () => null,
        onSome: (value) => ProofPanel(h, { key: issueKey, props: { issueKey, proof: value } }),
      }),
    );
});

export const PipelinePage = PipelinePageDef.make({
  init: () => ({
    form: StartTicketValidation.init({ issueKey: "" }),
    cancelling: null,
  }),
  head: () => [Head.title("Pipeline")],
  update: {
    UpdatedIssueKey: ($, { value }) =>
      $.evolve({ form: StartTicketValidation.change("issueKey", value) }),
    SubmittedIssueKey: ($) => {
      const form = StartTicketValidation.submit($.model.form);
      return Option.match(StartTicketValidation.validate(form).value, {
        onNone: () => $.evolve({ form }),
        onSome: ({ issueKey }) =>
          Option.match(Schema.decodeUnknownOption(IssueKey)(issueKey.trim().toUpperCase()), {
            onNone: () => $.evolve({ form }),
            onSome: (key) =>
              $.evolve({ form }).run(
                Command.map(
                  Act.make({ action: { _tag: "StartTicket", issueKey: key } }),
                  (result) => PipelinePageMessage.CompletedAct({ result }),
                ),
              ),
          }),
      });
    },
    ClickedAction: ($, { action }) =>
      $.run(
        Command.map(Act.make({ action }), (result) => PipelinePageMessage.CompletedAct({ result })),
      ),
    ClickedCancel: ($, { issueKey }) => $.evolve({ cancelling: issueKey }),
    DismissedCancel: ($) => $.evolve({ cancelling: null }),
    CompletedAct: ($, { result }) =>
      ActResult.match(result, {
        SucceededAct: ({ action }) => {
          if (action._tag === "StartTicket") {
            return $.evolve({ form: StartTicketValidation.init({ issueKey: "" }) });
          }
          return action._tag === "CancelTicket" ? $.evolve({ cancelling: null }) : $.model;
        },
        FailedAct: ({ reason }) =>
          $.send(ToastProvider, {
            _tag: "RequestedAdd",
            toast: { id: `error:${reason}`, title: reason, type: "error", priority: "high" },
          }),
      }),
  },
  view: (h, model) => {
    const { dashboard } = h.props;
    const { fields } = StartTicketValidation.validate(model.form);
    const issueField = fields.issueKey;
    const invalid = issueField._tag === "Invalid";
    const needsYou = dashboard.tickets.filter((run) => ticketStatus(run).tone === "attention");
    const working = dashboard.tickets.filter((run) => ticketStatus(run).tone === "working");
    const finished = dashboard.tickets.filter((run) => !isOpen(run.stage));
    const section = (title: string, runs: ReadonlyArray<TicketRun>) =>
      runs.length > 0 &&
      h.section
        .attr("aria-label", title)
        .children(
          h.h2(`${title} (${runs.length})`),
          h.ul.class("tickets").children(runs.map((run) => ticketRow(h, run))),
        );

    return h.main(
      h.div.class("toolbar").children(
        Form(h, {
          onEmit: { Submitted: () => PipelinePageMessage.SubmittedIssueKey() },
          view: (form) =>
            form.root(h.form.class("start-form")).children(
              Field(h, {
                key: "issueKey",
                props: { invalid },
                view: (field) =>
                  field.root(h.div.class("inline-field")).children(
                    Input(h, {
                      element: field.control(h.input),
                      props: { value: issueField.value },
                      onUpdate: ({ value }) => PipelinePageMessage.UpdatedIssueKey({ value }),
                    }).attrs({ "aria-label": "Jira ticket", placeholder: "PROJ-123" }),
                    invalid &&
                      field.error(h.p.class("field-error"))?.children(issueField.errors[0]),
                  ),
              }),
              Button(h, {
                props: { type: "submit", disabled: issueField.value.trim() === "" },
              }).children("Start ticket"),
            ),
        }),
        actionButton(h, "Scan Jira now", { _tag: "ScanTickets" }),
        ScheduleLine(h, {
          name: "Jira scan",
          schedule: dashboard.ticketScan,
          disabled: h.isRunning(Act, {
            action: {
              _tag: "SetPaused",
              scheduleId: dashboard.ticketScan.id,
              paused: dashboard.ticketScan.state._tag !== "Paused",
            },
          }),
          onToggle: (action) => PipelinePageMessage.ClickedAction({ action }),
        }),
      ),
      Predicate.isNotNull(dashboard.lastScan) && scanLine(h, dashboard.lastScan),
      dashboard.tickets.length === 0 &&
        h.p.class("empty").children("No tickets yet. Scan Jira or start one by its key."),
      section("Needs you", needsYou),
      section("In progress", working),
      section("Finished", finished),
      ConfirmDialog(h, {
        open: Predicate.isNotNull(model.cancelling),
        title: model.cancelling ? `Cancel ${model.cancelling}?` : "Cancel run?",
        description: "Stop tracking this ticket? The T3 thread, branch and PR stay as they are.",
        confirmLabel: "Yes, cancel",
        confirmDisabled:
          Predicate.isNotNull(model.cancelling) &&
          h.isRunning(Act, { action: { _tag: "CancelTicket", issueKey: model.cancelling } }),
        onCancel: () => PipelinePageMessage.DismissedCancel(),
        onConfirm: () =>
          Predicate.isNotNull(model.cancelling)
            ? PipelinePageMessage.ClickedAction({
                action: { _tag: "CancelTicket", issueKey: model.cancelling },
              })
            : PipelinePageMessage.DismissedCancel(),
      }),
    );
  },
});
