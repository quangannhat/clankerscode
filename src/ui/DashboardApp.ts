import { DateTime, Effect, Layer, Option, Predicate, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Head, Query, Router, UiSchema } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import {
  AlertDialog,
  Button,
  Checkbox,
  CheckboxGroup,
  Form,
  Input,
  NavigationLinks,
  ToastProvider,
  ToggleGroup,
} from "effect/ui/kit";
import {
  Dashboard,
  DashboardAction,
  type DashboardNotification,
  NotificationId,
  type RecapView,
  type Schedule,
} from "../domain/dashboard.ts";
import { RecapId, type RecapRun, RecapState } from "../domain/recap.ts";
import {
  isDoneStatus,
  isOpen,
  IssueKey,
  type JiraIssue,
  JiraProjectKey,
  projectOf,
  type Proof,
  type ScanReport,
  stageLinks,
  type TicketRun,
} from "../domain/ticket.ts";
import { DashboardClient } from "./DashboardClient.ts";
import { DashboardNavigation, DashboardRoute } from "./routes.ts";
import { ticketStatus } from "./ticketStatus.ts";

const AssigneeFilter = Schema.Literals(["anyone", "mine", "unassigned"]);
const StatusFilter = Schema.Union([
  Schema.TaggedStruct("NotDone", {}),
  Schema.TaggedStruct("Any", {}),
  Schema.TaggedStruct("Named", { status: Schema.String }),
]);

export const DashboardMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: DashboardRoute },
  RequestedPipeline: {},
  RequestedJira: {},
  SelectedPickerProject: { value: Schema.String },
  UpdatedCheckedProjects: { projects: Schema.Array(Schema.String) },
  UpdatedJiraSearch: { value: Schema.String },
  SelectedJiraAssignee: { assignee: AssigneeFilter },
  SelectedJiraStatus: { status: StatusFilter },
  UpdatedIssueKey: { value: Schema.String },
  SubmittedIssueKey: {},
  ClickedAction: { action: DashboardAction },
  OpenedNotificationTicket: { id: NotificationId, unread: Schema.Boolean },
  ClickedCancel: { issueKey: IssueKey },
  DismissedCancel: {},
  SucceededAct: { action: DashboardAction },
  FailedAct: { reason: Schema.String },
  ClickedCopy: { recapId: RecapId, tsv: Schema.String },
  SucceededCopy: { recapId: RecapId },
  FailedCopy: {},
});

export class WatchDashboard extends Query.StreamService<WatchDashboard>()("WatchDashboard", {
  success: Dashboard,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      DashboardClient,
      ({ watch }) =>
        () =>
          watch,
    ),
  );
}

export class Act extends Command.Service<Act>()("Act", {
  args: { action: DashboardAction },
  success: DashboardMessage,
  group: ["action"],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      DashboardClient,
      ({ act }) =>
        ({ action }) =>
          act(action).pipe(
            Effect.match({
              onSuccess: () => DashboardMessage.SucceededAct({ action }),
              onFailure: ({ message }) => DashboardMessage.FailedAct({ reason: message }),
            }),
          ),
    ),
  );
}

export const CopyTsv = Command.make(
  "CopyTsv",
  { args: { recapId: RecapId, tsv: Schema.String } },
  ({ recapId, tsv }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(tsv)).pipe(
      Effect.match({
        onSuccess: () => DashboardMessage.SucceededCopy({ recapId }),
        onFailure: () => DashboardMessage.FailedCopy(),
      }),
    ),
);

const DashboardDef = Html.component({
  name: "Dashboard",
  props: Schema.Struct({ route: DashboardRoute }),
  model: Schema.Struct({
    route: DashboardRoute,
    pickerProject: Schema.String,
    checkedProjects: Schema.Array(JiraProjectKey),
    jiraSearch: Schema.String,
    jiraAssignee: AssigneeFilter,
    jiraStatus: StatusFilter,
    issueKey: Schema.String,
    /** The ticket whose Cancel dialog is open. */
    cancelling: Schema.NullOr(IssueKey),
    copied: Schema.NullOr(RecapId),
  }),
  message: DashboardMessage,
  queries: { dashboard: { query: WatchDashboard, args: () => ({}) } },
});
type H = Html.H<typeof DashboardMessage.Type>;

const time = (at: DateTime.Utc): string =>
  DateTime.formatLocal(at, {
    locale: "en-GB",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

const link = (h: H, href: string, label: string) =>
  h.a.attrs({ href, target: "_blank", rel: "noreferrer" }).children(label);

const actionButton = DashboardDef.fragment((h, label: string, action: DashboardAction) =>
  Button(h, {
    props: { disabled: h.isRunning(Act, { action }) },
    onPress: DashboardMessage.ClickedAction({ action }),
  }).children(label),
);

const scheduleLine = DashboardDef.fragment((h, name: string, schedule: Schedule) => {
  const paused = schedule.state._tag === "Paused";
  return h.div.class("schedule").children(
    h.span
      .class("muted")
      .children(
        schedule.state._tag === "Paused"
          ? `${name} is paused`
          : `${name}: next ${time(schedule.state.nextRunAt)}`,
      ),
    actionButton(h, paused ? "Resume" : "Pause", {
      _tag: "SetPaused",
      scheduleId: schedule.id,
      paused: !paused,
    }),
  );
});

const proofView = (h: H, issueKey: IssueKey, proof: Proof) =>
  h.details.class("proof").children(
    h.summary("Proof"),
    h.p(proof.summary),
    h.h4("Checks the agent ran"),
    proof.checks.length === 0
      ? h.p.class("muted").children("None reported")
      : h.ul
          .class("checks")
          .children(
            proof.checks.map((check, index) =>
              h.li
                .key(String(index))
                .children(
                  h.span.class("outcome", `outcome-${check.outcome}`).children(check.outcome),
                  h.code(check.name),
                  h.span.class("muted").children(check.details),
                ),
            ),
          ),
    proof.artifacts.length > 0 && h.h4("Artifacts"),
    h.div.class("artifacts").children(
      proof.artifacts.map((artifact, index) => {
        const src = `/proof/${issueKey}/${index}`;
        return h.figure
          .key(String(index))
          .children(
            artifact.kind === "screenshot" &&
              h.a
                .attrs({ href: src, target: "_blank" })
                .children(h.img.attrs({ src, alt: artifact.description, loading: "lazy" })),
            h.figcaption(link(h, src, artifact.description || artifact.path)),
          );
      }),
    ),
    h.h4(`${proof.changedFiles.length} changed files`),
    h.ul
      .class("files")
      .children(proof.changedFiles.map((file) => h.li.key(file).children(h.code(file)))),
  );

const ticketRow = DashboardDef.fragment((h, run: TicketRun) => {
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
        link(h, run.issueUrl, "Jira"),
        Option.match(thread, {
          onNone: () => null,
          onSome: ({ url }) => (Predicate.isNull(url) ? null : link(h, url, "T3 thread")),
        }),
        Option.match(pr, {
          onNone: () => null,
          onSome: ({ prId, url }) => link(h, url, `PR #${prId}`),
        }),
        h.span.class("muted").children(`since ${time(run.updatedAt)}`),
        h.span.class("actions").children(
          status.buttons.map((button) => actionButton(h, button.label, button.action)),
          isOpen(run.stage) &&
            Button(h, {
              onPress: DashboardMessage.ClickedCancel({ issueKey }),
            }).children("Cancel"),
        ),
      ),
      Option.match(proof, {
        onNone: () => null,
        onSome: (value) => proofView(h, issueKey, value),
      }),
    );
});

const matchesJiraFilter = (
  issue: JiraIssue,
  userEmail: string,
  checkedProjects: ReadonlySet<JiraProjectKey>,
  assignee: typeof AssigneeFilter.Type,
  status: typeof StatusFilter.Type,
  search: string,
): boolean => {
  if (!checkedProjects.has(projectOf(issue.key))) return false;
  if (assignee === "unassigned" && Predicate.isNotNull(issue.assignee)) return false;
  if (assignee === "mine") {
    const emailMatches =
      Predicate.isNotNull(issue.assigneeEmail) &&
      issue.assigneeEmail.toLowerCase() === userEmail.toLowerCase();
    if (!emailMatches) return false;
  }
  if (status._tag === "NotDone" && isDoneStatus(issue.status, issue.statusCategory)) return false;
  if (status._tag === "Named" && issue.status !== status.status) return false;
  const query = search.trim().toLowerCase();
  if (query.length > 0) {
    const hay =
      `${issue.key} ${issue.summary} ${issue.status} ${issue.issueType} ${issue.assignee ?? ""}`.toLowerCase();
    if (!hay.includes(query)) return false;
  }
  return true;
};

const statusKey = (status: typeof StatusFilter.Type, available: ReadonlyArray<string>): string => {
  if (status._tag === "NotDone") return "not-done";
  if (status._tag === "Any") return "any";
  return available.includes(status.status) ? `status:${status.status}` : "not-done";
};

const parseStatusKey = (value: string | undefined): typeof StatusFilter.Type => {
  if (value === "any") return { _tag: "Any" };
  if (Predicate.isNotUndefined(value) && value.startsWith("status:")) {
    return { _tag: "Named", status: value.slice("status:".length) };
  }
  return { _tag: "NotDone" };
};

const jiraView = DashboardDef.fragment(
  (
    h,
    dashboard: Dashboard,
    pickerProject: string,
    checkedProjects: ReadonlyArray<JiraProjectKey>,
    search: string,
    assignee: typeof AssigneeFilter.Type,
    status: typeof StatusFilter.Type,
  ) => {
    const pickedKeys = new Set(dashboard.pickedJiraProjects.map((project) => project.key));
    const availableToPick = dashboard.jiraAvailableProjects.filter(
      (project) => !pickedKeys.has(project.key),
    );
    const selectedProject =
      availableToPick.find((project) => project.key === pickerProject) ??
      availableToPick[0] ??
      null;
    const syncedProjects = dashboard.pickedJiraProjects.filter(
      (project) => project.sync._tag === "Synced",
    );
    const syncedKeySet = new Set(syncedProjects.map((project) => project.key));
    const activeCheckedList = checkedProjects.filter((key) => syncedKeySet.has(key));
    const activeChecked = new Set(activeCheckedList);
    const runsByKey = new Map(dashboard.tickets.map((run) => [run.issueKey, run]));
    const configuredProjects = new Set(dashboard.jiraProjects);
    const issuesInChecked = dashboard.jiraIssues.filter((issue) =>
      activeChecked.has(projectOf(issue.key)),
    );
    const statuses = Array.from(new Set(issuesInChecked.map((issue) => issue.status)));
    const filtered = issuesInChecked.filter((issue) =>
      matchesJiraFilter(issue, dashboard.jiraUserEmail, activeChecked, assignee, status, search),
    );
    const refreshingProjects = h.isRunning(Act, { action: { _tag: "RefreshJiraProjects" } });
    const statusItems = [
      { value: "not-done", label: "Not done" },
      { value: "any", label: "All statuses" },
      ...statuses.map((name) => ({ value: `status:${name}`, label: name })),
    ];

    return h.main(
      h.section.attr("aria-label", "Jira projects").children(
        h.div.class("toolbar").children(
          Button(h, {
            props: { disabled: refreshingProjects },
            onPress: DashboardMessage.ClickedAction({ action: { _tag: "RefreshJiraProjects" } }),
          }).children(
            refreshingProjects
              ? "Loading projects…"
              : dashboard.jiraAvailableProjects.length === 0
                ? "Load Jira projects"
                : "Refresh projects",
          ),
          availableToPick.length > 0 && [
            h.select
              .attr("aria-label", "Jira project")
              .value(selectedProject?.key ?? "")
              .on("change", ({ value }) => DashboardMessage.SelectedPickerProject({ value }))
              .children(
                availableToPick.map((project) =>
                  h.option
                    .key(project.key)
                    .attr("value", project.key)
                    .children(`${project.key} — ${project.name}`),
                ),
              ),
            Predicate.isNotNull(selectedProject) &&
              actionButton(h, "Pick project", {
                _tag: "PickJiraProject",
                project: selectedProject.key,
                name: selectedProject.name,
              }),
          ],
          scheduleLine(h, "Jira sync", dashboard.ticketScan),
        ),
        Predicate.isNotNull(dashboard.jiraCatalogError) &&
          h.p
            .class("detail", "danger")
            .children(`Could not load Jira projects: ${dashboard.jiraCatalogError}`),
        dashboard.pickedJiraProjects.length === 0
          ? h.p
              .class("empty")
              .children(
                dashboard.jiraAvailableProjects.length === 0
                  ? "No projects picked yet. Load Jira projects above to pick one."
                  : "No projects picked yet. Choose a project above and click Pick project.",
              )
          : h.ul.class("tickets").children(
              dashboard.pickedJiraProjects.map((project) => {
                const syncAction: DashboardAction = {
                  _tag: "SyncJiraProject",
                  project: project.key,
                };
                const syncing = h.isRunning(Act, { action: syncAction });
                return h.li
                  .key(project.key)
                  .class("ticket")
                  .children(
                    h.div
                      .class("ticket-head")
                      .children(
                        h.strong(project.key),
                        h.span.class("ticket-summary").children(project.name),
                        project.sync._tag === "NotSynced" &&
                          h.span.class("badge", "badge-muted").children("Not synced"),
                        project.sync._tag === "Synced" &&
                          h.span
                            .class("badge", "badge-good")
                            .children(`${project.sync.issueCount} synced`),
                        project.sync._tag === "SyncFailed" &&
                          h.span.class("badge", "badge-attention").children("Sync failed"),
                      ),
                    project.sync._tag === "SyncFailed" &&
                      h.p.class("detail", "danger").children(project.sync.error),
                    project.sync._tag === "Synced" &&
                      Predicate.isNotNull(project.sync.error) &&
                      h.p
                        .class("detail", "danger")
                        .children(`Latest refresh failed (showing cache): ${project.sync.error}`),
                    h.div.class("ticket-foot").children(
                      project.sync._tag === "Synced"
                        ? h.span.class("muted").children(`synced ${time(project.sync.at)}`)
                        : h.span
                            .class("muted")
                            .children("Choose whether to sync this project's tickets."),
                      h.span.class("actions").children(
                        Button(h, {
                          props: { disabled: syncing },
                          onPress: DashboardMessage.ClickedAction({ action: syncAction }),
                        })
                          .class("primary")
                          .children(
                            syncing
                              ? "Syncing…"
                              : project.sync._tag === "Synced"
                                ? "Re-sync"
                                : "Sync",
                          ),
                        actionButton(h, "Remove", {
                          _tag: "RemoveJiraProject",
                          project: project.key,
                        }),
                      ),
                    ),
                  );
              }),
            ),
      ),
      syncedProjects.length > 0 &&
        h.section.attr("aria-label", "Synced projects").children(
          h.h2("Show tickets from synced projects"),
          CheckboxGroup(h, {
            props: {
              value: activeCheckedList,
              allValues: syncedProjects.map((project) => project.key),
            },
            onEmit: {
              Updated: ({ value }) => DashboardMessage.UpdatedCheckedProjects({ projects: value }),
            },
            view: (group) =>
              group.root(h.div.class("filters").attr("aria-label", "Synced projects")).children(
                syncedProjects.length > 1 &&
                  h.label.class("checkbox-pill").children(
                    Checkbox(h, {
                      key: "all",
                      props: { parent: true },
                      view: (cb) =>
                        cb
                          .root(h.button.class("checkbox-box"))
                          .children(
                            cb
                              .indicator(h.span.class("checkbox-indicator"))
                              .children(cb.indeterminate ? "–" : cb.checked ? "✓" : ""),
                          ),
                    }),
                    h.span("All"),
                  ),
                syncedProjects.map((project) =>
                  h.label
                    .key(project.key)
                    .class("checkbox-pill")
                    .children(
                      Checkbox(h, {
                        key: project.key,
                        props: { value: project.key },
                        view: (cb) =>
                          cb
                            .root(h.button.class("checkbox-box"))
                            .children(
                              cb
                                .indicator(h.span.class("checkbox-indicator"))
                                .children(cb.checked ? "✓" : ""),
                            ),
                      }),
                      h.span(
                        `${project.key} (${project.sync._tag === "Synced" ? project.sync.issueCount : 0})`,
                      ),
                    ),
                ),
              ),
          }),
        ),
      syncedProjects.length > 0 && activeChecked.size === 0
        ? h.p.class("empty").children("Check a synced project above to list its tickets.")
        : activeChecked.size > 0 && [
            h.div.class("toolbar").children(
              Input(h, {
                props: { value: search },
                onUpdate: ({ value }) => DashboardMessage.UpdatedJiraSearch({ value }),
              })
                .class("search-input")
                .attrs({
                  "aria-label": "Filter Jira issues",
                  placeholder: "Search key or summary…",
                }),
            ),
            h.div.class("filters").children(
              ToggleGroup(h, {
                key: "assignee",
                props: {
                  value: [assignee],
                  items: [{ value: "anyone" }, { value: "mine" }, { value: "unassigned" }],
                },
                onEmit: ({ value }) =>
                  DashboardMessage.SelectedJiraAssignee({
                    assignee:
                      value[0] === "mine" || value[0] === "unassigned" ? value[0] : "anyone",
                  }),
                view: (group) =>
                  group
                    .root(h.div.class("filter-group").attr("aria-label", "Assignee"))
                    .children(
                      group
                        .item({ element: h.button.class("pill"), value: "anyone" })
                        .children("Anyone"),
                      group
                        .item({ element: h.button.class("pill"), value: "mine" })
                        .children("Mine"),
                      group
                        .item({ element: h.button.class("pill"), value: "unassigned" })
                        .children("Unassigned"),
                    ),
              }),
              ToggleGroup(h, {
                key: "status",
                props: {
                  value: [statusKey(status, statuses)],
                  items: statusItems.map(({ value }) => ({ value })),
                },
                onEmit: ({ value }) =>
                  DashboardMessage.SelectedJiraStatus({ status: parseStatusKey(value[0]) }),
                view: (group) =>
                  group
                    .root(h.div.class("filter-group").attr("aria-label", "Status"))
                    .children(
                      statusItems.map(({ value, label }) =>
                        group
                          .item({ element: h.button.key(value).class("pill"), value })
                          .children(label),
                      ),
                    ),
              }),
            ),
            filtered.length === 0
              ? h.p.class("empty").children("No cached Jira issues match these filters.")
              : h.section.attr("aria-label", "Jira issues").children(
                  h.h2(`Jira issues (${filtered.length} of ${issuesInChecked.length})`),
                  h.ul.class("tickets").children(
                    filtered.map((issue) => {
                      const run = runsByKey.get(issue.key);
                      const canPickUp = configuredProjects.has(projectOf(issue.key));
                      const runStatus = Predicate.isNotUndefined(run) ? ticketStatus(run) : null;
                      return h.li
                        .key(issue.key)
                        .class("ticket")
                        .children(
                          h.div
                            .class("ticket-head")
                            .children(
                              link(h, issue.url, issue.key),
                              h.span.class("ticket-summary").children(issue.summary),
                              h.span.class("muted").children(issue.issueType),
                              h.span
                                .class(
                                  "badge",
                                  isDoneStatus(issue.status, issue.statusCategory)
                                    ? "badge-muted"
                                    : "badge-working",
                                )
                                .children(issue.status),
                            ),
                          h.div.class("ticket-foot").children(
                            h.span
                              .class("muted")
                              .children(issue.assignee ? issue.assignee : "Unassigned"),
                            h.span.class("actions").children(
                              Predicate.isNotNull(runStatus)
                                ? [
                                    h.span
                                      .class("badge", `badge-${runStatus.tone}`)
                                      .children(runStatus.label),
                                    Button(h, {
                                      onPress: DashboardMessage.RequestedPipeline(),
                                    }).children("View in Pipeline"),
                                  ]
                                : canPickUp
                                  ? actionButton(h, "Pick up", {
                                      _tag: "StartTicket",
                                      issueKey: issue.key,
                                    })
                                  : h.span
                                      .class("muted")
                                      .children(`No repo mapped for ${projectOf(issue.key)}`),
                            ),
                          ),
                        );
                    }),
                  ),
                ),
          ],
    );
  },
);

const scanLine = (h: H, report: ScanReport) =>
  report._tag === "ScanFailed"
    ? h.p
        .class("detail", "danger")
        .children(`The scan at ${time(report.at)} failed: ${report.error}`)
    : h.div.class("muted").children(
        h.p(
          `Last scan ${time(report.at)}: ${report.found} found, ${report.started.length} started`,
        ),
        report.skipped.map(({ issueKey, reason }) =>
          h.p.key(issueKey).children(`${issueKey} skipped. ${reason}`),
        ),
      );

const ticketsView = DashboardDef.fragment(
  (h, dashboard: Dashboard, issueKey: string, cancelling: IssueKey | null) => {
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
          onEmit: { Submitted: () => DashboardMessage.SubmittedIssueKey() },
          view: (form) =>
            form.root(h.form).children(
              Input(h, {
                props: { value: issueKey },
                onUpdate: ({ value }) => DashboardMessage.UpdatedIssueKey({ value }),
              }).attrs({ "aria-label": "Jira ticket", placeholder: "PROJ-123" }),
              Button(h, {
                props: { type: "submit", disabled: issueKey.trim() === "" },
              }).children("Start ticket"),
            ),
        }),
        actionButton(h, "Scan Jira now", { _tag: "ScanTickets" }),
        scheduleLine(h, "Jira scan", dashboard.ticketScan),
      ),
      Predicate.isNotNull(dashboard.lastScan) && scanLine(h, dashboard.lastScan),
      dashboard.tickets.length === 0 &&
        h.p.class("empty").children("No tickets yet. Scan Jira or start one by its key."),
      section("Needs you", needsYou),
      section("In progress", working),
      section("Finished", finished),
      AlertDialog(h, {
        props: { open: Predicate.isNotNull(cancelling) },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: () => DashboardMessage.DismissedCancel(),
          Settled: () => undefined,
        },
        view: (dialog) =>
          h.div.style({ display: "contents" }).children(
            dialog.portal(h.div)?.children(
              dialog.backdrop(h.div.class("dialog-backdrop")),
              dialog.viewport(h.div.class("dialog-viewport")).children(
                dialog.popup(h.div.class("dialog-popup")).children(
                  dialog.title(h.h2).children(cancelling ? `Cancel ${cancelling}?` : "Cancel run?"),
                  dialog
                    .description(h.p.class("muted"))
                    .children(
                      "Stop tracking this ticket? The T3 thread, branch and PR stay as they are.",
                    ),
                  h.div.class("dialog-actions").children(
                    dialog.initialFocus(dialog.close(h.button)).children("Keep"),
                    Predicate.isNotNull(cancelling) &&
                      actionButton(h, "Yes, cancel", {
                        _tag: "CancelTicket",
                        issueKey: cancelling,
                      }),
                  ),
                ),
              ),
            ),
          ),
      }),
    );
  },
);

const recapStatus = (h: H, run: RecapRun) =>
  RecapState.match(run.state, {
    Gathering: () =>
      h.span.class("badge", "badge-working").children("Gathering Jira, PRs and commits"),
    Formatting: () => h.span.class("badge", "badge-working").children("Writing rows"),
    Succeeded: ({ finishedAt }) =>
      h.span.class("badge", "badge-good").children(`Ready since ${time(finishedAt)}`),
    Failed: () => h.span.class("badge", "badge-attention").children("Failed"),
  });

const recapCard = DashboardDef.fragment((h, recap: RecapView, copied: boolean) => {
  const { recapId, latestRun, latestSuccess } = recap;
  const running =
    Predicate.isNotNull(latestRun) &&
    RecapState.isAnyOf(["Gathering", "Formatting"])(latestRun.state);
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
      h.div
        .class("toolbar")
        .children(
          running
            ? Button(h, { props: { disabled: true } }).children("Running…")
            : actionButton(h, "Run now", { _tag: "RunRecap", recapId }),
          scheduleLine(h, "Schedule", recap.schedule),
        ),
      latestRun?.state._tag === "Failed" &&
        h.p.class("detail", "danger").children(latestRun.state.error),
      latestSuccess?.state._tag === "Succeeded" &&
        h.div.class("latest-output").children(
          h.div.class("output-head").children(
            h.span.class("muted").children(`Rows from ${time(latestSuccess.state.finishedAt)}`),
            Button(h, {
              onPress: DashboardMessage.ClickedCopy({
                recapId,
                tsv: latestSuccess.state.output.tsv,
              }),
            })
              .class("primary")
              .children(copied ? "Copied" : "Copy TSV"),
          ),
          latestSuccess.state.output.warnings.map((warning) =>
            h.p.key(warning).class("detail", "danger").children(`Incomplete. ${warning}`),
          ),
          h.div
            .class("output")
            .children(
              h.table(
                h.tbody(
                  latestSuccess.state.output.tsv
                    .split("\n")
                    .map((row, index) =>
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
    );
});

const NOTIFICATION_TONE: Record<DashboardNotification["kind"], string> = {
  info: "badge-working",
  success: "badge-good",
  attention: "badge-attention",
};

const notificationTone = (kind: DashboardNotification["kind"]) => NOTIFICATION_TONE[kind];

const notificationBody = (h: H, body: string) =>
  h.div.class("notification-body").children(
    body.split("\n").map((line, index) => {
      const match = /^([A-Za-z0-9 ]+):\s+(https?:\/\/\S+)$/.exec(line);
      const label = match?.[1];
      const href = match?.[2];
      if (Predicate.isNotUndefined(label) && Predicate.isNotUndefined(href)) {
        return h.p
          .key(String(index))
          .class("detail")
          .children(`${label}: `, link(h, href, href));
      }
      return line.length === 0
        ? h.div.key(String(index)).class("notification-spacer")
        : h.p.key(String(index)).class("detail").children(line);
    }),
  );

const notificationsView = DashboardDef.fragment((h, dashboard: Dashboard) => {
  const unreadCount = dashboard.notifications.filter((item) => !item.read).length;
  return h.main(
    h.div.class("toolbar").children(
      h.span.class("muted").children(unreadCount === 0 ? "All caught up" : `${unreadCount} unread`),
      h.span.class("actions").children(
        Button(h, {
          props: {
            disabled:
              unreadCount === 0 ||
              h.isRunning(Act, { action: { _tag: "MarkAllNotificationsRead" } }),
          },
          onPress: DashboardMessage.ClickedAction({
            action: { _tag: "MarkAllNotificationsRead" },
          }),
        }).children("Mark all read"),
        Button(h, {
          props: {
            disabled:
              dashboard.notifications.length === 0 ||
              h.isRunning(Act, { action: { _tag: "ClearNotifications" } }),
          },
          onPress: DashboardMessage.ClickedAction({ action: { _tag: "ClearNotifications" } }),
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
                      .class("badge", item.read ? "badge-muted" : notificationTone(item.kind))
                      .children(item.read ? "Read" : "New"),
                  ),
                notificationBody(h, item.body),
                h.div.class("ticket-foot").children(
                  h.span.class("muted").children(time(item.at)),
                  h.span.class("actions").children(
                    Predicate.isNotNull(item.issueKey) &&
                      Button(h, {
                        onPress: DashboardMessage.OpenedNotificationTicket({
                          id: item.id,
                          unread: !item.read,
                        }),
                      })
                        .class("primary")
                        .children("View in Pipeline"),
                    !item.read &&
                      actionButton(h, "Mark read", {
                        _tag: "MarkNotificationRead",
                        id: item.id,
                      }),
                  ),
                ),
              ),
          ),
        ),
  );
});

const routeTitle = (route: DashboardRoute): string =>
  DashboardRoute.match(route, {
    Jira: () => "Jira",
    Pipeline: () => "Pipeline",
    Notifications: () => "Notifications",
    Recaps: () => "Recaps",
    NotFound: () => "Not found",
  });

const DashboardContent = DashboardDef.make({
  init: ($) => ({
    route: $.props.route,
    pickerProject: "",
    checkedProjects: [],
    jiraSearch: "",
    jiraAssignee: "anyone",
    jiraStatus: { _tag: "NotDone" },
    issueKey: "",
    cancelling: null,
    copied: null,
  }),
  subscriptions: ({ model }) => [
    Router.subscription(DashboardRoute, model.route, (route) =>
      DashboardMessage.ChangedRoute({ route }),
    ),
  ],
  head: ({ model }) => [Head.title(routeTitle(model.route))],
  update: {
    ChangedRoute: ($, { route }) => $.evolve({ route, copied: null }),
    RequestedPipeline: ($) => $.run(DashboardNavigation.Pipeline.push().pipe(Command.asNoop)),
    RequestedJira: ($) => $.run(DashboardNavigation.Jira.push().pipe(Command.asNoop)),
    SelectedPickerProject: ($, { value }) => $.evolve({ pickerProject: value }),
    UpdatedCheckedProjects: ($, { projects }) =>
      $.evolve({
        checkedProjects: projects.flatMap((value) =>
          Option.match(Schema.decodeUnknownOption(JiraProjectKey)(value), {
            onNone: () => [],
            onSome: (key) => [key],
          }),
        ),
      }),
    UpdatedJiraSearch: ($, { value }) => $.evolve({ jiraSearch: value }),
    SelectedJiraAssignee: ($, { assignee }) => $.evolve({ jiraAssignee: assignee }),
    SelectedJiraStatus: ($, { status }) => $.evolve({ jiraStatus: status }),
    UpdatedIssueKey: ($, { value }) => $.evolve({ issueKey: value }),
    SubmittedIssueKey: ($) =>
      Option.match(Schema.decodeUnknownOption(IssueKey)($.model.issueKey.trim().toUpperCase()), {
        onNone: () =>
          $.send(ToastProvider, {
            _tag: "RequestedAdd",
            toast: {
              id: "invalid-issue-key",
              title: "Enter a ticket key like PROJ-123",
              type: "error",
              priority: "high",
            },
          }),
        onSome: (issueKey) => $.run(Act.make({ action: { _tag: "StartTicket", issueKey } })),
      }),
    ClickedAction: ($, { action }) => $.run(Act.make({ action })),
    OpenedNotificationTicket: ($, { id, unread }) => {
      const go = DashboardNavigation.Pipeline.push().pipe(Command.asNoop);
      const next = $.evolve({ copied: null }).run(go);
      return unread ? next.run(Act.make({ action: { _tag: "MarkNotificationRead", id } })) : next;
    },
    ClickedCancel: ($, { issueKey }) => $.evolve({ cancelling: issueKey }),
    DismissedCancel: ($) => $.evolve({ cancelling: null }),
    SucceededAct: ($, { action }) => {
      if (action._tag === "StartTicket") return $.evolve({ issueKey: "" });
      if (action._tag === "PickJiraProject") return $.evolve({ pickerProject: "" });
      if (action._tag === "RemoveJiraProject") {
        return $.evolve({
          checkedProjects: $.model.checkedProjects.filter((key) => key !== action.project),
        });
      }
      return action._tag === "CancelTicket" ? $.evolve({ cancelling: null }) : $.model;
    },
    FailedAct: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `error:${reason}`, title: reason, type: "error", priority: "high" },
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
            Jira: () =>
              jiraView(
                h,
                value,
                model.pickerProject,
                model.checkedProjects,
                model.jiraSearch,
                model.jiraAssignee,
                model.jiraStatus,
              ),
            Pipeline: () => ticketsView(h, value, model.issueKey, model.cancelling),
            Notifications: () => notificationsView(h, value),
            Recaps: () =>
              h.main(
                value.recaps.map((recap) => recapCard(h, recap, model.copied === recap.recapId)),
              ),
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
