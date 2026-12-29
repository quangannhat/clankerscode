import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import {
  HarnessCatalog,
  HarnessCommandList,
  HarnessUsageSnapshot,
} from "../harness/controlsSchema.ts";
import { HarnessId, NonBlankString } from "../harness/schema.ts";
import { UserResponse } from "../harness/userRequests.ts";
import {
  ApprovalId,
  BotConfig,
  BotId,
  ChatSession,
  ChatSessionId,
  CreateChatSessionInput,
  CreateWorkTaskInput,
  DelegateTaskInput,
  DispatchWorkTaskInput,
  ForkChatSessionInput,
  ForkChatSessionResult,
  OrchestratorError,
  OrchestratorEvent,
  ProjectConfig,
  ProjectId,
  Role,
  RoleId,
  RoleInput,
  SendToChatSessionInput,
  UpdateBotInput,
  UpdateChatSessionInput,
  UpdateWorkTaskInput,
  TaskId,
  TaskRecord,
  ToolCallTrace,
  WorkTask,
} from "../orchestrator/schema.ts";
import {
  RoutineError,
  RoutineId,
  RoutineListResult,
  RoutineRun,
  RoutinesChangedEvent,
} from "../routines/schema.ts";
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
  Rpc.make("ListRoles", {
    success: Schema.Array(Role),
  }),
  Rpc.make("CreateRole", {
    payload: { role: RoleInput },
    success: Role,
  }),
  Rpc.make("UpdateRole", {
    payload: { role: Role },
    error: OrchestratorError,
  }),
  Rpc.make("RemoveRole", {
    payload: { roleId: RoleId },
    error: OrchestratorError,
  }),
  Rpc.make("ListChatSessions", {
    success: Schema.Array(ChatSession),
  }),
  Rpc.make("CreateChatSession", {
    payload: CreateChatSessionInput,
    success: ChatSession,
    error: OrchestratorError,
  }),
  Rpc.make("ForkChatSession", {
    payload: ForkChatSessionInput,
    success: ForkChatSessionResult,
    error: OrchestratorError,
  }),
  Rpc.make("SendToChatSession", {
    payload: SendToChatSessionInput,
    success: TaskId,
    error: OrchestratorError,
  }),
  Rpc.make("ArchiveChatSession", {
    payload: { chatSessionId: ChatSessionId },
    success: ChatSession,
    error: OrchestratorError,
  }),
  Rpc.make("ResetBotSession", {
    payload: { botId: BotId },
    error: OrchestratorError,
  }),
  Rpc.make("UpdateBot", {
    payload: UpdateBotInput,
    success: BotConfig,
    error: OrchestratorError,
  }),
  Rpc.make("RemoveBot", {
    payload: { botId: BotId },
    error: OrchestratorError,
  }),
  Rpc.make("UpdateChatSession", {
    payload: UpdateChatSessionInput,
    success: ChatSession,
    error: OrchestratorError,
  }),
  Rpc.make("DeleteChatSession", {
    payload: { chatSessionId: ChatSessionId },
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
  Rpc.make("UpdateWorkTask", {
    payload: UpdateWorkTaskInput,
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
  Rpc.make("GetTaskTrace", {
    payload: { taskId: TaskId },
    success: Schema.Array(ToolCallTrace),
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
    payload: { approvalId: ApprovalId, response: UserResponse },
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
  Rpc.make("ListRoutines", {
    success: RoutineListResult,
  }),
  Rpc.make("ListRoutineRuns", {
    payload: { routineId: RoutineId },
    success: Schema.Array(RoutineRun),
  }),
  Rpc.make("RunRoutine", {
    payload: { routineId: RoutineId },
    success: RoutineRun,
    error: RoutineError,
  }),
  Rpc.make("SetRoutinePaused", {
    payload: { routineId: RoutineId, paused: Schema.Boolean },
    error: RoutineError,
  }),
  Rpc.make("RoutinesChanged", {
    success: RoutinesChangedEvent,
    stream: true,
  }),
  Rpc.make("GetHarnessModels", {
    payload: { refresh: Schema.Boolean },
    success: HarnessCatalog,
  }),
  Rpc.make("GetSlashCommands", {
    payload: { harness: HarnessId, cwd: NonBlankString, refresh: Schema.Boolean },
    success: HarnessCommandList,
  }),
  Rpc.make("GetHarnessUsage", {
    payload: { refresh: Schema.Boolean },
    success: HarnessUsageSnapshot,
  }),
  Rpc.make("Events", {
    success: OrchestratorEvent,
    stream: true,
  }),
) {}
