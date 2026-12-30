import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonBlankString, Timestamp } from "./common.ts";
import { RecapId, RecapRun } from "./recap.ts";
import {
  IssueKey,
  JiraIssue,
  JiraProjectInfo,
  JiraProjectKey,
  JiraSyncState,
  PickedJiraProject,
  ScanReport,
  TicketRun,
} from "./ticket.ts";

export const ScheduleId = Schema.Literals(["ticket-scan", "friday-recap", "monthly-recap"]);
export type ScheduleId = typeof ScheduleId.Type;

export const ScheduleState = Schema.Union([
  Schema.TaggedStruct("Active", { nextRunAt: Timestamp }),
  Schema.TaggedStruct("Paused", {}),
]).pipe(Schema.toTaggedUnion("_tag"));

export const Schedule = Schema.Struct({
  id: ScheduleId,
  cron: Schema.String,
  state: ScheduleState,
});
export type Schedule = typeof Schedule.Type;

export const RecapView = Schema.Struct({
  recapId: RecapId,
  name: Schema.String,
  description: Schema.String,
  schedule: Schedule,
  latestRun: Schema.NullOr(RecapRun),
  /** Newest successful run, which stays copyable while a later run works or fails. */
  latestSuccess: Schema.NullOr(RecapRun),
});
export type RecapView = typeof RecapView.Type;

export const NotificationId = NonBlankString.pipe(Schema.brand("NotificationId"));
export type NotificationId = typeof NotificationId.Type;

export const NotificationKind = Schema.Literals(["info", "success", "attention"]);
export type NotificationKind = typeof NotificationKind.Type;

export const DashboardNotification = Schema.Struct({
  id: NotificationId,
  issueKey: Schema.NullOr(IssueKey),
  kind: NotificationKind,
  title: Schema.String,
  body: Schema.String,
  at: Timestamp,
  read: Schema.Boolean,
});
export type DashboardNotification = typeof DashboardNotification.Type;

/** Everything the dashboard views show, pushed whole on every change. */
export const Dashboard = Schema.Struct({
  jiraAvailableProjects: Schema.Array(JiraProjectInfo),
  jiraCatalogError: Schema.NullOr(Schema.String),
  pickedJiraProjects: Schema.Array(PickedJiraProject),
  jiraProjects: Schema.Array(JiraProjectKey),
  jiraUserEmail: Schema.String,
  jiraIssues: Schema.Array(JiraIssue),
  jiraSync: Schema.NullOr(JiraSyncState),
  ticketScan: Schedule,
  lastScan: Schema.NullOr(ScanReport),
  tickets: Schema.Array(TicketRun),
  notifications: Schema.Array(DashboardNotification),
  recaps: Schema.Array(RecapView),
});
export type Dashboard = typeof Dashboard.Type;

/** Everything a person can do from the dashboard. */
export const DashboardAction = Schema.Union([
  Schema.TaggedStruct("RefreshJiraProjects", {}),
  Schema.TaggedStruct("PickJiraProject", { project: JiraProjectKey, name: Schema.String }),
  Schema.TaggedStruct("RemoveJiraProject", { project: JiraProjectKey }),
  Schema.TaggedStruct("SyncJiraProject", { project: JiraProjectKey }),
  Schema.TaggedStruct("SyncJira", {}),
  Schema.TaggedStruct("ScanTickets", {}),
  Schema.TaggedStruct("StartTicket", { issueKey: IssueKey }),
  Schema.TaggedStruct("ForwardCiFailure", { issueKey: IssueKey }),
  Schema.TaggedStruct("RetryTicket", { issueKey: IssueKey }),
  Schema.TaggedStruct("CancelTicket", { issueKey: IssueKey }),
  Schema.TaggedStruct("MarkNotificationRead", { id: NotificationId }),
  Schema.TaggedStruct("MarkAllNotificationsRead", {}),
  Schema.TaggedStruct("ClearNotifications", {}),
  Schema.TaggedStruct("RunRecap", { recapId: RecapId }),
  Schema.TaggedStruct("SetPaused", { scheduleId: ScheduleId, paused: Schema.Boolean }),
]).pipe(Schema.toTaggedUnion("_tag"));
export type DashboardAction = typeof DashboardAction.Type;

/** An action that doesn't apply right now, with the reason to show. */
export class ActionRejected extends Schema.TaggedError<ActionRejected>()("ActionRejected", {
  message: Schema.String,
}) {}

/** The server's whole API: watch everything, or do one thing. */
export class DashboardRpcs extends RpcGroup.make(
  Rpc.make("Watch", { success: Dashboard, stream: true }),
  Rpc.make("Act", { payload: { action: DashboardAction }, error: ActionRejected }),
) {}
