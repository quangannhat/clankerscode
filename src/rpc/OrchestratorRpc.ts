import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { ApprovalDecision } from "../harness/schema.ts";
import {
  ApprovalId,
  BotConfig,
  CreateWorkTaskInput,
  DelegateTaskInput,
  DispatchWorkTaskInput,
  OrchestratorError,
  OrchestratorEvent,
  ProjectConfig,
  ProjectId,
  TaskId,
  TaskRecord,
  WorkTask,
} from "../orchestrator/schema.ts";
import { DirectoryListing, DirectoryUnreadable } from "./directories.ts";
import {
  ImportJiraIssuesInput,
  JiraImportResult,
  JiraIssueDetail,
  JiraKey,
  JiraLinkInput,
  JiraLinkOverview,
  JiraProjectKey,
  JiraProjectList,
  JiraSearchResult,
  JiraStatus,
  JiraCopyChanged,
  JiraUnavailable,
} from "./jira.ts";
import { JiraFilter } from "./jiraFilter.ts";

/**
 * Browser-safe shared EffectRPC contract spanning all control-plane transports
 * (HTTP/NDJSON for web, Socket/Stdio for CLI/MCP, in-process for tests).
 */
export class OrchestratorRpcs extends RpcGroup.make(
  Rpc.make("ListProjects", {
    success: Schema.Array(ProjectConfig),
  }),
  Rpc.make("RegisterProject", {
    payload: ProjectConfig,
    error: OrchestratorError,
  }),
  Rpc.make("ListBots", {
    success: Schema.Array(BotConfig),
  }),
  Rpc.make("RegisterBot", {
    payload: BotConfig,
    error: OrchestratorError,
  }),
  Rpc.make("ListWorkTasks", {
    success: Schema.Array(WorkTask),
  }),
  Rpc.make("CreateWorkTask", {
    payload: CreateWorkTaskInput,
    success: WorkTask,
    error: OrchestratorError,
  }),
  Rpc.make("DispatchWorkTask", {
    payload: DispatchWorkTaskInput,
    success: Schema.Struct({ workTask: WorkTask, taskId: TaskId }),
    error: OrchestratorError,
  }),
  Rpc.make("ListTasks", {
    success: Schema.Array(TaskRecord),
  }),
  Rpc.make("GetTask", {
    payload: { taskId: TaskId },
    success: TaskRecord,
    error: OrchestratorError,
  }),
  Rpc.make("DelegateTask", {
    payload: DelegateTaskInput,
    success: TaskId,
    error: OrchestratorError,
  }),
  Rpc.make("CancelTask", {
    payload: { taskId: TaskId },
    error: OrchestratorError,
  }),
  Rpc.make("ResolveApproval", {
    payload: { approvalId: ApprovalId, decision: ApprovalDecision },
    error: OrchestratorError,
  }),
  Rpc.make("BrowseDirectory", {
    payload: { path: Schema.NullOr(Schema.String) },
    success: DirectoryListing,
    error: DirectoryUnreadable,
  }),
  Rpc.make("SearchJira", {
    payload: { filter: JiraFilter },
    success: JiraSearchResult,
    error: JiraUnavailable,
  }),
  Rpc.make("ListJiraProjects", {
    success: JiraProjectList,
    error: JiraUnavailable,
  }),
  Rpc.make("GetJiraIssue", {
    payload: { key: JiraKey },
    success: JiraIssueDetail,
    error: JiraUnavailable,
  }),
  Rpc.make("JiraStatuses", {
    payload: { jiraProject: JiraProjectKey },
    success: Schema.Array(JiraStatus),
    error: JiraUnavailable,
  }),
  Rpc.make("JiraLinks", {
    payload: { projectId: ProjectId },
    success: JiraLinkOverview,
  }),
  Rpc.make("LinkJiraProject", {
    payload: JiraLinkInput,
    success: JiraLinkOverview,
  }),
  Rpc.make("UnlinkJiraProject", {
    payload: JiraLinkInput,
    success: JiraLinkOverview,
  }),
  Rpc.make("SyncJira", {
    payload: { projectId: ProjectId },
    success: JiraLinkOverview,
  }),
  Rpc.make("JiraCopyChanged", {
    success: JiraCopyChanged,
    stream: true,
  }),
  Rpc.make("ImportJiraIssues", {
    payload: ImportJiraIssuesInput,
    success: JiraImportResult,
    error: Schema.Union([JiraUnavailable, OrchestratorError]),
  }),
  Rpc.make("Events", {
    success: OrchestratorEvent,
    stream: true,
  }),
) {}
