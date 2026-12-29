import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  ContextUsage,
  HarnessTarget,
  NonBlankString,
  PermissionMode,
  SessionId,
  SessionSetup,
  Subagent,
  ToolCallId,
  UsageHarnessId,
  UsageWindow,
} from "../harness/schema.ts";
import {
  AlwaysAllowOffer,
  DefaultFalse,
  QuestionItem,
  SessionGrant,
  UserResponse,
} from "../harness/userRequests.ts";

export const ProjectId = Schema.NonEmptyString.pipe(Schema.brand("ProjectId"));
export type ProjectId = typeof ProjectId.Type;

export const BotId = Schema.NonEmptyString.pipe(Schema.brand("BotId"));
export type BotId = typeof BotId.Type;

export const TaskId = Schema.NonEmptyString.pipe(Schema.brand("TaskId"));
export type TaskId = typeof TaskId.Type;

export const WorkTaskId = Schema.NonEmptyString.pipe(Schema.brand("WorkTaskId"));
export type WorkTaskId = typeof WorkTaskId.Type;

export const ChatSessionId = Schema.NonEmptyString.pipe(Schema.brand("ChatSessionId"));
export type ChatSessionId = typeof ChatSessionId.Type;

export const RoleId = Schema.NonEmptyString.pipe(Schema.brand("RoleId"));
export type RoleId = typeof RoleId.Type;

export const ApprovalId = Schema.NonEmptyString.pipe(Schema.brand("ApprovalId"));
export type ApprovalId = typeof ApprovalId.Type;

/**
 * Which conversation a bot works on a task in; the caller picks.
 * - `resume`: the bot's worker session on this task, else its own conversation.
 * - `new`: a fresh worker session, with the bot's role and model but no memory.
 */
export const SessionChoice = Schema.Literals(["resume", "new"]);
export type SessionChoice = typeof SessionChoice.Type;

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
  /** Latest report: what the working bot wrote itself, else its run's final answer. */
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
  /** `resume` unless said otherwise. */
  session: Schema.optionalKey(SessionChoice),
});
export type DispatchWorkTaskInput = typeof DispatchWorkTaskInput.Type;

export const DelegateTaskInput = Schema.Struct({
  botId: BotId,
  prompt: NonBlankString,
});
export type DelegateTaskInput = typeof DelegateTaskInput.Type;

export const SendBotMessageInput = Schema.Struct({
  fromBotId: BotId,
  toBotId: BotId,
  message: NonBlankString,
  workTaskId: Schema.optionalKey(WorkTaskId),
});
export type SendBotMessageInput = typeof SendBotMessageInput.Type;

export const BotMessageDelivered = Schema.TaggedStruct("Delivered", {
  runId: TaskId,
});
export const BotMessageQueued = Schema.TaggedStruct("Queued", {
  queueDepth: Schema.Int,
});
export const BotMessageDelivery = Schema.Union([BotMessageDelivered, BotMessageQueued]);
export type BotMessageDelivery = typeof BotMessageDelivery.Type;

export const ProjectConfig = Schema.Struct({
  id: ProjectId,
  name: NonBlankString,
  cwd: NonBlankString,
});
export type ProjectConfig = typeof ProjectConfig.Type;

/**
 * What a role dresses its bots in: a hat (instead of the antenna), something on
 * the face, a prop held in the corner, and something on the back.
 */
export const RoleHat = Schema.Literals(["none", "crown", "hardhat", "mortarboard"]);
export const RoleFace = Schema.Literals(["none", "monocle"]);
export const RoleProp = Schema.Literals([
  "none",
  "pointer",
  "hammer",
  "magnifier",
  "flask",
  "clipboard",
]);
export const RoleBack = Schema.Literals(["none", "net"]);
export const RoleGear = Schema.Struct({
  hat: RoleHat,
  face: RoleFace,
  prop: RoleProp,
  back: RoleBack,
});
export type RoleGear = typeof RoleGear.Type;

/** What a bot's worker sessions load; its own conversation always gets everything. */
const WorkerSetup = SessionSetup.pipe(Schema.withDecodingDefaultKey(Effect.succeed("slim")));

/** What a role is, apart from its id: you write these, and they serve every project. */
export const RoleInput = Schema.Struct({
  /** e.g. "Reviewer (Read-Only)". */
  name: NonBlankString,
  /** One word for tight spots such as a bot card, e.g. "Reviewer". */
  shortName: NonBlankString,
  /** What a new bot in this role is called unless you name it, e.g. "@reviewer". */
  botName: NonBlankString,
  mode: PermissionMode,
  workerSetup: WorkerSetup,
  systemPrompt: NonBlankString,
  gear: RoleGear,
});
export type RoleInput = typeof RoleInput.Type;

/** A role bots can take on, in any project. Editing it changes every bot that has it. */
export const Role = Schema.Struct({ id: RoleId, ...RoleInput.fields });
export type Role = typeof Role.Type;

/** The bot has a shared role, and acts as that role says now. */
export const BotSharedRole = Schema.TaggedStruct("Shared", { roleId: RoleId });
/** The bot has settings of its own, for it alone. */
export const BotOwnRole = Schema.TaggedStruct("Own", {
  mode: PermissionMode,
  workerSetup: WorkerSetup,
  systemPrompt: Schema.optionalKey(NonBlankString),
});
export const BotRole = Schema.Union([BotSharedRole, BotOwnRole]);
export type BotRole = typeof BotRole.Type;

/** What a bot remembers when its conversation is reset; kept short since every fresh session reads it. */
export const MAX_BOT_NOTES = 4000;
export const BotNotes = Schema.String.check(Schema.isMaxLength(MAX_BOT_NOTES));

export const BotConfig = Schema.Struct({
  id: BotId,
  projectId: ProjectId,
  name: NonBlankString,
  target: HarnessTarget,
  cwd: Schema.optionalKey(NonBlankString),
  role: BotRole,
  /** Seed for the bot's clanker face; bots made before faces were pickable use their id. */
  avatarSeed: Schema.optionalKey(NonBlankString),
  /** Written by the bot (`update_notes`) and the user alike. */
  notes: BotNotes.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
});
export type BotConfig = typeof BotConfig.Type;

/** How a bot runs, once its role is looked up. */
export interface BotSettings {
  readonly mode: PermissionMode;
  readonly workerSetup: SessionSetup;
  readonly systemPrompt: NonBlankString | undefined;
}

export const OneOffSessionOwner = Schema.TaggedStruct("OneOff", {
  title: NonBlankString,
});
export const BotSessionOwner = Schema.TaggedStruct("Bot", {
  botId: BotId,
});
export const WorkTaskSessionOwner = Schema.TaggedStruct("WorkTask", {
  botId: BotId,
  workTaskId: WorkTaskId,
});
export const ChatSessionOwner = Schema.Union([
  OneOffSessionOwner,
  BotSessionOwner,
  WorkTaskSessionOwner,
]);
export type ChatSessionOwner = typeof ChatSessionOwner.Type;

/** Where a forked conversation branched from, captured as a snapshot at fork time. */
export const ForkedFromBot = Schema.TaggedStruct("Bot", {
  sourceSessionId: ChatSessionId,
  sourceBotId: BotId,
  sourceName: NonBlankString,
  forkedAt: Schema.Finite,
});
export const ForkedFromOneOff = Schema.TaggedStruct("OneOff", {
  sourceSessionId: ChatSessionId,
  sourceName: NonBlankString,
  forkedAt: Schema.Finite,
});
export const ForkOrigin = Schema.Union([ForkedFromBot, ForkedFromOneOff]);
export type ForkOrigin = typeof ForkOrigin.Type;

/** First-class conversation/context window decoupled from bot templates. */
export const ChatSession = Schema.Struct({
  id: ChatSessionId,
  projectId: ProjectId,
  owner: ChatSessionOwner,
  target: HarnessTarget,
  cwd: NonBlankString,
  mode: PermissionMode,
  setup: SessionSetup.pipe(Schema.withDecodingDefaultKey(Effect.succeed("full"))),
  systemPrompt: Schema.optionalKey(NonBlankString),
  /** The bot's notes as this conversation last saw them; unset until its first turn. */
  notesSeen: Schema.optionalKey(BotNotes),
  contextUsage: Schema.optionalKey(ContextUsage),
  /** Present when this one-off chat was forked from another conversation. */
  forkedFrom: Schema.optionalKey(ForkOrigin),
  /** Conversation-scoped always-allow grants; cleared when the conversation resets or switches harness. */
  grants: Schema.Array(SessionGrant).pipe(
    Schema.withConstructorDefault(Effect.succeed([])),
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  /** True once the user approved a plan to leave plan mode for this conversation. */
  planApproved: DefaultFalse,
  archived: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
});
export type ChatSession = typeof ChatSession.Type;

export const ForkChatSessionInput = Schema.Struct({
  chatSessionId: ChatSessionId,
  title: Schema.optionalKey(NonBlankString),
});
export type ForkChatSessionInput = typeof ForkChatSessionInput.Type;

export const CreateChatSessionInput = Schema.Struct({
  projectId: ProjectId,
  title: NonBlankString,
  target: HarnessTarget,
  mode: PermissionMode,
  systemPrompt: Schema.optionalKey(NonBlankString),
});
export type CreateChatSessionInput = typeof CreateChatSessionInput.Type;

export const SendToChatSessionInput = Schema.Struct({
  chatSessionId: ChatSessionId,
  prompt: NonBlankString,
});
export type SendToChatSessionInput = typeof SendToChatSessionInput.Type;

/** An edit of a bot's notes, refused if they no longer read `before`. */
export const BotNotesEdit = Schema.Struct({ before: Schema.String, after: BotNotes });
export type BotNotesEdit = typeof BotNotesEdit.Type;

/** Renames a bot and picks its model; its sessions take the model from their next turn. */
export const UpdateBotInput = Schema.Struct({
  botId: BotId,
  name: NonBlankString,
  target: HarnessTarget,
  notes: Schema.optionalKey(BotNotesEdit),
});
export type UpdateBotInput = typeof UpdateBotInput.Type;

/** Renames a one-off chat and picks its model. Another harness starts a fresh context. */
export const UpdateChatSessionInput = Schema.Struct({
  chatSessionId: ChatSessionId,
  title: NonBlankString,
  target: HarnessTarget,
});
export type UpdateChatSessionInput = typeof UpdateChatSessionInput.Type;

export const ApprovalOwner = Schema.Union([
  Schema.TaggedStruct("Bot", { botId: BotId }),
  Schema.TaggedStruct("OneOff", { chatSessionId: ChatSessionId }),
]);
export type ApprovalOwner = typeof ApprovalOwner.Type;

export const PendingApprovalRequest = Schema.Struct({
  /** Legacy persisted approval rows had no `_tag` and decode as `"Approval"`. */
  _tag: Schema.tag("Approval").pipe(Schema.withDecodingDefaultKey(Effect.succeed("Approval"))),
  id: ApprovalId,
  taskId: TaskId,
  owner: ApprovalOwner,
  toolName: NonBlankString,
  input: Schema.Unknown,
  alwaysAllow: Schema.optionalKey(AlwaysAllowOffer),
  takesDenyReason: DefaultFalse,
});
export type PendingApprovalRequest = typeof PendingApprovalRequest.Type;

export const PendingQuestionRequest = Schema.TaggedStruct("Question", {
  id: ApprovalId,
  taskId: TaskId,
  owner: ApprovalOwner,
  questions: Schema.NonEmptyArray(QuestionItem),
});
export type PendingQuestionRequest = typeof PendingQuestionRequest.Type;

export const PendingPlanRequest = Schema.TaggedStruct("Plan", {
  id: ApprovalId,
  taskId: TaskId,
  owner: ApprovalOwner,
  plan: NonBlankString,
  canApprove: Schema.Boolean,
});
export type PendingPlanRequest = typeof PendingPlanRequest.Type;

/** Discriminated union of every pending user interaction on a running task. */
export const PendingRequest = Schema.Union([
  PendingQuestionRequest,
  PendingPlanRequest,
  PendingApprovalRequest,
]);
export type PendingRequest = typeof PendingRequest.Type;

export const TaskBotOwner = Schema.TaggedStruct("Bot", {
  botId: BotId,
  /** Orchestrator session this run executed in; omitted only for pre-session legacy rows. */
  chatSessionId: Schema.optionalKey(ChatSessionId),
});
export const TaskOneOffOwner = Schema.TaggedStruct("OneOff", {
  chatSessionId: ChatSessionId,
});
export const TaskOwner = Schema.Union([TaskBotOwner, TaskOneOffOwner]);
export type TaskOwner = typeof TaskOwner.Type;

export const TaskRunning = Schema.TaggedStruct("Running", {
  prompt: NonBlankString,
  sessionId: Schema.optionalKey(SessionId),
});

export const TaskWaitingApproval = Schema.TaggedStruct("WaitingApproval", {
  prompt: NonBlankString,
  approvals: Schema.NonEmptyArray(PendingRequest),
  sessionId: Schema.optionalKey(SessionId),
});

export const TaskDone = Schema.TaggedStruct("Done", {
  prompt: NonBlankString,
  output: Schema.String,
  /** Where the final answer starts in `output`: the text after the last tool call. */
  answerStart: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  sessionId: SessionId,
  costUsd: Schema.optionalKey(Schema.Finite),
});

export const TaskFailed = Schema.TaggedStruct("Failed", {
  prompt: NonBlankString,
  error: Schema.String,
  output: Schema.String,
  sessionId: Schema.optionalKey(SessionId),
});

export const TaskCancelled = Schema.TaggedStruct("Cancelled", {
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

/** Max stored characters for a tool call's formatted input. */
export const MAX_TOOL_INPUT_CHARS = 8_000;
/** Max stored characters for a tool call's result detail or error. */
export const MAX_TOOL_RESULT_CHARS = 16_000;

export const ClippedText = Schema.Struct({
  text: Schema.String,
  clipped: Schema.Boolean,
});
export type ClippedText = typeof ClippedText.Type;

export const clipText = (text: string, max: number): ClippedText =>
  text.length > max ? { text: text.slice(0, max), clipped: true } : { text, clipped: false };

export const formatToolInput = (input: unknown): ClippedText => {
  let raw: string;
  if (Predicate.isString(input)) {
    raw = input;
  } else if (Predicate.isUndefined(input)) {
    raw = "";
  } else {
    try {
      raw = JSON.stringify(input, null, 2) ?? String(input);
    } catch {
      raw = String(input);
    }
  }
  return clipText(raw, MAX_TOOL_INPUT_CHARS);
};

export const ToolCallRunning = Schema.TaggedStruct("Running", {});
export const ToolCallSucceeded = Schema.TaggedStruct("Succeeded", {
  detail: Schema.optionalKey(ClippedText),
});
export const ToolCallFailed = Schema.TaggedStruct("Failed", {
  error: ClippedText,
});
export const ToolCallInterrupted = Schema.TaggedStruct("Interrupted", {});

export const ToolCallFinishedOutcome = Schema.Union([
  ToolCallSucceeded,
  ToolCallFailed,
  ToolCallInterrupted,
]);
export type ToolCallFinishedOutcome = typeof ToolCallFinishedOutcome.Type;

export const ToolCallOutcome = Schema.Union([
  ToolCallRunning,
  ToolCallSucceeded,
  ToolCallFailed,
  ToolCallInterrupted,
]);
export type ToolCallOutcome = typeof ToolCallOutcome.Type;

export const ToolCallTrace = Schema.Struct({
  toolCallId: ToolCallId,
  name: Schema.NonEmptyString,
  input: ClippedText,
  outcome: ToolCallOutcome,
});
export type ToolCallTrace = typeof ToolCallTrace.Type;

/** Marks a turn copied into a fork from its source conversation at fork time. */
export const InheritedTurnOrigin = Schema.Struct({
  sourceTaskId: TaskId,
  sourceSessionId: ChatSessionId,
  sourceName: NonBlankString,
});
export type InheritedTurnOrigin = typeof InheritedTurnOrigin.Type;

export const TaskRecord = Schema.Struct({
  id: TaskId,
  owner: TaskOwner,
  state: TaskState,
  /** Number of tool calls recorded for this run; set once the run ends. */
  toolCount: Schema.optionalKey(Schema.Int),
  /** Set on turns copied into a fork from its source conversation. */
  inheritedFrom: Schema.optionalKey(InheritedTurnOrigin),
});
export type TaskRecord = typeof TaskRecord.Type;

export const ForkChatSessionResult = Schema.Struct({
  session: ChatSession,
  copiedTasks: Schema.Array(TaskRecord),
});
export type ForkChatSessionResult = typeof ForkChatSessionResult.Type;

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
  input: ClippedText,
});

export const TaskToolFinished = Schema.TaggedStruct("TaskToolFinished", {
  taskId: TaskId,
  toolCallId: ToolCallId,
  outcome: ToolCallFinishedOutcome,
});

export const TaskSubagentUpdated = Schema.TaggedStruct("TaskSubagentUpdated", {
  taskId: TaskId,
  subagent: Subagent,
});

export const ApprovalRequested = Schema.TaggedStruct("ApprovalRequested", {
  approval: PendingRequest,
});

export const ApprovalResolved = Schema.TaggedStruct("ApprovalResolved", {
  approvalId: ApprovalId,
  response: UserResponse,
});

export const WorkTaskUpdated = Schema.TaggedStruct("WorkTaskUpdated", {
  workTask: WorkTask,
});

export const ChatSessionUpdated = Schema.TaggedStruct("ChatSessionUpdated", {
  session: ChatSession,
});

export const BotSaved = Schema.TaggedStruct("BotSaved", { bot: BotConfig });
export const RoleSaved = Schema.TaggedStruct("RoleSaved", { role: Role });
export const RoleRemoved = Schema.TaggedStruct("RoleRemoved", { roleId: RoleId });
export const RateLimitObserved = Schema.TaggedStruct("RateLimitObserved", {
  harness: UsageHarnessId,
  window: UsageWindow,
  observedAt: Schema.Finite,
});

export const OrchestratorEvent = Schema.Union([
  TaskUpdated,
  BotSaved,
  RoleSaved,
  RoleRemoved,
  RateLimitObserved,
  WorkTaskUpdated,
  ChatSessionUpdated,
  TaskTextDelta,
  TaskToolStarted,
  TaskToolFinished,
  TaskSubagentUpdated,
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

export class RoleNotFound extends Schema.TaggedError<RoleNotFound>()("RoleNotFound", {
  roleId: RoleId,
}) {}

/** Bots still have the role, so it stays. */
export class RoleInUse extends Schema.TaggedError<RoleInUse>()("RoleInUse", {
  roleId: RoleId,
  botIds: Schema.NonEmptyArray(BotId),
}) {}

export class BotBusy extends Schema.TaggedError<BotBusy>()("BotBusy", {
  botId: BotId,
  activeTaskId: TaskId,
}) {}

/** Someone else changed the bot's notes since the caller last read them. */
export class BotNotesChanged extends Schema.TaggedError<BotNotesChanged>()("BotNotesChanged", {
  botId: BotId,
  current: BotNotes,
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

export class InvalidApprovalResponse extends Schema.TaggedError<InvalidApprovalResponse>()(
  "InvalidApprovalResponse",
  {
    approvalId: ApprovalId,
    message: Schema.String,
  },
) {}

export class ChatSessionNotFound extends Schema.TaggedError<ChatSessionNotFound>()(
  "ChatSessionNotFound",
  { chatSessionId: ChatSessionId },
) {}

export class ChatSessionBusy extends Schema.TaggedError<ChatSessionBusy>()("ChatSessionBusy", {
  chatSessionId: ChatSessionId,
  activeTaskId: TaskId,
}) {}

export class ChatSessionArchived extends Schema.TaggedError<ChatSessionArchived>()(
  "ChatSessionArchived",
  { chatSessionId: ChatSessionId },
) {}

/** Only a one-off chat is renamed or deleted on its own; a bot's sessions go with the bot. */
export class ChatSessionNotOneOff extends Schema.TaggedError<ChatSessionNotOneOff>()(
  "ChatSessionNotOneOff",
  { chatSessionId: ChatSessionId },
) {}

export const ForkRejectionReason = Schema.Literals(["worker_session", "no_harness_session"]);
export type ForkRejectionReason = typeof ForkRejectionReason.Type;

/** The conversation cannot be forked (e.g., worker session or no harness session yet). */
export class ChatSessionNotForkable extends Schema.TaggedError<ChatSessionNotForkable>()(
  "ChatSessionNotForkable",
  {
    chatSessionId: ChatSessionId,
    reason: ForkRejectionReason,
  },
) {}

/** Native harness forking failed before the fork was created. */
export class ForkFailed extends Schema.TaggedError<ForkFailed>()("ForkFailed", {
  chatSessionId: ChatSessionId,
  message: Schema.String,
}) {}

export class AutoTurnLimitReached extends Schema.TaggedError<AutoTurnLimitReached>()(
  "AutoTurnLimitReached",
  { botId: BotId, limit: Schema.Int },
) {}

export class OrchestratorError extends Schema.TaggedError<OrchestratorError>()(
  "OrchestratorError",
  {
    reason: Schema.Union([
      ProjectNotFound,
      DuplicateProject,
      BotNotFound,
      DuplicateBot,
      RoleNotFound,
      RoleInUse,
      BotBusy,
      BotNotesChanged,
      TaskNotFound,
      WorkTaskNotFound,
      WorkTaskBusy,
      ApprovalNotFound,
      InvalidApprovalResponse,
      ChatSessionNotFound,
      ChatSessionBusy,
      ChatSessionArchived,
      ChatSessionNotOneOff,
      ChatSessionNotForkable,
      ForkFailed,
      AutoTurnLimitReached,
    ]),
  },
) {}
