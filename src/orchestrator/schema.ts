import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  ApprovalDecision,
  HarnessTarget,
  NonBlankString,
  PermissionMode,
  SessionId,
  ToolCallId,
} from "../harness/schema.ts";

export const ProjectId = Schema.NonEmptyString.pipe(Schema.brand("ProjectId"));
export type ProjectId = typeof ProjectId.Type;

export const BotId = Schema.NonEmptyString.pipe(Schema.brand("BotId"));
export type BotId = typeof BotId.Type;

export const TaskId = Schema.NonEmptyString.pipe(Schema.brand("TaskId"));
export type TaskId = typeof TaskId.Type;

export const WorkTaskId = Schema.NonEmptyString.pipe(Schema.brand("WorkTaskId"));
export type WorkTaskId = typeof WorkTaskId.Type;

export const ApprovalId = Schema.NonEmptyString.pipe(Schema.brand("ApprovalId"));
export type ApprovalId = typeof ApprovalId.Type;

export const WorkTaskStatus = Schema.Literals([
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
]);
export type WorkTaskStatus = typeof WorkTaskStatus.Type;

export const ExternalTaskProvider = Schema.Literals(["jira", "linear", "github"]);
export type ExternalTaskProvider = typeof ExternalTaskProvider.Type;

export const LocalTaskSource = Schema.TaggedStruct("Local", {});
export const ExternalTaskSource = Schema.TaggedStruct("External", {
  provider: ExternalTaskProvider,
  externalKey: NonBlankString,
  url: Schema.optionalKey(NonBlankString),
  syncedAt: Schema.optionalKey(Schema.Finite),
});
export const TaskSource = Schema.Union([LocalTaskSource, ExternalTaskSource]);
export type TaskSource = typeof TaskSource.Type;

/**
 * Who caused a work-task change: the human in the UI, a bot through its MCP
 * tools, or the orchestrator itself (e.g. a run ended without a report).
 */
export const UserActor = Schema.TaggedStruct("User", {});
export const BotActor = Schema.TaggedStruct("Bot", { botId: BotId });
export const SystemActor = Schema.TaggedStruct("System", {});
export const WorkTaskActor = Schema.Union([UserActor, BotActor, SystemActor]);
export type WorkTaskActor = typeof WorkTaskActor.Type;

export const WorkTaskCreatedActivity = Schema.TaggedStruct("Created", {
  at: Schema.Finite,
  actor: WorkTaskActor,
});
export const WorkTaskStatusChangedActivity = Schema.TaggedStruct("StatusChanged", {
  at: Schema.Finite,
  actor: WorkTaskActor,
  from: WorkTaskStatus,
  to: WorkTaskStatus,
});
export const WorkTaskNoteActivity = Schema.TaggedStruct("Note", {
  at: Schema.Finite,
  actor: WorkTaskActor,
  text: NonBlankString,
});
export const WorkTaskDispatchedActivity = Schema.TaggedStruct("Dispatched", {
  at: Schema.Finite,
  actor: WorkTaskActor,
  botId: BotId,
  runId: TaskId,
});
export const WorkTaskActivity = Schema.Union([
  WorkTaskCreatedActivity,
  WorkTaskStatusChangedActivity,
  WorkTaskNoteActivity,
  WorkTaskDispatchedActivity,
]);
export type WorkTaskActivity = typeof WorkTaskActivity.Type;

export const WorkTask = Schema.Struct({
  id: WorkTaskId,
  projectId: ProjectId,
  title: NonBlankString,
  description: Schema.String,
  status: WorkTaskStatus,
  source: TaskSource,
  assignedBotId: Schema.optionalKey(BotId),
  /** Latest report written by the working bot (replaced on each update). */
  details: Schema.String,
  /** Append-only history; rows persisted before it existed decode to `[]`. */
  activity: Schema.Array(WorkTaskActivity).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  updatedAt: Schema.Finite,
});
export type WorkTask = typeof WorkTask.Type;

/** New tasks start as `todo` and unassigned; a bot is assigned only by dispatching it. */
export const CreateWorkTaskInput = Schema.Struct({
  projectId: ProjectId,
  title: NonBlankString,
  description: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(TaskSource),
});
export type CreateWorkTaskInput = typeof CreateWorkTaskInput.Type;

/** A progress report on a work task (what bots send through `update_work_task`). */
export const UpdateWorkTaskInput = Schema.Struct({
  id: WorkTaskId,
  status: Schema.optionalKey(WorkTaskStatus),
  /** Replaces the current report. */
  details: Schema.optionalKey(Schema.String),
  /** Appended to the activity log as a `Note`. */
  note: Schema.optionalKey(NonBlankString),
});
export type UpdateWorkTaskInput = typeof UpdateWorkTaskInput.Type;

export const DispatchWorkTaskInput = Schema.Struct({
  workTaskId: WorkTaskId,
  botId: BotId,
  note: Schema.optionalKey(NonBlankString),
});
export type DispatchWorkTaskInput = typeof DispatchWorkTaskInput.Type;

export const DelegateTaskInput = Schema.Struct({
  botId: BotId,
  prompt: NonBlankString,
});
export type DelegateTaskInput = typeof DelegateTaskInput.Type;

export const ProjectConfig = Schema.Struct({
  id: ProjectId,
  name: NonBlankString,
  cwd: NonBlankString,
});
export type ProjectConfig = typeof ProjectConfig.Type;

export const BotConfig = Schema.Struct({
  id: BotId,
  projectId: ProjectId,
  name: NonBlankString,
  target: HarnessTarget,
  cwd: Schema.optionalKey(NonBlankString),
  mode: PermissionMode,
  systemPrompt: Schema.optionalKey(NonBlankString),
  /** Seed for the bot's clanker face; bots made before faces were pickable use their id. */
  avatarSeed: Schema.optionalKey(NonBlankString),
});
export type BotConfig = typeof BotConfig.Type;

export const PendingApproval = Schema.Struct({
  id: ApprovalId,
  taskId: TaskId,
  botId: BotId,
  toolName: NonBlankString,
  input: Schema.Unknown,
});
export type PendingApproval = typeof PendingApproval.Type;

export const TaskRunning = Schema.TaggedStruct("Running", {
  assignedBotId: BotId,
  prompt: NonBlankString,
  sessionId: Schema.optionalKey(SessionId),
});

export const TaskWaitingApproval = Schema.TaggedStruct("WaitingApproval", {
  assignedBotId: BotId,
  prompt: NonBlankString,
  approvals: Schema.NonEmptyArray(PendingApproval),
  sessionId: Schema.optionalKey(SessionId),
});

export const TaskDone = Schema.TaggedStruct("Done", {
  assignedBotId: BotId,
  prompt: NonBlankString,
  output: Schema.String,
  sessionId: SessionId,
  costUsd: Schema.optionalKey(Schema.Finite),
});

export const TaskFailed = Schema.TaggedStruct("Failed", {
  assignedBotId: BotId,
  prompt: NonBlankString,
  error: Schema.String,
  output: Schema.String,
  sessionId: Schema.optionalKey(SessionId),
});

export const TaskCancelled = Schema.TaggedStruct("Cancelled", {
  assignedBotId: BotId,
  prompt: NonBlankString,
  output: Schema.String,
  sessionId: Schema.optionalKey(SessionId),
});

export const TaskState = Schema.Union([
  TaskRunning,
  TaskWaitingApproval,
  TaskDone,
  TaskFailed,
  TaskCancelled,
]);
export type TaskState = typeof TaskState.Type;

export const TaskRecord = Schema.Struct({
  id: TaskId,
  state: TaskState,
});
export type TaskRecord = typeof TaskRecord.Type;

export const TaskUpdated = Schema.TaggedStruct("TaskUpdated", {
  task: TaskRecord,
});

export const TaskTextDelta = Schema.TaggedStruct("TaskTextDelta", {
  taskId: TaskId,
  text: Schema.String,
});

export const TaskToolStarted = Schema.TaggedStruct("TaskToolStarted", {
  taskId: TaskId,
  toolCallId: ToolCallId,
  name: Schema.NonEmptyString,
});

export const TaskToolFinished = Schema.TaggedStruct("TaskToolFinished", {
  taskId: TaskId,
  toolCallId: ToolCallId,
  ok: Schema.Boolean,
});

export const ApprovalRequested = Schema.TaggedStruct("ApprovalRequested", {
  approval: PendingApproval,
});

export const ApprovalResolved = Schema.TaggedStruct("ApprovalResolved", {
  approvalId: ApprovalId,
  decision: ApprovalDecision,
});

export const WorkTaskUpdated = Schema.TaggedStruct("WorkTaskUpdated", {
  workTask: WorkTask,
});

export const OrchestratorEvent = Schema.Union([
  TaskUpdated,
  WorkTaskUpdated,
  TaskTextDelta,
  TaskToolStarted,
  TaskToolFinished,
  ApprovalRequested,
  ApprovalResolved,
]);
export type OrchestratorEvent = typeof OrchestratorEvent.Type;

export class ProjectNotFound extends Schema.TaggedError<ProjectNotFound>()("ProjectNotFound", {
  projectId: ProjectId,
}) {}

export class DuplicateProject extends Schema.TaggedError<DuplicateProject>()("DuplicateProject", {
  projectId: ProjectId,
}) {}

export class BotNotFound extends Schema.TaggedError<BotNotFound>()("BotNotFound", {
  botId: BotId,
}) {}

export class DuplicateBot extends Schema.TaggedError<DuplicateBot>()("DuplicateBot", {
  botId: BotId,
}) {}

export class BotBusy extends Schema.TaggedError<BotBusy>()("BotBusy", {
  botId: BotId,
  activeTaskId: TaskId,
}) {}

export class TaskNotFound extends Schema.TaggedError<TaskNotFound>()("TaskNotFound", {
  taskId: TaskId,
}) {}

export class WorkTaskNotFound extends Schema.TaggedError<WorkTaskNotFound>()("WorkTaskNotFound", {
  workTaskId: WorkTaskId,
}) {}

/** The task already has a run in progress (by a bot other than the one handing it off). */
export class WorkTaskBusy extends Schema.TaggedError<WorkTaskBusy>()("WorkTaskBusy", {
  workTaskId: WorkTaskId,
  activeRunId: TaskId,
}) {}

export class ApprovalNotFound extends Schema.TaggedError<ApprovalNotFound>()("ApprovalNotFound", {
  approvalId: ApprovalId,
}) {}

export class OrchestratorError extends Schema.TaggedError<OrchestratorError>()(
  "OrchestratorError",
  {
    reason: Schema.Union([
      ProjectNotFound,
      DuplicateProject,
      BotNotFound,
      DuplicateBot,
      BotBusy,
      TaskNotFound,
      WorkTaskNotFound,
      WorkTaskBusy,
      ApprovalNotFound,
    ]),
  },
) {}
