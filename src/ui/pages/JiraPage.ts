import { Predicate, Schema } from "effect";
import { Command, Head, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button, CheckboxGroup, Input, ToastProvider } from "effect/ui/kit";
import { Dashboard, DashboardAction } from "../../domain/dashboard.ts";
import {
  isDoneStatus,
  type JiraIssue,
  type JiraProjectKey,
  projectOf,
} from "../../domain/ticket.ts";
import {
  CheckPill,
  ExternalLink,
  FilterToggleGroup,
  ProjectSelect,
  ScheduleLine,
} from "../components/Controls.ts";
import { Act, ActResult, formatTime } from "../dashboardState.ts";
import {
  AssigneeFilter,
  DashboardNavigation,
  DashboardRoute,
  formatProjectsParam,
  JiraRoute,
  parseProjectsParam,
} from "../routes.ts";
import { ticketStatus } from "../ticketStatus.ts";

const JiraPageMessage = UiSchema.TaggedEnum({
  ToggledPickerOpen: { open: Schema.Boolean },
  SelectedPickerProject: { value: Schema.NullOr(Schema.String) },
  UpdatedCheckedProjects: { projects: Schema.Array(Schema.String) },
  UpdatedSearch: { value: Schema.String },
  SelectedAssignee: { assignee: AssigneeFilter },
  SelectedStatus: { status: Schema.optional(Schema.String) },
  ClickedAction: { action: DashboardAction },
  RequestedPipeline: {},
  CompletedAct: { result: ActResult },
});

const JiraPageDef = Html.component({
  name: "JiraPage",
  props: Schema.Struct({ route: JiraRoute, dashboard: Dashboard }),
  model: Schema.Struct({
    pickerOpen: Schema.Boolean,
    pickerProject: Schema.NullOr(Schema.String),
  }),
  message: JiraPageMessage,
});

const actionButton = JiraPageDef.fragment((h, label: string, action: DashboardAction) =>
  Button(h, {
    props: { disabled: h.isRunning(Act, { action }) },
    onPress: JiraPageMessage.ClickedAction({ action }),
  }).children(label),
);

const matchesFilter = (
  issue: JiraIssue,
  userEmail: string,
  checkedProjects: ReadonlySet<JiraProjectKey>,
  assignee: AssigneeFilter,
  status: string | undefined,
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
  if (Predicate.isUndefined(status) && isDoneStatus(issue.status, issue.statusCategory)) {
    return false;
  }
  if (Predicate.isNotUndefined(status) && status !== "any" && issue.status !== status) {
    return false;
  }
  const query = search.trim().toLowerCase();
  if (query.length > 0) {
    const hay =
      `${issue.key} ${issue.summary} ${issue.status} ${issue.issueType} ${issue.assignee ?? ""}`.toLowerCase();
    if (!hay.includes(query)) return false;
  }
  return true;
};

export const JiraPage = JiraPageDef.make({
  init: () => ({ pickerOpen: false, pickerProject: null }),
  head: () => [Head.title("Jira")],
  update: {
    ToggledPickerOpen: ($, { open }) => $.evolve({ pickerOpen: open }),
    SelectedPickerProject: ($, { value }) => $.evolve({ pickerProject: value, pickerOpen: false }),
    UpdatedCheckedProjects: ($, { projects }) =>
      $.run(
        Router.patchSearch(DashboardRoute, $.props.route, {
          projects: formatProjectsParam(projects),
        }).pipe(Command.asNoop),
      ),
    UpdatedSearch: ($, { value }) =>
      $.run(
        Router.patchSearch(DashboardRoute, $.props.route, {
          q: value.length > 0 ? value : undefined,
        }).pipe(Command.asNoop),
      ),
    SelectedAssignee: ($, { assignee }) =>
      $.run(Router.patchSearch(DashboardRoute, $.props.route, { assignee }).pipe(Command.asNoop)),
    SelectedStatus: ($, { status }) =>
      $.run(Router.patchSearch(DashboardRoute, $.props.route, { status }).pipe(Command.asNoop)),
    ClickedAction: ($, { action }) =>
      $.run(
        Command.map(Act.make({ action }), (result) => JiraPageMessage.CompletedAct({ result })),
      ),
    RequestedPipeline: ($) => $.run(DashboardNavigation.Pipeline.push().pipe(Command.asNoop)),
    CompletedAct: ($, { result }) =>
      ActResult.match(result, {
        SucceededAct: ({ action }) => {
          if (action._tag === "PickJiraProject") {
            return $.evolve({ pickerProject: null, pickerOpen: false });
          }
          if (action._tag === "RemoveJiraProject") {
            const remaining = parseProjectsParam($.props.route.search.projects).filter(
              (key) => key !== action.project,
            );
            return $.run(
              Router.patchSearch(DashboardRoute, $.props.route, {
                projects: formatProjectsParam(remaining),
              }).pipe(Command.asNoop),
            );
          }
          return $.model;
        },
        FailedAct: ({ reason }) =>
          $.send(ToastProvider, {
            _tag: "RequestedAdd",
            toast: { id: `error:${reason}`, title: reason, type: "error", priority: "high" },
          }),
      }),
  },
  view: (h, model) => {
    const { dashboard, route } = h.props;
    const { assignee, projects: projectsParam, q, status } = route.search;
    const search = q ?? "";
    const pickedKeys = new Set(dashboard.pickedJiraProjects.map((project) => project.key));
    const availableToPick = dashboard.jiraAvailableProjects.filter(
      (project) => !pickedKeys.has(project.key),
    );
    const selectedProject =
      availableToPick.find((project) => project.key === model.pickerProject) ??
      availableToPick[0] ??
      null;
    const syncedProjects = dashboard.pickedJiraProjects.filter(
      (project) => project.sync._tag === "Synced",
    );
    const syncedKeySet = new Set(syncedProjects.map((project) => project.key));
    const activeCheckedList = parseProjectsParam(projectsParam).filter((key) =>
      syncedKeySet.has(key),
    );
    const activeChecked = new Set(activeCheckedList);
    const runsByKey = new Map(dashboard.tickets.map((run) => [run.issueKey, run]));
    const configuredProjects = new Set(dashboard.jiraProjects);
    const issuesInChecked = dashboard.jiraIssues.filter((issue) =>
      activeChecked.has(projectOf(issue.key)),
    );
    const statuses = Array.from(new Set(issuesInChecked.map((issue) => issue.status)));
    const filtered = issuesInChecked.filter((issue) =>
      matchesFilter(issue, dashboard.jiraUserEmail, activeChecked, assignee, status, search),
    );
    const refreshingProjects = h.isRunning(Act, { action: { _tag: "RefreshJiraProjects" } });
    const activeStatusValue =
      status === "any"
        ? "any"
        : Predicate.isNotUndefined(status) && statuses.includes(status)
          ? `status:${status}`
          : "not-done";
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
            onPress: JiraPageMessage.ClickedAction({ action: { _tag: "RefreshJiraProjects" } }),
          }).children(
            refreshingProjects
              ? "Loading projects…"
              : dashboard.jiraAvailableProjects.length === 0
                ? "Load Jira projects"
                : "Refresh projects",
          ),
          availableToPick.length > 0 && [
            ProjectSelect(h, {
              key: "jira-project-picker",
              label: "Jira project",
              open: model.pickerOpen,
              value: selectedProject?.key ?? null,
              items: availableToPick.map((project) => ({
                value: project.key,
                label: `${project.key} — ${project.name}`,
              })),
              onOpenChange: (open) => JiraPageMessage.ToggledPickerOpen({ open }),
              onPick: (value) => JiraPageMessage.SelectedPickerProject({ value }),
            }),
            Predicate.isNotNull(selectedProject) &&
              actionButton(h, "Pick project", {
                _tag: "PickJiraProject",
                project: selectedProject.key,
                name: selectedProject.name,
              }),
          ],
          ScheduleLine(h, {
            name: "Jira sync",
            schedule: dashboard.ticketScan,
            disabled: h.isRunning(Act, {
              action: {
                _tag: "SetPaused",
                scheduleId: dashboard.ticketScan.id,
                paused: dashboard.ticketScan.state._tag !== "Paused",
              },
            }),
            onToggle: (action) => JiraPageMessage.ClickedAction({ action }),
          }),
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
                        ? h.span.class("muted").children(`synced ${formatTime(project.sync.at)}`)
                        : h.span
                            .class("muted")
                            .children("Choose whether to sync this project's tickets."),
                      h.span.class("actions").children(
                        Button(h, {
                          props: { disabled: syncing },
                          onPress: JiraPageMessage.ClickedAction({ action: syncAction }),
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
              Updated: ({ value }) => JiraPageMessage.UpdatedCheckedProjects({ projects: value }),
            },
            view: (group) =>
              group.root(h.div.class("filters").attr("aria-label", "Synced projects")).children(
                syncedProjects.length > 1 &&
                  CheckPill(h, { key: "all", label: "All", parent: true }),
                syncedProjects.map((project) =>
                  CheckPill(h, {
                    key: project.key,
                    value: project.key,
                    label: `${project.key} (${project.sync._tag === "Synced" ? project.sync.issueCount : 0})`,
                  }),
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
                onUpdate: ({ value }) => JiraPageMessage.UpdatedSearch({ value }),
              })
                .class("search-input")
                .attrs({
                  "aria-label": "Filter Jira issues",
                  placeholder: "Search key or summary…",
                }),
            ),
            h.div.class("filters").children(
              FilterToggleGroup(h, {
                key: "assignee",
                label: "Assignee",
                value: assignee,
                items: [
                  { value: "anyone", label: "Anyone" },
                  { value: "mine", label: "Mine" },
                  { value: "unassigned", label: "Unassigned" },
                ],
                onChange: (value) =>
                  JiraPageMessage.SelectedAssignee({
                    assignee: value === "mine" || value === "unassigned" ? value : "anyone",
                  }),
              }),
              FilterToggleGroup(h, {
                key: "status",
                label: "Status",
                value: activeStatusValue,
                items: statusItems,
                onChange: (value) =>
                  JiraPageMessage.SelectedStatus({
                    status:
                      value === "any"
                        ? "any"
                        : Predicate.isNotUndefined(value) && value.startsWith("status:")
                          ? value.slice("status:".length)
                          : undefined,
                  }),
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
                              ExternalLink(h, issue.url, issue.key),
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
                                      onPress: JiraPageMessage.RequestedPipeline(),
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
});
