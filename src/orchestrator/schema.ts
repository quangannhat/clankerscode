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

export const ApprovalId = Schema.NonEmptyString.pipe(Schema.brand("ApprovalId"));
export type ApprovalId = typeof ApprovalId.Type;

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

export const OrchestratorEvent = Schema.Union([
  TaskUpdated,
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
      ApprovalNotFound,
    ]),
  },
) {}
