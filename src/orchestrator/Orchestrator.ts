import {
  Array as Arr,
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberMap,
  FiberSet,
  Layer,
  Match,
  Option,
  Predicate,
  PubSub,
  Ref,
  Schema,
  Semaphore,
  Stream,
  Struct,
} from "effect";
import { HarnessAdapter, type UserRequestHandler } from "../harness/HarnessAdapter.ts";
import { HarnessInfo } from "../harness/HarnessInfo.ts";
import {
  buildForkedChatSession,
  buildForkRequest,
  copyTaskForFork,
  defaultForkTitle,
  withTargetSessionId,
  type ForkableSessionOwner,
} from "./forking.ts";
import { settingsOfRole } from "./roles.ts";
import {
  ORCHESTRATOR_MCP_SERVER_NAME,
  ORCHESTRATOR_MCP_TOOLS,
  RUN_ID_HEADER,
} from "../mcp/names.ts";
import {
  ClaudeTarget,
  DEFAULT_THINKING_LEVEL,
  GeminiTarget,
  OpenCodeTarget,
  NonBlankString,
  type HarnessError,
  type HarnessEvent,
  type HarnessTarget,
  type McpServerSpec,
  type SessionId,
  type SessionSetup,
  type ToolCallId,
  type TurnRequest,
} from "../harness/schema.ts";
import {
  mergeSessionGrants,
  type HarnessPrompt,
  type UserResponse,
} from "../harness/userRequests.ts";
import {
  ApprovalId,
  ApprovalNotFound,
  ApprovalOwner,
  ApprovalRequested,
  ApprovalResolved,
  AutoTurnLimitReached,
  BotBusy,
  BotNotesChanged,
  BotSaved,
  MAX_BOT_NOTES,
  MAX_TOOL_RESULT_CHARS,
  BotMessageDelivered,
  BotMessageQueued,
  BotNotFound,
  BotSessionOwner,
  ChatSession,
  ChatSessionArchived,
  ChatSessionBusy,
  ChatSessionId,
  ChatSessionNotFound,
  ChatSessionNotForkable,
  ChatSessionNotOneOff,
  ChatSessionUpdated,
  BotConfig,
  DuplicateBot,
  DuplicateProject,
  ForkFailed,
  ForkChatSessionResult,
  InvalidApprovalResponse,
  Role,
  RoleId,
  RoleInput,
  RoleInUse,
  RoleNotFound,
  RoleRemoved,
  RoleSaved,
  LocalTaskSource,
  OneOffSessionOwner,
  OrchestratorError,
  PendingApprovalRequest,
  PendingPlanRequest,
  PendingQuestionRequest,
  ProjectNotFound,
  RateLimitObserved,
  TaskBotOwner,
  TaskCancelled,
  TaskDone,
  TaskFailed,
  TaskId,
  TaskNotFound,
  TaskOneOffOwner,
  TaskRecord,
  TaskRunning,
  TaskTextDelta,
  TaskSubagentUpdated,
  TaskToolFinished,
  TaskToolStarted,
  TaskUpdated,
  TaskWaitingApproval,
  ToolCallFailed,
  ToolCallInterrupted,
  ToolCallRunning,
  ToolCallSucceeded,
  ToolCallTrace,
  SystemActor,
  WorkTask,
  WorkTaskBusy,
  WorkTaskCreatedActivity,
  WorkTaskDispatchedActivity,
  WorkTaskId,
  WorkTaskNotFound,
  WorkTaskNoteActivity,
  WorkTaskSessionOwner,
  WorkTaskStatusChangedActivity,
  WorkTaskUpdated,
  BotActor,
  clipText,
  formatToolInput,
  type BotMessageDelivery,
  type BotSettings,
  type ChatSessionOwner,
  type CreateChatSessionInput,
  type ForkChatSessionInput,
  type PendingRequest,
  type ToolCallFinishedOutcome,
  type WorkTaskActivity,
  type WorkTaskActor,
  type BotId,
  type CreateWorkTaskInput,
  type DelegateTaskInput,
  type DispatchWorkTaskInput,
  type SessionChoice,
  type OrchestratorEvent,
  type ProjectConfig,
  type ProjectId,
  type SendBotMessageInput,
  type SendToChatSessionInput,
  type TaskOwner,
  type TaskState,
  type BotNotesEdit,
  type UpdateBotInput,
  type UpdateChatSessionInput,
  type UpdateWorkTaskInput,
} from "./schema.ts";
import { OrchestratorStore } from "./Store.ts";

export type { DelegateTaskInput };

const decodeNonBlank = Schema.decodeUnknownEffect(NonBlankString);

const buildWorkTaskPrompt = (workTask: WorkTask, note: string | undefined): string => {
  const sections = [
    `[Assigned Work Task: ${workTask.id}]`,
    `Title: ${workTask.title}`,
    `Current Status: ${workTask.status}`,
  ];
  if (workTask.description.trim().length > 0) {
    sections.push(`Description:\n${workTask.description.trim()}`);
  }
  if (workTask.details.trim().length > 0) {
    sections.push(`Prior Notes:\n${workTask.details.trim()}`);
  }
  if (Predicate.isNotUndefined(note) && note.trim().length > 0) {
    sections.push(`Delegation Note:\n${note.trim()}`);
  }
  sections.push(
    [
      `Instructions:`,
      `- Your final reply is saved as the report on "${workTask.id}" and returned to whoever assigned it, so make it complete and self-contained. If you hand this task to another bot, its answer becomes the report instead; to replace that, write \`details\` with \`update_work_task\`.`,
      `- The task moves to "in_review" when you finish. Only if another status fits better ("done", or "blocked" with a note saying why), set it with \`update_work_task\` (MCP server "${ORCHESTRATOR_MCP_SERVER_NAME}"). That tool never changes the project, so it is fine in plan (read-only) mode.`,
      `- If you need an answer from the user or the delegating bot to proceed, set the task to "blocked" with \`update_work_task\` and end your reply with the question.`,
    ].join("\n"),
  );
  return sections.join("\n\n");
};

/**
 * What a turn starts with if its conversation hasn't seen the bot's notes as they
 * are now. Sent with the message, as changing the system prompt mid-conversation
 * would make the harness reprocess all of it.
 */
const withNotes = (prompt: string, notes: string, seen: string | undefined): string =>
  [
    Predicate.isUndefined(seen) ? "[Your Notes]" : "[Your Notes, changed since you last saw them]",
    `These outlive this conversation; you and the user both edit them. When you learn something worth knowing next time (a preference, a convention, a decision, work left open), save it with \`update_notes\` (MCP server "${ORCHESTRATOR_MCP_SERVER_NAME}"). That replaces the whole text, up to ${MAX_BOT_NOTES} characters, never changes the project, and is fine in plan (read-only) mode.`,
    notes.trim().length > 0 ? notes.trim() : "(empty)",
    `[Message]\n${prompt}`,
  ].join("\n\n");

/**
 * Pure application of a progress report to a work task, appending activity
 * entries for a status change and a note. Project, source and assignee never
 * change here; only dispatch assigns a bot.
 */
const applyWorkTaskUpdate = (
  existing: WorkTask,
  input: UpdateWorkTaskInput,
  actor: WorkTaskActor,
  now: number,
): WorkTask => {
  const nextStatus = input.status ?? existing.status;
  const appended: Array<WorkTaskActivity> = [];
  if (nextStatus !== existing.status) {
    appended.push(
      WorkTaskStatusChangedActivity.make({ at: now, actor, from: existing.status, to: nextStatus }),
    );
  }
  if (Predicate.isNotUndefined(input.note)) {
    appended.push(WorkTaskNoteActivity.make({ at: now, actor, text: input.note }));
  }
  return WorkTask.make({
    ...existing,
    status: nextStatus,
    details: input.details ?? existing.details,
    activity: [...existing.activity, ...appended],
    updatedAt: now,
  });
};

/** Assigns `botId`, moves the task to `in_progress`, logs any note, and logs the `Dispatched` run, atomically. */
const applyDispatch = (
  existing: WorkTask,
  botId: BotId,
  runId: TaskId,
  actor: WorkTaskActor,
  now: number,
  note?: NonBlankString,
): WorkTask => {
  const dispatched = WorkTaskDispatchedActivity.make({ at: now, actor, botId, runId });
  const statusChange =
    existing.status === "in_progress"
      ? []
      : [
          WorkTaskStatusChangedActivity.make({
            at: now,
            actor,
            from: existing.status,
            to: "in_progress",
          }),
        ];
  const noteEntry = Predicate.isNotUndefined(note)
    ? [WorkTaskNoteActivity.make({ at: now, actor, text: note })]
    : [];
  return WorkTask.make({
    ...existing,
    status: "in_progress",
    assignedBotId: botId,
    activity: [...existing.activity, ...noteEntry, ...statusChange, dispatched],
    updatedAt: now,
  });
};

/** The run currently responsible for a task: the latest `Dispatched` entry. */
const latestDispatch = (workTask: WorkTask) =>
  Arr.findLast(
    workTask.activity,
    (entry): entry is typeof WorkTaskDispatchedActivity.Type => entry._tag === "Dispatched",
  );

/**
 * Closes out a task whose current run just ended: the final answer becomes the
 * report unless the bot wrote one itself, and a task still `in_progress` moves on.
 */
const settleAfterRun = (
  workTask: WorkTask,
  runId: TaskId,
  outcome: TaskState,
  botWroteReport: boolean,
  now: number,
): Option.Option<WorkTask> => {
  const latest = latestDispatch(workTask);
  if (Option.isNone(latest) || latest.value.runId !== runId) return Option.none();
  const system = SystemActor.make({});
  const inProgress = workTask.status === "in_progress";
  const blocked = (note: string) =>
    inProgress
      ? Option.some(
          applyWorkTaskUpdate(workTask, { id: workTask.id, status: "blocked", note }, system, now),
        )
      : Option.none<WorkTask>();
  return Match.type<TaskState>().pipe(
    Match.tags({
      Done: (s) => {
        const answer = finalAnswer(s);
        const details = botWroteReport || answer.length === 0 ? workTask.details : answer;
        if (!inProgress) {
          return details === workTask.details
            ? Option.none<WorkTask>()
            : Option.some(applyWorkTaskUpdate(workTask, { id: workTask.id, details }, system, now));
        }
        const update = { id: workTask.id, status: "in_review" as const, details };
        return Option.some(
          applyWorkTaskUpdate(
            workTask,
            botWroteReport || answer.length > 0
              ? update
              : { ...update, note: `Run ${runId} finished without an answer.` },
            system,
            now,
          ),
        );
      },
      Failed: (s) => blocked(`Run ${runId} failed: ${s.error}`),
      Cancelled: () => blocked(`Run ${runId} was cancelled.`),
    }),
    Match.orElse(() => Option.none<WorkTask>()),
  )(outcome);
};

const withoutSessionId = (target: HarnessTarget): HarnessTarget =>
  Match.type<HarnessTarget>().pipe(
    Match.tagsExhaustive({
      Claude: (t) => ClaudeTarget.make(Struct.omit(t, ["sessionId"])),
      Gemini: (t) => GeminiTarget.make(Struct.omit(t, ["sessionId"])),
      OpenCode: (t) => OpenCodeTarget.make(Struct.omit(t, ["sessionId"])),
    }),
  )(target);

/**
 * A session moved to the `wanted` model or thinking level: on the same harness it keeps its
 * conversation, on another it starts afresh. Unchanged, it's `current` itself.
 */
const retarget = (current: HarnessTarget, wanted: HarnessTarget): HarnessTarget => {
  const currentThinking = current.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
  const wantedThinking = wanted.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
  if (
    current._tag === wanted._tag &&
    current.model === wanted.model &&
    currentThinking === wantedThinking
  ) {
    return current;
  }
  return current._tag === wanted._tag && Predicate.isNotUndefined(current.sessionId)
    ? withTargetSessionId(wanted, current.sessionId)
    : withoutSessionId(wanted);
};

/** Whether moving to `next` starts a new harness conversation, which drops grants and an approved plan. */
const losesHarnessSession = (current: HarnessTarget, next: HarnessTarget): boolean =>
  current._tag !== next._tag ||
  (Predicate.isUndefined(next.sessionId) && Predicate.isNotUndefined(current.sessionId));

const botIdOfOwner = (owner: ChatSessionOwner): BotId | undefined =>
  Match.type<ChatSessionOwner>().pipe(
    Match.tagsExhaustive({
      OneOff: () => undefined,
      Bot: (o) => o.botId,
      WorkTask: (o) => o.botId,
    }),
  )(owner);

const orchestratorMcpServer = (url: NonBlankString, runId: TaskId): McpServerSpec => ({
  name: ORCHESTRATOR_MCP_SERVER_NAME,
  url,
  headers: { [RUN_ID_HEADER]: runId },
  trustedTools: [...ORCHESTRATOR_MCP_TOOLS],
});

/** A worker loads what its role says; a conversation you hold gets your whole setup. */
const setupFor = (owner: ChatSessionOwner, settings: BotSettings): SessionSetup =>
  owner._tag === "WorkTask" ? settings.workerSetup : "full";

/** Plan approval can leave plan mode only for one-off chats and bots with their own settings. */
const canSessionApprovePlan = (session: ChatSession, bot: BotConfig | undefined): boolean =>
  session.owner._tag === "OneOff" || (Predicate.isNotUndefined(bot) && bot.role._tag === "Own");

const buildTurnRequest = (
  session: ChatSession,
  prompt: NonBlankString,
  mcpServers: ReadonlyArray<McpServerSpec>,
  allowPlanApproval: boolean,
): TurnRequest => {
  const grants = session.mode === "plan" ? [] : session.grants;
  return Predicate.isNotUndefined(session.systemPrompt)
    ? {
        target: session.target,
        prompt,
        cwd: session.cwd,
        mode: session.mode,
        setup: session.setup,
        mcpServers,
        grants,
        allowPlanApproval,
        systemPrompt: session.systemPrompt,
      }
    : {
        target: session.target,
        prompt,
        cwd: session.cwd,
        mode: session.mode,
        setup: session.setup,
        mcpServers,
        grants,
        allowPlanApproval,
      };
};

/**
 * Base URL of the orchestrator's own MCP endpoint, attached to every run so
 * bots can report on and delegate work tasks. Unset (the default, e.g. in
 * tests) means runs get no MCP server.
 */
export const OrchestratorMcpUrl = Context.Reference<NonBlankString | undefined>(
  "clankerscode/orchestrator/OrchestratorMcpUrl",
  { defaultValue: () => undefined },
);

/** Maximum consecutive automated inbox turns per bot without human input (loop safeguard). */
export const MaxAutoBotTurns = Context.Reference<number>(
  "clankerscode/orchestrator/MaxAutoBotTurns",
  { defaultValue: () => 10 },
);

/**
 * How long a bot's `delegateAndWait` holds its turn open before the result goes
 * to its inbox instead. Must stay below what every harness allows a tool call:
 * Antigravity gives up after 3 minutes, and offers no setting for it.
 */
export const MaxDelegationWait = Context.Reference<Duration.Duration>(
  "clankerscode/orchestrator/MaxDelegationWait",
  { defaultValue: () => Duration.seconds(150) },
);

interface DelegationResult {
  readonly outcome: "Done" | "Failed" | "Cancelled";
  readonly summary: string;
}

/** What a waiting bot gets back. `StillRunning` results arrive in its inbox later. */
export type DelegationReply =
  | ({ readonly _tag: "Finished"; readonly workTask: WorkTask } & DelegationResult)
  | { readonly _tag: "StillRunning"; readonly workTask: WorkTask };

interface DelegationCallback {
  readonly callerBotId: BotId;
  readonly callerChatSessionId: ChatSessionId | undefined;
  readonly workTaskId: WorkTaskId;
  /** Set while the caller's turn is still waiting; without it the result goes to the inbox. */
  readonly waiter: Deferred.Deferred<DelegationResult> | undefined;
}

type BotInboxItem =
  | {
      readonly _tag: "DelegationCompleted";
      readonly fromBotId: BotId;
      readonly workTaskId: WorkTaskId;
      readonly runId: TaskId;
      readonly targetSessionId: ChatSessionId | undefined;
      readonly outcome: "Done" | "Failed" | "Cancelled";
      readonly summary: string;
    }
  | {
      readonly _tag: "PeerMessage";
      readonly fromBotId: BotId;
      readonly text: NonBlankString;
      readonly workTaskId: WorkTaskId | undefined;
    };

type TerminalTaskState = typeof TaskDone.Type | typeof TaskFailed.Type | typeof TaskCancelled.Type;

const isTerminalTaskState = (state: TaskState): state is TerminalTaskState =>
  state._tag === "Done" || state._tag === "Failed" || state._tag === "Cancelled";

const formatInboxPrompt = (
  items: ReadonlyArray<BotInboxItem>,
  bots: ReadonlyMap<BotId, BotConfig>,
): string => {
  const botLabel = (id: BotId) => {
    const bot = bots.get(id);
    return Predicate.isNotUndefined(bot) ? `${bot.name} (${id})` : id;
  };
  const lines = items.map((item) =>
    Match.type<BotInboxItem>().pipe(
      Match.tagsExhaustive({
        DelegationCompleted: (d) =>
          `- [Delegation ${d.outcome}] ${botLabel(d.fromBotId)} finished ${d.workTaskId} (run ${d.runId}): ${clip(d.summary, MAX_INBOX_SUMMARY)} Call get_work_task("${d.workTaskId}") if you need full details.`,
        PeerMessage: (m) =>
          Predicate.isNotUndefined(m.workTaskId)
            ? `- [Message from ${botLabel(m.fromBotId)} on ${m.workTaskId}] ${m.text}`
            : `- [Message from ${botLabel(m.fromBotId)}] ${m.text}`,
      }),
    )(item),
  );
  return `[Bot Inbox — ${items.length} update${items.length === 1 ? "" : "s"}]\n${lines.join("\n")}`;
};

const summarizeDelegationOutcome = (
  state: TerminalTaskState,
  runId: TaskId,
  workTask: WorkTask | undefined,
): DelegationResult => {
  const statusTag = Predicate.isNotUndefined(workTask) ? `[${workTask.status}] ` : "";
  // Only consider notes posted after this run's Dispatched entry so stale notes never leak.
  const latestNote = Predicate.isNotUndefined(workTask)
    ? (() => {
        const dispatchIdx = Arr.findLastIndex(
          workTask.activity,
          (e) => e._tag === "Dispatched" && e.runId === runId,
        );
        const sinceDispatch = Option.isSome(dispatchIdx)
          ? workTask.activity.slice(dispatchIdx.value + 1)
          : [];
        return Arr.findLast(
          sinceDispatch,
          (e): e is typeof WorkTaskNoteActivity.Type =>
            e._tag === "Note" && e.actor._tag !== "System",
        );
      })()
    : Option.none<typeof WorkTaskNoteActivity.Type>();
  const noteText = Option.isSome(latestNote) ? latestNote.value.text : undefined;
  return Match.type<TerminalTaskState>().pipe(
    Match.tagsExhaustive({
      Done: (s) => ({
        outcome: "Done" as const,
        summary: `${statusTag}${finalAnswer(s) || (noteText ?? "Completed.")}`,
      }),
      Failed: (s) => ({
        outcome: "Failed" as const,
        summary: `${statusTag}Failed: ${s.error}`,
      }),
      Cancelled: () => ({
        outcome: "Cancelled" as const,
        summary: `${statusTag}Cancelled.`,
      }),
    }),
  )(state);
};

const formatFailureCause = (cause: Cause.Cause<HarnessError>): string => {
  const errOpt = Cause.findErrorOption(cause);
  if (Option.isSome(errOpt)) {
    return errOpt.value.reason.message;
  }
  const defect = Cause.squash(cause);
  return Predicate.isError(defect) ? defect.message : String(defect);
};

const makeRunningState = (prompt: NonBlankString, session: Option.Option<SessionId>) =>
  Option.isSome(session)
    ? TaskRunning.make({ prompt, sessionId: session.value })
    : TaskRunning.make({ prompt });

const makeWaitingOrRunningState = (
  prompt: NonBlankString,
  pendingRequests: ReadonlyArray<PendingRequest>,
  session: Option.Option<SessionId>,
): TaskState => {
  const [first, ...rest] = pendingRequests;
  if (Predicate.isUndefined(first)) {
    return makeRunningState(prompt, session);
  }
  const approvals: [PendingRequest, ...Array<PendingRequest>] = [first, ...rest];
  return Option.isSome(session)
    ? TaskWaitingApproval.make({ prompt, approvals, sessionId: session.value })
    : TaskWaitingApproval.make({ prompt, approvals });
};

const makeFailedState = (
  prompt: NonBlankString,
  error: string,
  output: string,
  session: Option.Option<SessionId>,
) =>
  Option.isSome(session)
    ? TaskFailed.make({ prompt, error, output, sessionId: session.value })
    : TaskFailed.make({ prompt, error, output });

const makeCancelledState = (
  prompt: NonBlankString,
  output: string,
  session: Option.Option<SessionId>,
) =>
  Option.isSome(session)
    ? TaskCancelled.make({ prompt, output, sessionId: session.value })
    : TaskCancelled.make({ prompt, output });

const MAX_INBOX_SUMMARY = 4000;

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}… (cut short)` : text;

/** A run's text so far, and where the text after its last tool call starts. */
interface Reply {
  readonly output: string;
  readonly answerStart: number;
  readonly toolSinceText: boolean;
}

const appendText = (reply: Reply, text: string): Reply => {
  const startsAnswer = reply.toolSinceText && text.trim().length > 0;
  return {
    output: `${reply.output}${text}`,
    answerStart: startsAnswer ? reply.output.length : reply.answerStart,
    toolSinceText: reply.toolSinceText && !startsAnswer,
  };
};

const finalAnswer = (state: typeof TaskDone.Type): string =>
  state.output.slice(state.answerStart).trim();

const makeDoneState = (
  prompt: NonBlankString,
  { output, answerStart }: Reply,
  sessionId: SessionId,
  costUsd: number | undefined,
) =>
  Predicate.isNotUndefined(costUsd)
    ? TaskDone.make({ prompt, output, answerStart, sessionId, costUsd })
    : TaskDone.make({ prompt, output, answerStart, sessionId });

const taskOwnerForSession = (session: ChatSession): TaskOwner =>
  Match.type<ChatSessionOwner>().pipe(
    Match.tagsExhaustive({
      OneOff: () => TaskOneOffOwner.make({ chatSessionId: session.id }),
      Bot: ({ botId }) => TaskBotOwner.make({ botId, chatSessionId: session.id }),
      WorkTask: ({ botId }) => TaskBotOwner.make({ botId, chatSessionId: session.id }),
    }),
  )(session.owner);

/**
 * Core cross-harness task & approval orchestrator backed by `Ref`, `PubSub`, and `FiberMap`.
 */
export class Orchestrator extends Context.Service<
  Orchestrator,
  {
    readonly registerProject: (project: ProjectConfig) => Effect.Effect<void, OrchestratorError>;
    readonly listProjects: () => Effect.Effect<ReadonlyArray<ProjectConfig>>;
    readonly registerBot: (bot: BotConfig) => Effect.Effect<void, OrchestratorError>;
    readonly listBots: () => Effect.Effect<ReadonlyArray<BotConfig>>;
    readonly listRoles: () => Effect.Effect<ReadonlyArray<Role>>;
    readonly createRole: (input: RoleInput) => Effect.Effect<Role>;
    /** Every bot with the role acts on the change from its next run. */
    readonly updateRole: (role: Role) => Effect.Effect<void, OrchestratorError>;
    /** Refused while bots have the role. */
    readonly removeRole: (roleId: RoleId) => Effect.Effect<void, OrchestratorError>;
    readonly listChatSessions: () => Effect.Effect<ReadonlyArray<ChatSession>>;
    readonly getChatSession: (id: ChatSessionId) => Effect.Effect<ChatSession, OrchestratorError>;
    readonly createChatSession: (
      input: CreateChatSessionInput,
    ) => Effect.Effect<ChatSession, OrchestratorError>;
    readonly forkChatSession: (
      input: ForkChatSessionInput,
    ) => Effect.Effect<ForkChatSessionResult, OrchestratorError>;
    readonly sendToChatSession: (
      input: SendToChatSessionInput,
    ) => Effect.Effect<TaskId, OrchestratorError>;
    readonly archiveChatSession: (
      id: ChatSessionId,
    ) => Effect.Effect<ChatSession, OrchestratorError>;
    readonly resetBotSession: (botId: BotId) => Effect.Effect<void, OrchestratorError>;
    /** Its sessions take the new model from their next turn. */
    readonly updateBot: (input: UpdateBotInput) => Effect.Effect<BotConfig, OrchestratorError>;
    /**
     * Replaces the notes of the bot running `runId`. If they changed since its
     * conversation saw them, fails with the current text, which then counts as seen.
     */
    readonly updateNotes: (runId: TaskId, notes: string) => Effect.Effect<void, OrchestratorError>;
    /** Removes the bot with its sessions and runs, and unassigns its tasks. Refused mid-turn. */
    readonly removeBot: (botId: BotId) => Effect.Effect<void, OrchestratorError>;
    /** One-off chats only. */
    readonly updateChatSession: (
      input: UpdateChatSessionInput,
    ) => Effect.Effect<ChatSession, OrchestratorError>;
    /** Removes a one-off chat with its runs. Refused mid-turn. */
    readonly deleteChatSession: (id: ChatSessionId) => Effect.Effect<void, OrchestratorError>;
    readonly createWorkTask: (
      input: CreateWorkTaskInput,
      actor: WorkTaskActor,
    ) => Effect.Effect<WorkTask, OrchestratorError>;
    readonly updateWorkTask: (
      input: UpdateWorkTaskInput,
      actor: WorkTaskActor,
    ) => Effect.Effect<WorkTask, OrchestratorError>;
    readonly getWorkTask: (id: WorkTaskId) => Effect.Effect<WorkTask, OrchestratorError>;
    readonly listWorkTasks: () => Effect.Effect<ReadonlyArray<WorkTask>>;
    /**
     * Starts a run of `botId` on the work task, then assigns the task, moves it
     * to `in_progress` and logs a `Dispatched` entry. If the run cannot start
     * (`BotBusy`, or `WorkTaskBusy` while another bot's run is still on the
     * task), the task is left untouched. A bot may hand off a task it is
     * itself working on.
     */
    readonly dispatchWorkTask: (
      input: DispatchWorkTaskInput,
      actor: WorkTaskActor,
    ) => Effect.Effect<{ readonly workTask: WorkTask; readonly taskId: TaskId }, OrchestratorError>;
    /**
     * `dispatchWorkTask` on behalf of a bot that keeps its turn open for the
     * result. After `MaxDelegationWait`, or if the wait is interrupted, the
     * result goes to the bot's inbox instead; the run itself carries on.
     */
    readonly delegateAndWait: (
      input: DispatchWorkTaskInput,
      callerBotId: BotId,
    ) => Effect.Effect<DelegationReply, OrchestratorError>;
    readonly getBot: (botId: BotId) => Effect.Effect<BotConfig, OrchestratorError>;
    readonly delegateTask: (input: DelegateTaskInput) => Effect.Effect<TaskId, OrchestratorError>;
    readonly sendBotMessage: (
      input: SendBotMessageInput,
    ) => Effect.Effect<BotMessageDelivery, OrchestratorError>;
    readonly getTask: (taskId: TaskId) => Effect.Effect<TaskRecord, OrchestratorError>;
    readonly getTaskTrace: (
      taskId: TaskId,
    ) => Effect.Effect<ReadonlyArray<ToolCallTrace>, OrchestratorError>;
    readonly listTasks: () => Effect.Effect<ReadonlyArray<TaskRecord>>;
    readonly waitTask: (taskId: TaskId) => Effect.Effect<TaskRecord, OrchestratorError>;
    readonly cancelTask: (taskId: TaskId) => Effect.Effect<void, OrchestratorError>;
    readonly resolveApproval: (
      approvalId: ApprovalId,
      response: UserResponse,
    ) => Effect.Effect<void, OrchestratorError>;
    readonly events: Stream.Stream<OrchestratorEvent>;
  }
>()("clankerscode/orchestrator/Orchestrator") {
  static readonly layer: Layer.Layer<Orchestrator, never, HarnessAdapter | OrchestratorStore> =
    Layer.effect(
      Orchestrator,
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        const harnessInfo = yield* Effect.serviceOption(HarnessInfo);
        const store = yield* OrchestratorStore;
        const snapshot = yield* store.loadSnapshot();
        yield* store.interruptAllRunningToolCalls();

        const initialSessions = new Map<ChatSessionId, ChatSession>(
          snapshot.chatSessions.map((s) => [s.id, s]),
        );
        const botsById = new Map<BotId, BotConfig>(snapshot.bots.map((b) => [b.id, b]));
        const initialRoles = new Map<RoleId, Role>(snapshot.roles.map((r) => [r.id, r]));
        const initialTasks = new Map<TaskId, TaskRecord>();
        const interruptedRunIds: Array<TaskId> = [];
        for (const task of snapshot.tasks) {
          if (task.state._tag === "Running" || task.state._tag === "WaitingApproval") {
            const toolCount = yield* store.countTaskTrace(task.id);
            const interrupted = TaskRecord.make({
              id: task.id,
              owner: task.owner,
              state: makeFailedState(
                task.state.prompt,
                "Interrupted by server restart",
                "",
                Option.fromUndefinedOr(task.state.sessionId),
              ),
              toolCount,
            });
            yield* store.saveTask(interrupted);
            initialTasks.set(task.id, interrupted);
            interruptedRunIds.push(task.id);
          } else {
            initialTasks.set(task.id, task);
          }
        }

        const projectsRef = yield* Ref.make<ReadonlyMap<ProjectId, ProjectConfig>>(
          new Map(snapshot.projects.map((p) => [p.id, p])),
        );
        const botsRef = yield* Ref.make<ReadonlyMap<BotId, BotConfig>>(botsById);
        const rolesRef = yield* Ref.make<ReadonlyMap<RoleId, Role>>(initialRoles);
        const roleCounterRef = yield* Ref.make(snapshot.nextRoleCounter);
        /** A bot's role can't go away between checking it and using it. */
        const rolesLock = yield* Semaphore.make(1);
        const chatSessionsRef =
          yield* Ref.make<ReadonlyMap<ChatSessionId, ChatSession>>(initialSessions);
        const tasksRef = yield* Ref.make<ReadonlyMap<TaskId, TaskRecord>>(initialTasks);
        const workTasksRef = yield* Ref.make<ReadonlyMap<WorkTaskId, WorkTask>>(
          new Map(snapshot.workTasks.map((w) => [w.id, w])),
        );
        const activeBotTasksRef = yield* Ref.make<ReadonlyMap<BotId, TaskId>>(new Map());
        const activeSessionTasksRef = yield* Ref.make<ReadonlyMap<ChatSessionId, TaskId>>(
          new Map(),
        );
        const botInboxRef = yield* Ref.make<ReadonlyMap<BotId, ReadonlyArray<BotInboxItem>>>(
          new Map(),
        );
        const delegatedByRef = yield* Ref.make<ReadonlyMap<TaskId, DelegationCallback>>(new Map());
        /** Runs this bot handed out no longer report back to it. */
        const dropCallbacksTo = (botId: BotId) =>
          Ref.update(
            delegatedByRef,
            (m) => new Map(Array.from(m).filter(([, cb]) => cb.callerBotId !== botId)),
          );
        /** Runs whose bot wrote its own task report, so the final answer must not replace it. */
        const reportedRunsRef = yield* Ref.make<ReadonlySet<TaskId>>(new Set());
        const projectAutoTurnsRef = yield* Ref.make<ReadonlyMap<ProjectId, number>>(new Map());
        const finalizedTasksRef = yield* Ref.make<ReadonlySet<TaskId>>(new Set());
        /**
         * Runs whose finalize has fully finished, plus every run from before startup.
         * Busy flags drop early in finalize, so deletes wait for this instead.
         */
        const settledRunsRef = yield* Ref.make<ReadonlySet<TaskId>>(new Set(initialTasks.keys()));
        interface ActivePendingRequest {
          readonly request: PendingRequest;
          readonly chatSessionId: ChatSessionId;
          readonly deferred: Deferred.Deferred<UserResponse>;
        }
        const approvalsRef = yield* Ref.make<ReadonlyMap<ApprovalId, ActivePendingRequest>>(
          new Map(),
        );
        const completionsRef = yield* Ref.make<ReadonlyMap<TaskId, Deferred.Deferred<TaskRecord>>>(
          new Map(),
        );
        const counterRef = yield* Ref.make(snapshot.nextCounter);
        const workTaskCounterRef = yield* Ref.make(snapshot.nextWorkTaskCounter);
        const chatSessionCounterRef = yield* Ref.make(snapshot.nextChatSessionCounter);
        const mcpUrl = yield* OrchestratorMcpUrl;
        const maxAutoBotTurns = yield* MaxAutoBotTurns;
        const pubsub = yield* Effect.acquireRelease(
          PubSub.unbounded<OrchestratorEvent>(),
          PubSub.shutdown,
        );
        const maxDelegationWait = yield* MaxDelegationWait;
        const fibers = yield* FiberMap.make<TaskId>();
        const backgroundFibers = yield* FiberSet.make<void, never>();

        const nextCounter = Ref.updateAndGet(counterRef, (n) => n + 1);
        const nextWorkTaskCounter = Ref.updateAndGet(workTaskCounterRef, (n) => n + 1);
        const nextChatSessionCounter = Ref.updateAndGet(chatSessionCounterRef, (n) => n + 1);

        const mapSet = <K, V>(ref: Ref.Ref<ReadonlyMap<K, V>>, key: K, value: V) =>
          Ref.update(ref, (m) => {
            const next = new Map(m);
            next.set(key, value);
            return next;
          });

        const mapDelete = <K, V>(ref: Ref.Ref<ReadonlyMap<K, V>>, key: K) =>
          Ref.update(ref, (m) => {
            if (!m.has(key)) return m;
            const next = new Map(m);
            next.delete(key);
            return next;
          });

        const releaseBotTurn = (botId: BotId, taskId: TaskId) =>
          Ref.update(activeBotTasksRef, (m) => {
            if (m.get(botId) !== taskId) return m;
            const next = new Map(m);
            next.delete(botId);
            return next;
          });

        const releaseSessionTurn = (chatSessionId: ChatSessionId, taskId: TaskId) =>
          Ref.update(activeSessionTasksRef, (m) => {
            if (m.get(chatSessionId) !== taskId) return m;
            const next = new Map(m);
            next.delete(chatSessionId);
            return next;
          });

        /**
         * Monotonic task state transition: once a task reaches a terminal state
         * (`Done`, `Failed`, `Cancelled`), it is immutable and cannot be overwritten.
         */
        const transitionTask = Effect.fnUntraced(function* (
          taskId: TaskId,
          nextState: TaskState,
          owner?: TaskOwner,
        ): Effect.fn.Return<Option.Option<TaskRecord>> {
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const current = (yield* Ref.get(tasksRef)).get(taskId);
              if (Predicate.isNotUndefined(current) && isTerminalTaskState(current.state)) {
                return Option.none<TaskRecord>();
              }
              const terminal = isTerminalTaskState(nextState);
              const traceCount = terminal ? yield* store.countTaskTrace(taskId) : undefined;
              const updated = yield* Ref.modify(tasksRef, (m) => {
                const existing = m.get(taskId);
                if (Predicate.isNotUndefined(existing) && isTerminalTaskState(existing.state)) {
                  return [Option.none<TaskRecord>(), m] as const;
                }
                const resolvedOwner = owner ?? existing?.owner;
                if (Predicate.isUndefined(resolvedOwner)) {
                  return [Option.none<TaskRecord>(), m] as const;
                }
                const record = Predicate.isNotUndefined(traceCount)
                  ? TaskRecord.make({
                      id: taskId,
                      owner: resolvedOwner,
                      state: nextState,
                      toolCount: traceCount,
                    })
                  : TaskRecord.make({
                      id: taskId,
                      owner: resolvedOwner,
                      state: nextState,
                    });
                const next = new Map(m);
                next.set(taskId, record);
                return [Option.some(record), next] as const;
              });

              if (Option.isSome(updated)) {
                if (terminal) {
                  const interruptedIds = yield* store.interruptRunningToolCalls(taskId);
                  for (const toolCallId of interruptedIds) {
                    yield* PubSub.publish(
                      pubsub,
                      TaskToolFinished.make({
                        taskId,
                        toolCallId,
                        outcome: ToolCallInterrupted.make({}),
                      }),
                    );
                  }
                }
                yield* store.saveTask(updated.value);
                yield* PubSub.publish(pubsub, TaskUpdated.make({ task: updated.value }));
                if (terminal) {
                  yield* settleWorkTasksForRun(taskId);
                }
              }
              return updated;
            }),
          );
        });

        const registerProject = Effect.fn("Orchestrator.registerProject")(function* (
          project: ProjectConfig,
        ) {
          const inserted = yield* Ref.modify(projectsRef, (m) => {
            if (m.has(project.id)) return [false, m] as const;
            const next = new Map(m);
            next.set(project.id, project);
            return [true, next] as const;
          });
          if (!inserted) {
            return yield* new OrchestratorError({
              reason: new DuplicateProject({ projectId: project.id }),
            });
          }
          yield* store.saveProject(project);
        });

        const listProjects = Effect.fn("Orchestrator.listProjects")(function* () {
          const projects = yield* Ref.get(projectsRef);
          return Array.from(projects.values());
        });

        const registerBot = Effect.fn("Orchestrator.registerBot")(function* (bot: BotConfig) {
          const projects = yield* Ref.get(projectsRef);
          if (!projects.has(bot.projectId)) {
            return yield* new OrchestratorError({
              reason: new ProjectNotFound({ projectId: bot.projectId }),
            });
          }
          if (bot.role._tag === "Shared" && !(yield* Ref.get(rolesRef)).has(bot.role.roleId)) {
            return yield* new OrchestratorError({
              reason: new RoleNotFound({ roleId: bot.role.roleId }),
            });
          }
          const inserted = yield* Ref.modify(botsRef, (m) => {
            if (m.has(bot.id)) return [false, m] as const;
            const next = new Map(m);
            next.set(bot.id, bot);
            return [true, next] as const;
          });
          if (!inserted) {
            return yield* new OrchestratorError({
              reason: new DuplicateBot({ botId: bot.id }),
            });
          }
          yield* store.saveBot(bot);
        }, rolesLock.withPermits(1));

        const listRoles = Effect.fn("Orchestrator.listRoles")(function* () {
          return Array.from((yield* Ref.get(rolesRef)).values());
        });

        const commitRole = Effect.fnUntraced(function* (role: Role) {
          yield* store.saveRole(role);
          yield* mapSet(rolesRef, role.id, role);
          yield* PubSub.publish(pubsub, RoleSaved.make({ role }));
        });

        const createRole = Effect.fn("Orchestrator.createRole")(function* (input: RoleInput) {
          const n = yield* Ref.updateAndGet(roleCounterRef, (count) => count + 1);
          const role = Role.make({ ...input, id: RoleId.make(`role-${n}`) });
          yield* commitRole(role);
          return role;
        }, rolesLock.withPermits(1));

        const updateRole = Effect.fn("Orchestrator.updateRole")(function* (role: Role) {
          if (!(yield* Ref.get(rolesRef)).has(role.id)) {
            return yield* new OrchestratorError({ reason: new RoleNotFound({ roleId: role.id }) });
          }
          yield* commitRole(role);
        }, rolesLock.withPermits(1));

        const removeRole = Effect.fn("Orchestrator.removeRole")(function* (roleId: RoleId) {
          if (!(yield* Ref.get(rolesRef)).has(roleId)) {
            return yield* new OrchestratorError({ reason: new RoleNotFound({ roleId }) });
          }
          const users = Array.from((yield* Ref.get(botsRef)).values())
            .filter((bot) => bot.role._tag === "Shared" && bot.role.roleId === roleId)
            .map((bot) => bot.id);
          if (Arr.isReadonlyArrayNonEmpty(users)) {
            return yield* new OrchestratorError({
              reason: new RoleInUse({ roleId, botIds: users }),
            });
          }
          yield* store.deleteRole(roleId);
          yield* Ref.update(rolesRef, (roles) => {
            const next = new Map(roles);
            next.delete(roleId);
            return next;
          });
          yield* PubSub.publish(pubsub, RoleRemoved.make({ roleId }));
        }, rolesLock.withPermits(1));

        const listBots = Effect.fn("Orchestrator.listBots")(function* () {
          const bots = yield* Ref.get(botsRef);
          return Array.from(bots.values());
        });

        const commitChatSession = Effect.fnUntraced(function* (session: ChatSession) {
          yield* store.saveChatSession(session);
          yield* PubSub.publish(pubsub, ChatSessionUpdated.make({ session }));
        });

        const listChatSessions = Effect.fn("Orchestrator.listChatSessions")(function* () {
          const sessions = yield* Ref.get(chatSessionsRef);
          return Array.from(sessions.values());
        });

        const getChatSession = Effect.fn("Orchestrator.getChatSession")(function* (
          id: ChatSessionId,
        ) {
          const sessions = yield* Ref.get(chatSessionsRef);
          const found = sessions.get(id);
          if (Predicate.isUndefined(found)) {
            return yield* new OrchestratorError({
              reason: new ChatSessionNotFound({ chatSessionId: id }),
            });
          }
          return found;
        });

        /** Serializes session resolution, run start, reset, and archive to prevent TOCTOU races. */
        const sessionLock = yield* Semaphore.make(1);
        /**
         * Sessions currently executing external harness `forkSession` I/O.
         * Operations touching the same session wait outside `sessionLock` so
         * unrelated sessions and bots are never blocked by a fork.
         */
        const forkingSessionsRef = yield* Ref.make<
          ReadonlyMap<ChatSessionId, Deferred.Deferred<void>>
        >(new Map());

        const botSessionIdsOf = (botId: BotId) =>
          Ref.get(chatSessionsRef).pipe(
            Effect.map((m) =>
              Array.from(m.values())
                .filter((s) => botIdOfOwner(s.owner) === botId)
                .map((s) => s.id),
            ),
          );

        const waitForForksOf = (botId: BotId): Effect.Effect<void> =>
          Effect.gen(function* () {
            const forking = yield* Ref.get(forkingSessionsRef);
            for (const id of yield* botSessionIdsOf(botId)) {
              const fork = forking.get(id);
              if (Predicate.isNotUndefined(fork)) yield* Deferred.await(fork);
            }
          });

        const withSessionLockAfterFork = <A, E, R>(
          sessionIds: () => Effect.Effect<ReadonlyArray<ChatSessionId>>,
          body: Effect.Effect<A, E, R>,
        ): Effect.Effect<A, E, R> =>
          Effect.gen(function* () {
            while (true) {
              const ids = yield* sessionIds();
              const forking = yield* Ref.get(forkingSessionsRef);
              const blocker = ids.map((id) => forking.get(id)).find(Predicate.isNotUndefined);
              if (Predicate.isNotUndefined(blocker)) {
                yield* Deferred.await(blocker);
                continue;
              }
              const attempt = yield* sessionLock.withPermits(1)(
                Effect.gen(function* () {
                  const currentIds = yield* sessionIds();
                  const currentForking = yield* Ref.get(forkingSessionsRef);
                  const slipped = currentIds
                    .map((id) => currentForking.get(id))
                    .find(Predicate.isNotUndefined);
                  if (Predicate.isNotUndefined(slipped)) {
                    return { _tag: "Retry" as const, blocker: slipped };
                  }
                  return { _tag: "Done" as const, value: yield* body };
                }),
              );
              if (attempt._tag === "Done") return attempt.value;
              yield* Deferred.await(attempt.blocker);
            }
          });

        const allocateChatSession = Effect.fnUntraced(function* (params: {
          readonly projectId: ProjectId;
          readonly owner: ChatSessionOwner;
          readonly target: HarnessTarget;
          readonly cwd: NonBlankString;
          readonly mode: BotSettings["mode"];
          readonly setup: SessionSetup;
          readonly systemPrompt: NonBlankString | undefined;
        }) {
          const seq = yield* nextChatSessionCounter;
          const id = ChatSessionId.make(`sess-${seq}`);
          const now = yield* Clock.currentTimeMillis;
          const session = Predicate.isNotUndefined(params.systemPrompt)
            ? ChatSession.make({
                id,
                projectId: params.projectId,
                owner: params.owner,
                target: params.target,
                cwd: params.cwd,
                mode: params.mode,
                setup: params.setup,
                systemPrompt: params.systemPrompt,
                grants: [],
                planApproved: false,
                archived: false,
                createdAt: now,
                updatedAt: now,
              })
            : ChatSession.make({
                id,
                projectId: params.projectId,
                owner: params.owner,
                target: params.target,
                cwd: params.cwd,
                mode: params.mode,
                setup: params.setup,
                grants: [],
                planApproved: false,
                archived: false,
                createdAt: now,
                updatedAt: now,
              });
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* commitChatSession(session);
              yield* mapSet(chatSessionsRef, id, session);
              return session;
            }),
          );
        });

        const createChatSession = Effect.fn("Orchestrator.createChatSession")(function* (
          input: CreateChatSessionInput,
        ) {
          const projects = yield* Ref.get(projectsRef);
          const project = projects.get(input.projectId);
          if (Predicate.isUndefined(project)) {
            return yield* new OrchestratorError({
              reason: new ProjectNotFound({ projectId: input.projectId }),
            });
          }
          return yield* allocateChatSession({
            projectId: input.projectId,
            owner: OneOffSessionOwner.make({ title: input.title }),
            target: withoutSessionId(input.target),
            cwd: project.cwd,
            mode: input.mode,
            setup: "full",
            systemPrompt: input.systemPrompt,
          });
        });

        /**
         * A finished run keeps its session busy until its harness process has closed, which takes a
         * few seconds when the process ignores SIGTERM. Runs still working are not waited for.
         */
        const waitForClosingRun = Effect.fnUntraced(function* (chatSessionId: ChatSessionId) {
          const taskId = (yield* Ref.get(activeSessionTasksRef)).get(chatSessionId);
          if (Predicate.isUndefined(taskId)) return;
          const task = (yield* Ref.get(tasksRef)).get(taskId);
          const completion = (yield* Ref.get(completionsRef)).get(taskId);
          if (
            Predicate.isNotUndefined(task) &&
            isTerminalTaskState(task.state) &&
            Predicate.isNotUndefined(completion)
          ) {
            yield* Deferred.await(completion);
          }
        });

        const forkChatSession = Effect.fn("Orchestrator.forkChatSession")(function* (
          input: ForkChatSessionInput,
        ): Effect.fn.Return<ForkChatSessionResult, OrchestratorError> {
          const sourceId = input.chatSessionId;
          yield* waitForClosingRun(sourceId);
          const forkDone = yield* Deferred.make<void>();
          // Phase 1: validate, sync bot settings, snapshot turns/traces, and mark
          // the source session as forking — releasing `sessionLock` before harness I/O.
          const prepare = withSessionLockAfterFork(
            () => Effect.succeed([input.chatSessionId]),
            Effect.gen(function* () {
              const rawSource = yield* getChatSession(input.chatSessionId);
              if (rawSource.archived) {
                return yield* new OrchestratorError({
                  reason: new ChatSessionArchived({ chatSessionId: rawSource.id }),
                });
              }
              if (rawSource.owner._tag === "WorkTask") {
                return yield* new OrchestratorError({
                  reason: new ChatSessionNotForkable({
                    chatSessionId: rawSource.id,
                    reason: "worker_session",
                  }),
                });
              }

              const sourceOwner: ForkableSessionOwner = rawSource.owner;
              let sourceName: NonBlankString;
              if (sourceOwner._tag === "Bot") {
                const bot = yield* getBot(sourceOwner.botId);
                const activeBotTaskId = (yield* Ref.get(activeBotTasksRef)).get(bot.id);
                if (Predicate.isNotUndefined(activeBotTaskId)) {
                  return yield* new OrchestratorError({
                    reason: new BotBusy({ botId: bot.id, activeTaskId: activeBotTaskId }),
                  });
                }
                sourceName = bot.name;
              } else {
                sourceName = sourceOwner.title;
              }

              yield* failIfSessionBusy(rawSource.id);
              const activeTask = Array.from((yield* Ref.get(tasksRef)).values()).find(
                (t) => t.owner.chatSessionId === rawSource.id && !isTerminalTaskState(t.state),
              );
              if (Predicate.isNotUndefined(activeTask)) {
                return yield* new OrchestratorError({
                  reason: new ChatSessionBusy({
                    chatSessionId: rawSource.id,
                    activeTaskId: activeTask.id,
                  }),
                });
              }

              // Apply any pending bot/role edits (and detect cross-harness changes) before forking.
              const source = yield* followBotRole(rawSource);
              const sourceSessionId = source.target.sessionId;
              if (Predicate.isUndefined(sourceSessionId)) {
                return yield* new OrchestratorError({
                  reason: new ChatSessionNotForkable({
                    chatSessionId: source.id,
                    reason: "no_harness_session",
                  }),
                });
              }

              const forkSessionFn = adapter.forkSession;
              if (Predicate.isUndefined(forkSessionFn)) {
                return yield* new OrchestratorError({
                  reason: new ForkFailed({
                    chatSessionId: source.id,
                    message: "Harness adapter does not support forking",
                  }),
                });
              }

              const title = input.title ?? defaultForkTitle(sourceName);
              const forkRequest = buildForkRequest({
                target: source.target,
                sessionId: sourceSessionId,
                cwd: source.cwd,
                title,
                systemPrompt: source.systemPrompt,
              });

              const sourceTasks = Array.from((yield* Ref.get(tasksRef)).values()).filter(
                (t) => t.owner.chatSessionId === source.id,
              );
              const sourceSnapshots = yield* Effect.forEach(sourceTasks, (sourceTask) =>
                store
                  .loadTaskTrace(sourceTask.id)
                  .pipe(Effect.map((traces) => ({ sourceTask, traces }))),
              );

              yield* mapSet(forkingSessionsRef, source.id, forkDone);
              return {
                source,
                sourceOwner,
                sourceName,
                title,
                forkSessionFn,
                forkRequest,
                sourceSnapshots,
              };
            }),
          );

          // Phase 2: run native harness fork outside `sessionLock`, then commit under lock.
          return yield* Effect.gen(function* () {
            const prepared = yield* prepare;
            const forkedSessionId = yield* prepared.forkSessionFn(prepared.forkRequest).pipe(
              Effect.mapError(
                (err) =>
                  new OrchestratorError({
                    reason: new ForkFailed({
                      chatSessionId: prepared.source.id,
                      message: err.reason.message,
                    }),
                  }),
              ),
            );

            return yield* sessionLock.withPermits(1)(
              Effect.uninterruptible(
                Effect.gen(function* () {
                  const seq = yield* nextChatSessionCounter;
                  const forkId = ChatSessionId.make(`sess-${seq}`);
                  const now = yield* Clock.currentTimeMillis;
                  const forkedSession = buildForkedChatSession({
                    id: forkId,
                    source: prepared.source,
                    sourceOwner: prepared.sourceOwner,
                    sourceName: prepared.sourceName,
                    title: prepared.title,
                    forkedSessionId,
                    now,
                  });
                  const copiedEntries = prepared.sourceSnapshots.map(
                    ({ sourceTask, traces }, index) => ({
                      task: copyTaskForFork({
                        forkSessionId: forkId,
                        index,
                        sourceTask,
                        sourceSessionId: prepared.source.id,
                        sourceName: prepared.sourceName,
                        toolCount: traces.length,
                      }),
                      traces,
                    }),
                  );
                  const copiedTasks = copiedEntries.map((entry) => entry.task);

                  yield* store.saveForkedChatSession(forkedSession, copiedEntries);
                  yield* mapSet(chatSessionsRef, forkId, forkedSession);
                  for (const task of copiedTasks) {
                    yield* mapSet(tasksRef, task.id, task);
                  }
                  yield* Ref.update(settledRunsRef, (settled) => {
                    const next = new Set(settled);
                    for (const task of copiedTasks) next.add(task.id);
                    return next;
                  });
                  yield* PubSub.publish(
                    pubsub,
                    ChatSessionUpdated.make({ session: forkedSession }),
                  );
                  for (const task of copiedTasks) {
                    yield* PubSub.publish(pubsub, TaskUpdated.make({ task }));
                  }
                  return ForkChatSessionResult.make({
                    session: forkedSession,
                    copiedTasks,
                  });
                }),
              ),
            );
          }).pipe(
            // Covers both phases, so a fork stopped at any point never leaves its source locked.
            Effect.ensuring(
              Ref.update(forkingSessionsRef, (forking) =>
                forking.get(sourceId) === forkDone
                  ? new Map(Array.from(forking).filter(([id]) => id !== sourceId))
                  : forking,
              ).pipe(
                Effect.andThen(Deferred.succeed(forkDone, undefined)),
                Effect.andThen(Ref.get(chatSessionsRef)),
                Effect.flatMap((sessions) => {
                  const source = sessions.get(sourceId);
                  const botId = Predicate.isNotUndefined(source)
                    ? botIdOfOwner(source.owner)
                    : undefined;
                  return Predicate.isNotUndefined(botId)
                    ? scheduleDrainBotInbox(botId)
                    : Effect.void;
                }),
              ),
            ),
          );
        });

        const archiveChatSession = Effect.fn("Orchestrator.archiveChatSession")(function* (
          id: ChatSessionId,
        ) {
          return yield* withSessionLockAfterFork(
            () => Effect.succeed([id]),
            Effect.gen(function* () {
              const existing = yield* getChatSession(id);
              const activeTaskId = (yield* Ref.get(activeSessionTasksRef)).get(id);
              if (Predicate.isNotUndefined(activeTaskId)) {
                return yield* new OrchestratorError({
                  reason: new ChatSessionBusy({ chatSessionId: id, activeTaskId }),
                });
              }
              if (existing.archived) return existing;
              const updated = ChatSession.make({
                ...existing,
                archived: true,
                updatedAt: yield* Clock.currentTimeMillis,
              });
              return yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  yield* commitChatSession(updated);
                  yield* mapSet(chatSessionsRef, id, updated);
                  return updated;
                }),
              );
            }),
          );
        });

        const resetBotSession = Effect.fn("Orchestrator.resetBotSession")(function* (botId: BotId) {
          return yield* withSessionLockAfterFork(
            () => botSessionIdsOf(botId),
            Effect.gen(function* () {
              yield* getBot(botId);
              const activeBotTaskId = (yield* Ref.get(activeBotTasksRef)).get(botId);
              if (Predicate.isNotUndefined(activeBotTaskId)) {
                return yield* new OrchestratorError({
                  reason: new BotBusy({ botId, activeTaskId: activeBotTaskId }),
                });
              }
              const sessions = Array.from((yield* Ref.get(chatSessionsRef)).values()).filter(
                (s) =>
                  !s.archived &&
                  (s.owner._tag === "Bot" || s.owner._tag === "WorkTask") &&
                  s.owner.botId === botId,
              );
              const now = yield* Clock.currentTimeMillis;
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  yield* mapDelete(botInboxRef, botId);
                  yield* Effect.forEach(sessions, (s) =>
                    Effect.gen(function* () {
                      const updated = ChatSession.make({ ...s, archived: true, updatedAt: now });
                      yield* commitChatSession(updated);
                      yield* mapSet(chatSessionsRef, s.id, updated);
                    }),
                  );
                }),
              );
            }),
          );
        });

        /** Saves `f(session)`, from its latest copy; nothing if the session is gone. */
        const modifyChatSession = Effect.fnUntraced(function* (
          id: ChatSessionId,
          f: (current: ChatSession) => ChatSession,
        ) {
          const now = yield* Clock.currentTimeMillis;
          const updated = yield* Ref.modify(chatSessionsRef, (m) => {
            const current = m.get(id);
            if (Predicate.isUndefined(current)) return [Option.none<ChatSession>(), m] as const;
            const session = ChatSession.make({ ...f(current), updatedAt: now });
            return [Option.some(session), new Map(m).set(id, session)] as const;
          });
          if (Option.isSome(updated)) yield* commitChatSession(updated.value);
        });

        const markNotesSeen = (id: ChatSessionId | undefined, notesSeen: string) =>
          Predicate.isUndefined(id)
            ? Effect.void
            : modifyChatSession(id, (current) => ({ ...current, notesSeen }));

        /** Has the conversation's next turn send the notes again. */
        const forgetNotesSeen = (id: ChatSessionId) =>
          modifyChatSession(id, Struct.omit(["notesSeen"]));

        /** How a bot runs right now: its own settings, or its shared role's as they are now. */
        const settingsFor = Effect.fnUntraced(function* (bot: BotConfig) {
          const roles = yield* Ref.get(rolesRef);
          return yield* Match.value(bot.role).pipe(
            Match.tagsExhaustive({
              Own: (own) => Effect.succeed(settingsOfRole(own)),
              // Roles in use can't be removed, so this only fails if that ever slips.
              Shared: ({ roleId }) =>
                Option.match(Option.fromUndefinedOr(roles.get(roleId)), {
                  onNone: () =>
                    Effect.fail(new OrchestratorError({ reason: new RoleNotFound({ roleId }) })),
                  onSome: (role) => Effect.succeed(settingsOfRole(role)),
                }),
            }),
          );
        });

        /**
         * A bot's session, kept in step with how the bot runs now: a role edited
         * since the session began applies from its next turn.
         */
        const withSettings = Effect.fnUntraced(function* (
          session: ChatSession,
          bot: BotConfig,
          settings: BotSettings,
        ) {
          const target = retarget(session.target, bot.target);
          const startsOver = losesHarnessSession(session.target, target);
          // Taking the bot out of plan mode ends the approval, so going back to plan mode works.
          const planApproved = !startsOver && settings.mode === "plan" && session.planApproved;
          const grants = startsOver ? [] : session.grants;
          // Shared read-only roles never leave plan mode; a bot with its own settings keeps
          // an approved plan's `default` mode for this conversation only.
          const effectiveMode =
            bot.role._tag === "Own" && planApproved && settings.mode === "plan"
              ? ("default" as const)
              : settings.mode;
          const setup = setupFor(session.owner, settings);
          if (
            session.mode === effectiveMode &&
            session.setup === setup &&
            session.systemPrompt === settings.systemPrompt &&
            target === session.target &&
            session.planApproved === planApproved &&
            session.grants === grants
          ) {
            return session;
          }
          // A turn in flight still reports its harness session for the target it began with.
          if ((yield* Ref.get(activeSessionTasksRef)).has(session.id)) return session;
          const base = {
            // Without its harness session it starts afresh, so it has yet to see the notes.
            ...Struct.omit(
              session,
              Predicate.isUndefined(target.sessionId)
                ? ["systemPrompt", "notesSeen"]
                : ["systemPrompt"],
            ),
            mode: effectiveMode,
            setup,
            target,
            grants,
            planApproved,
            updatedAt: yield* Clock.currentTimeMillis,
          };
          const updated = Predicate.isUndefined(settings.systemPrompt)
            ? ChatSession.make(base)
            : ChatSession.make({ ...base, systemPrompt: settings.systemPrompt });
          yield* commitChatSession(updated);
          yield* mapSet(chatSessionsRef, updated.id, updated);
          return updated;
        });

        /** Same, for a session you write to directly; one-off sessions have no bot to follow. */
        const followBotRole = Effect.fnUntraced(function* (session: ChatSession) {
          if (session.owner._tag === "OneOff" || session.archived) return session;
          const bot = (yield* Ref.get(botsRef)).get(session.owner.botId);
          if (Predicate.isUndefined(bot)) return session;
          return yield* withSettings(session, bot, yield* settingsFor(bot));
        });

        /** The bot's session for a turn: see `SessionChoice`. Without a work task, its own conversation. */
        const resolveSessionForBot = Effect.fnUntraced(function* (
          bot: BotConfig,
          cwd: NonBlankString,
          workTaskId?: WorkTaskId,
          choice: SessionChoice = "resume",
        ) {
          const settings = yield* settingsFor(bot);
          const allocate = (owner: ChatSessionOwner) =>
            allocateChatSession({
              projectId: bot.projectId,
              owner,
              target: withoutSessionId(bot.target),
              cwd,
              mode: settings.mode,
              setup: setupFor(owner, settings),
              systemPrompt: settings.systemPrompt,
            });

          if (choice === "new" && Predicate.isNotUndefined(workTaskId)) {
            return yield* allocate(WorkTaskSessionOwner.make({ botId: bot.id, workTaskId }));
          }

          const open = Array.from((yield* Ref.get(chatSessionsRef)).values()).filter(
            (s) => !s.archived,
          );
          const worker = Arr.findLast(
            open,
            (s) =>
              s.owner._tag === "WorkTask" &&
              s.owner.botId === bot.id &&
              s.owner.workTaskId === workTaskId,
          );
          const reusable = Option.orElse(worker, () =>
            Arr.findLast(open, (s) => s.owner._tag === "Bot" && s.owner.botId === bot.id),
          );
          return Option.isSome(reusable)
            ? yield* withSettings(reusable.value, bot, settings)
            : yield* allocate(BotSessionOwner.make({ botId: bot.id }));
        });

        const commitWorkTask = Effect.fnUntraced(function* (workTask: WorkTask) {
          yield* store.saveWorkTask(workTask);
          yield* PubSub.publish(pubsub, WorkTaskUpdated.make({ workTask }));
        });

        /** Atomically replaces a work task with `f(existing)`; `None` leaves it unchanged. */
        const modifyWorkTask = (
          id: WorkTaskId,
          f: (existing: WorkTask) => Option.Option<WorkTask>,
        ): Effect.Effect<Option.Option<WorkTask>> =>
          Ref.modify(
            workTasksRef,
            (m): readonly [Option.Option<WorkTask>, ReadonlyMap<WorkTaskId, WorkTask>] => {
              const existing = m.get(id);
              const next = Predicate.isUndefined(existing) ? Option.none<WorkTask>() : f(existing);
              if (Option.isNone(next)) return [next, m] as const;
              const nextMap = new Map(m);
              nextMap.set(id, next.value);
              return [next, nextMap] as const;
            },
          );

        /** Settles any task whose current run just ended. */
        const settleWorkTasksForRun = Effect.fnUntraced(function* (runId: TaskId) {
          const run = (yield* Ref.get(tasksRef)).get(runId);
          if (Predicate.isUndefined(run) || !isTerminalTaskState(run.state)) return;
          const workTaskIds = Array.from((yield* Ref.get(workTasksRef)).keys());
          const botWroteReport = (yield* Ref.get(reportedRunsRef)).has(runId);
          const now = yield* Clock.currentTimeMillis;
          yield* Effect.forEach(workTaskIds, (id) =>
            modifyWorkTask(id, (latest) =>
              settleAfterRun(latest, runId, run.state, botWroteReport, now),
            ).pipe(
              Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: commitWorkTask })),
            ),
          );
        });
        yield* Effect.forEach(interruptedRunIds, settleWorkTasksForRun);

        const createWorkTask = Effect.fn("Orchestrator.createWorkTask")(function* (
          input: CreateWorkTaskInput,
          actor: WorkTaskActor,
        ) {
          const projects = yield* Ref.get(projectsRef);
          if (!projects.has(input.projectId)) {
            return yield* new OrchestratorError({
              reason: new ProjectNotFound({ projectId: input.projectId }),
            });
          }
          const seq = yield* nextWorkTaskCounter;
          const id = WorkTaskId.make(`wt-${seq}`);
          const now = yield* Clock.currentTimeMillis;
          const workTask = WorkTask.make({
            id,
            projectId: input.projectId,
            title: input.title,
            description: input.description ?? "",
            status: "todo",
            source: input.source ?? LocalTaskSource.make({}),
            details: "",
            activity: [WorkTaskCreatedActivity.make({ at: now, actor })],
            updatedAt: now,
          });
          yield* mapSet(workTasksRef, id, workTask);
          yield* commitWorkTask(workTask);
          return workTask;
        });

        /** Serializes work-task dispatches and user status checks so busy checks cannot interleave. */
        const dispatchLock = yield* Semaphore.make(1);

        const activeRunOfWorkTask = Effect.fnUntraced(function* (workTask: WorkTask) {
          const active = latestDispatch(workTask);
          if (Option.isNone(active)) return Option.none<typeof WorkTaskDispatchedActivity.Type>();
          const run = (yield* Ref.get(tasksRef)).get(active.value.runId);
          return Predicate.isNotUndefined(run) && !isTerminalTaskState(run.state)
            ? active
            : Option.none<typeof WorkTaskDispatchedActivity.Type>();
        });

        const updateWorkTask = Effect.fn("Orchestrator.updateWorkTask")(function* (
          input: UpdateWorkTaskInput,
          actor: WorkTaskActor,
        ) {
          const apply = Effect.gen(function* () {
            const current = yield* getWorkTask(input.id);
            if (actor._tag === "User" && Predicate.isNotUndefined(input.status)) {
              const active = yield* activeRunOfWorkTask(current);
              if (Option.isSome(active)) {
                return yield* new OrchestratorError({
                  reason: new WorkTaskBusy({
                    workTaskId: current.id,
                    activeRunId: active.value.runId,
                  }),
                });
              }
            }
            const now = yield* Clock.currentTimeMillis;
            const updated = yield* modifyWorkTask(input.id, (existing) =>
              Option.some(applyWorkTaskUpdate(existing, input, actor, now)),
            );
            if (Option.isNone(updated)) {
              return yield* new OrchestratorError({
                reason: new WorkTaskNotFound({ workTaskId: input.id }),
              });
            }
            if (actor._tag === "Bot" && Predicate.isNotUndefined(input.details)) {
              const runId = (yield* Ref.get(activeBotTasksRef)).get(actor.botId);
              const latest = latestDispatch(updated.value);
              // Only its own task: a report on another one doesn't replace this run's answer.
              if (Option.isSome(latest) && latest.value.runId === runId) {
                yield* Ref.update(reportedRunsRef, (runs) => new Set(runs).add(latest.value.runId));
              }
            }
            yield* commitWorkTask(updated.value);
            return updated.value;
          });
          return actor._tag === "User" ? yield* dispatchLock.withPermits(1)(apply) : yield* apply;
        });

        const getWorkTask = Effect.fn("Orchestrator.getWorkTask")(function* (id: WorkTaskId) {
          const items = yield* Ref.get(workTasksRef);
          const found = items.get(id);
          if (Predicate.isUndefined(found)) {
            return yield* new OrchestratorError({
              reason: new WorkTaskNotFound({ workTaskId: id }),
            });
          }
          return found;
        });

        const commitBot = Effect.fnUntraced(function* (bot: BotConfig) {
          yield* store.saveBot(bot);
          yield* mapSet(botsRef, bot.id, bot);
          yield* PubSub.publish(pubsub, BotSaved.make({ bot }));
        }, Effect.uninterruptible);

        const editedNotes = Effect.fnUntraced(function* (bot: BotConfig, edit: BotNotesEdit) {
          if (bot.notes !== edit.before) {
            return yield* new OrchestratorError({
              reason: new BotNotesChanged({ botId: bot.id, current: bot.notes }),
            });
          }
          return edit.after;
        });

        const updateBot = Effect.fn("Orchestrator.updateBot")(function* (input: UpdateBotInput) {
          const bot = yield* getBot(input.botId);
          const notes = Predicate.isUndefined(input.notes)
            ? bot.notes
            : yield* editedNotes(bot, input.notes);
          const updated = BotConfig.make({
            ...bot,
            name: input.name,
            target: withoutSessionId(input.target),
            notes,
          });
          yield* commitBot(updated);
          return updated;
        }, sessionLock.withPermits(1));

        const updateNotes = Effect.fn("Orchestrator.updateNotes")(function* (
          runId: TaskId,
          notes: string,
        ) {
          const { owner } = yield* getTask(runId);
          if (owner._tag !== "Bot") {
            return yield* new OrchestratorError({ reason: new TaskNotFound({ taskId: runId }) });
          }
          const bot = yield* getBot(owner.botId);
          const session = Predicate.isUndefined(owner.chatSessionId)
            ? undefined
            : (yield* Ref.get(chatSessionsRef)).get(owner.chatSessionId);
          const edit = { before: session?.notesSeen ?? "", after: notes };
          yield* editedNotes(bot, edit).pipe(
            Effect.tapError(() => markNotesSeen(owner.chatSessionId, bot.notes)),
          );
          yield* commitBot(BotConfig.make({ ...bot, notes })).pipe(
            Effect.andThen(markNotesSeen(owner.chatSessionId, notes)),
            Effect.uninterruptible,
          );
        }, sessionLock.withPermits(1));

        /** A run matching `ranHere` that hasn't fully finished yet. */
        const unsettledRun = Effect.fnUntraced(function* (ranHere: (t: TaskRecord) => boolean) {
          const settled = yield* Ref.get(settledRunsRef);
          return Option.fromUndefinedOr(
            Array.from((yield* Ref.get(tasksRef)).values()).find(
              (t) => ranHere(t) && !settled.has(t.id),
            )?.id,
          );
        });

        const removeBot = Effect.fn("Orchestrator.removeBot")(function* (botId: BotId) {
          return yield* withSessionLockAfterFork(
            () => botSessionIdsOf(botId),
            Effect.gen(function* () {
              const bot = yield* getBot(botId);
              const sessionIds = new Set(
                Array.from((yield* Ref.get(chatSessionsRef)).values())
                  .filter((s) => botIdOfOwner(s.owner) === botId)
                  .map((s) => s.id),
              );
              const ranHere = (t: TaskRecord) =>
                (t.owner._tag === "Bot" && t.owner.botId === botId) ||
                (Predicate.isNotUndefined(t.owner.chatSessionId) &&
                  sessionIds.has(t.owner.chatSessionId));
              const unsettled = yield* unsettledRun(ranHere);
              if (Option.isSome(unsettled)) {
                return yield* new OrchestratorError({
                  reason: new BotBusy({ botId, activeTaskId: unsettled.value }),
                });
              }
              const now = yield* Clock.currentTimeMillis;
              const system = SystemActor.make({});
              const note = yield* decodeNonBlank(
                `${bot.name} was deleted, so the task has no bot now.`,
              ).pipe(Effect.orDie);
              const release = (w: WorkTask): Option.Option<WorkTask> =>
                w.assignedBotId !== botId
                  ? Option.none()
                  : Option.some(
                      WorkTask.make(
                        Struct.omit(
                          w.status === "in_progress"
                            ? applyWorkTaskUpdate(
                                w,
                                { id: w.id, status: "todo", note },
                                system,
                                now,
                              )
                            : applyWorkTaskUpdate(w, { id: w.id, note }, system, now),
                          ["assignedBotId"],
                        ),
                      ),
                    );
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  yield* store.deleteBot(botId, Array.from(sessionIds));
                  yield* mapDelete(botsRef, botId);
                  yield* mapDelete(botInboxRef, botId);
                  // Runs it handed out no longer report back to it.
                  yield* dropCallbacksTo(botId);
                  yield* Ref.update(
                    chatSessionsRef,
                    (m) => new Map(Array.from(m).filter(([id]) => !sessionIds.has(id))),
                  );
                  yield* Ref.update(
                    tasksRef,
                    (m) => new Map(Array.from(m).filter(([, t]) => !ranHere(t))),
                  );
                  // Each from its latest copy, so edits landing meanwhile aren't lost.
                  const workTaskIds = Array.from((yield* Ref.get(workTasksRef)).keys());
                  yield* Effect.forEach(workTaskIds, (id) =>
                    modifyWorkTask(id, release).pipe(
                      Effect.flatMap(
                        Option.match({ onNone: () => Effect.void, onSome: commitWorkTask }),
                      ),
                    ),
                  );
                }),
              );
            }),
          );
        });

        const oneOffSession = Effect.fnUntraced(function* (id: ChatSessionId) {
          const existing = yield* getChatSession(id);
          if (existing.owner._tag !== "OneOff") {
            return yield* new OrchestratorError({
              reason: new ChatSessionNotOneOff({ chatSessionId: id }),
            });
          }
          return existing;
        });

        const failIfSessionBusy = Effect.fnUntraced(function* (id: ChatSessionId) {
          const activeTaskId = (yield* Ref.get(activeSessionTasksRef)).get(id);
          if (Predicate.isNotUndefined(activeTaskId)) {
            return yield* new OrchestratorError({
              reason: new ChatSessionBusy({ chatSessionId: id, activeTaskId }),
            });
          }
        });

        const updateChatSession = Effect.fn("Orchestrator.updateChatSession")(function* (
          input: UpdateChatSessionInput,
        ) {
          return yield* withSessionLockAfterFork(
            () => Effect.succeed([input.chatSessionId]),
            Effect.gen(function* () {
              const existing = yield* oneOffSession(input.chatSessionId);
              // A turn in flight reports its harness session for the target it began with.
              if (retarget(existing.target, input.target) !== existing.target) {
                yield* failIfSessionBusy(existing.id);
              }
              return yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  const now = yield* Clock.currentTimeMillis;
                  // From the latest copy: a running turn may have just recorded its session.
                  const updated = yield* Ref.modify(chatSessionsRef, (m) => {
                    const latest = m.get(existing.id) ?? existing;
                    const nextTarget = retarget(latest.target, input.target);
                    const startsOver = losesHarnessSession(latest.target, nextTarget);
                    const next = ChatSession.make({
                      ...latest,
                      owner: OneOffSessionOwner.make({ title: input.title }),
                      target: nextTarget,
                      grants: startsOver ? [] : latest.grants,
                      planApproved: startsOver ? false : latest.planApproved,
                      // The approval covered the old conversation only; the new one plans again.
                      mode: startsOver && latest.planApproved ? "plan" : latest.mode,
                      updatedAt: now,
                    });
                    return [next, new Map(m).set(existing.id, next)] as const;
                  });
                  yield* commitChatSession(updated);
                  return updated;
                }),
              );
            }),
          );
        });

        const deleteChatSession = Effect.fn("Orchestrator.deleteChatSession")(function* (
          id: ChatSessionId,
        ) {
          return yield* withSessionLockAfterFork(
            () => Effect.succeed([id]),
            Effect.gen(function* () {
              yield* oneOffSession(id);
              const unsettled = yield* unsettledRun((t) => t.owner.chatSessionId === id);
              if (Option.isSome(unsettled)) {
                return yield* new OrchestratorError({
                  reason: new ChatSessionBusy({ chatSessionId: id, activeTaskId: unsettled.value }),
                });
              }
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  yield* store.deleteChatSession(id);
                  yield* mapDelete(chatSessionsRef, id);
                  yield* Ref.update(
                    tasksRef,
                    (m) => new Map(Array.from(m).filter(([, t]) => t.owner.chatSessionId !== id)),
                  );
                }),
              );
            }),
          );
        });

        const getBot = Effect.fn("Orchestrator.getBot")(function* (botId: BotId) {
          const bots = yield* Ref.get(botsRef);
          const found = bots.get(botId);
          if (Predicate.isUndefined(found)) {
            return yield* new OrchestratorError({ reason: new BotNotFound({ botId }) });
          }
          return found;
        });

        const listWorkTasks = Effect.fn("Orchestrator.listWorkTasks")(function* () {
          const items = yield* Ref.get(workTasksRef);
          return Array.from(items.values());
        });

        const getTask = Effect.fn("Orchestrator.getTask")(function* (taskId: TaskId) {
          const tasks = yield* Ref.get(tasksRef);
          const task = tasks.get(taskId);
          if (Predicate.isUndefined(task)) {
            return yield* new OrchestratorError({ reason: new TaskNotFound({ taskId }) });
          }
          return task;
        });

        const getTaskTrace = Effect.fn("Orchestrator.getTaskTrace")(function* (taskId: TaskId) {
          yield* getTask(taskId);
          return yield* store.loadTaskTrace(taskId);
        });

        const listTasks = Effect.fn("Orchestrator.listTasks")(function* () {
          const tasks = yield* Ref.get(tasksRef);
          return Array.from(tasks.values());
        });

        const waitTask = Effect.fn("Orchestrator.waitTask")(function* (taskId: TaskId) {
          const tasks = yield* Ref.get(tasksRef);
          const existing = tasks.get(taskId);
          if (Predicate.isNotUndefined(existing) && isTerminalTaskState(existing.state)) {
            return existing;
          }
          const completions = yield* Ref.get(completionsRef);
          const completion = completions.get(taskId);
          if (Predicate.isUndefined(completion)) {
            return yield* new OrchestratorError({ reason: new TaskNotFound({ taskId }) });
          }
          return yield* Deferred.await(completion);
        });

        const validateResponse = (
          request: PendingRequest,
          response: UserResponse,
        ): Option.Option<string> =>
          Match.type<PendingRequest>().pipe(
            Match.tagsExhaustive({
              Approval: (req) => {
                if (response._tag === "Allow" || response._tag === "Deny") return Option.none();
                if (response._tag === "AllowAlways") {
                  return Predicate.isNotUndefined(req.alwaysAllow)
                    ? Option.none()
                    : Option.some("Always allow is not available for this approval.");
                }
                return Option.some(
                  `Response "${response._tag}" is not valid for an approval request.`,
                );
              },
              Question: () =>
                response._tag === "Answered" || response._tag === "Dismissed"
                  ? Option.none()
                  : Option.some(`Response "${response._tag}" is not valid for a question request.`),
              Plan: (req) => {
                if (response._tag === "KeepPlanning" || response._tag === "FinishReadOnly") {
                  return Option.none();
                }
                if (response._tag === "ApprovePlan") {
                  return req.canApprove
                    ? Option.none()
                    : Option.some("This read-only role cannot leave plan mode.");
                }
                return Option.some(`Response "${response._tag}" is not valid for a plan request.`);
              },
            }),
          )(request);

        type ResolveLookup =
          | { readonly _tag: "NotFound" }
          | { readonly _tag: "Invalid"; readonly message: string }
          | { readonly _tag: "Ok"; readonly entry: ActivePendingRequest };

        const resolveApproval = Effect.fn("Orchestrator.resolveApproval")(function* (
          approvalId: ApprovalId,
          response: UserResponse,
        ) {
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const outcome = yield* Ref.modify(
                approvalsRef,
                (m): readonly [ResolveLookup, ReadonlyMap<ApprovalId, ActivePendingRequest>] => {
                  const found = m.get(approvalId);
                  if (Predicate.isUndefined(found)) {
                    return [{ _tag: "NotFound" }, m] as const;
                  }
                  const invalid = validateResponse(found.request, response);
                  if (Option.isSome(invalid)) {
                    return [{ _tag: "Invalid", message: invalid.value }, m] as const;
                  }
                  const next = new Map(m);
                  next.delete(approvalId);
                  return [{ _tag: "Ok", entry: found }, next] as const;
                },
              );
              if (outcome._tag === "NotFound") {
                return yield* new OrchestratorError({
                  reason: new ApprovalNotFound({ approvalId }),
                });
              }
              if (outcome._tag === "Invalid") {
                return yield* new OrchestratorError({
                  reason: new InvalidApprovalResponse({ approvalId, message: outcome.message }),
                });
              }
              const { request, chatSessionId, deferred } = outcome.entry;
              if (
                request._tag === "Approval" &&
                response._tag === "AllowAlways" &&
                Predicate.isNotUndefined(request.alwaysAllow)
              ) {
                const addedGrants = request.alwaysAllow.grants;
                yield* modifyChatSession(chatSessionId, (current) => ({
                  ...current,
                  grants: mergeSessionGrants(current.grants, addedGrants),
                }));
              } else if (request._tag === "Plan" && response._tag === "ApprovePlan") {
                yield* modifyChatSession(chatSessionId, (current) => ({
                  ...current,
                  mode: "default",
                  planApproved: true,
                }));
              }
              yield* Deferred.succeed(deferred, response);
              yield* PubSub.publish(pubsub, ApprovalResolved.make({ approvalId, response }));
            }),
          );
        });

        const runTaskFiber = Effect.fnUntraced(function* (
          taskId: TaskId,
          chatSession: ChatSession,
          assignedBotId: BotId | undefined,
          prompt: NonBlankString,
        ) {
          const bot = Predicate.isUndefined(assignedBotId)
            ? undefined
            : (yield* Ref.get(botsRef)).get(assignedBotId);
          const mcpServers =
            Predicate.isNotUndefined(mcpUrl) && Predicate.isNotUndefined(assignedBotId)
              ? [orchestratorMcpServer(mcpUrl, taskId)]
              : [];
          /**
           * The bot's notes, if this turn should carry them: they're news to the conversation,
           * and either say something or can be filled in. A slash command must come first in
           * its message, so there they wait for the next turn.
           */
          const sentNotes =
            Predicate.isNotUndefined(bot) &&
            bot.notes !== chatSession.notesSeen &&
            (bot.notes.length > 0 || mcpServers.length > 0) &&
            !prompt.startsWith("/")
              ? bot.notes
              : undefined;
          const replyRef = yield* Ref.make<Reply>({
            output: "",
            answerStart: 0,
            toolSinceText: false,
          });
          const sessionRef = yield* Ref.make(Option.fromUndefinedOr(chatSession.target.sessionId));
          const taskApprovalsRef = yield* Ref.make<ReadonlyMap<ApprovalId, PendingRequest>>(
            new Map(),
          );
          const runToolsRef = yield* Ref.make<
            ReadonlyMap<ToolCallId, { readonly seq: number; readonly entry: ToolCallTrace }>
          >(new Map());

          const finishToolCall = Effect.fnUntraced(function* (
            toolCallId: ToolCallId,
            outcome: ToolCallFinishedOutcome,
          ) {
            const updated = yield* Ref.modify(runToolsRef, (m) => {
              const existing = m.get(toolCallId);
              if (Predicate.isUndefined(existing)) return [Option.none(), m] as const;
              const entry = ToolCallTrace.make({ ...existing.entry, outcome });
              const next = new Map(m);
              next.set(toolCallId, { seq: existing.seq, entry });
              return [Option.some({ seq: existing.seq, entry }), next] as const;
            });
            if (Option.isSome(updated)) {
              yield* store.saveToolCall(taskId, updated.value.seq, updated.value.entry);
            }
            yield* PubSub.publish(pubsub, TaskToolFinished.make({ taskId, toolCallId, outcome }));
          });

          const syncApprovalState = Effect.fnUntraced(function* () {
            const [pendingMap, session] = yield* Effect.all([
              Ref.get(taskApprovalsRef),
              Ref.get(sessionRef),
            ]);
            const nextState = makeWaitingOrRunningState(
              prompt,
              Array.from(pendingMap.values()),
              session,
            );
            yield* transitionTask(taskId, nextState);
          });

          const onRequest: UserRequestHandler = (harnessPrompt) =>
            Effect.gen(function* () {
              const seq = yield* nextCounter;
              const approvalId = ApprovalId.make(`approval-${seq}`);
              const deferred = yield* Deferred.make<UserResponse>();

              const approvalOwner: ApprovalOwner = Predicate.isNotUndefined(assignedBotId)
                ? { _tag: "Bot", botId: assignedBotId }
                : { _tag: "OneOff", chatSessionId: chatSession.id };

              const pending: PendingRequest = Match.type<HarnessPrompt>().pipe(
                Match.tagsExhaustive({
                  Approval: (p) =>
                    Predicate.isNotUndefined(p.alwaysAllow)
                      ? PendingApprovalRequest.make({
                          id: approvalId,
                          taskId,
                          owner: approvalOwner,
                          toolName: p.toolName,
                          input: p.input,
                          takesDenyReason: p.takesDenyReason,
                          alwaysAllow: p.alwaysAllow,
                        })
                      : PendingApprovalRequest.make({
                          id: approvalId,
                          taskId,
                          owner: approvalOwner,
                          toolName: p.toolName,
                          input: p.input,
                          takesDenyReason: p.takesDenyReason,
                        }),
                  Question: (p) =>
                    PendingQuestionRequest.make({
                      id: approvalId,
                      taskId,
                      owner: approvalOwner,
                      questions: p.questions,
                    }),
                  Plan: (p) =>
                    PendingPlanRequest.make({
                      id: approvalId,
                      taskId,
                      owner: approvalOwner,
                      plan: p.plan,
                      canApprove: p.canApprove,
                    }),
                }),
              )(harnessPrompt);

              yield* mapSet(approvalsRef, approvalId, {
                request: pending,
                chatSessionId: chatSession.id,
                deferred,
              });
              yield* mapSet(taskApprovalsRef, approvalId, pending);
              yield* syncApprovalState();
              yield* PubSub.publish(pubsub, ApprovalRequested.make({ approval: pending }));

              return yield* Deferred.await(deferred).pipe(
                Effect.onExit((exit) =>
                  Effect.gen(function* () {
                    yield* mapDelete(approvalsRef, approvalId);
                    yield* mapDelete(taskApprovalsRef, approvalId);
                    if (Exit.isSuccess(exit)) {
                      yield* syncApprovalState();
                    }
                  }),
                ),
              );
            });

          const handleEvent = Match.type<HarnessEvent>().pipe(
            Match.tagsExhaustive({
              SessionReady: (e) =>
                Effect.gen(function* () {
                  yield* Ref.set(sessionRef, Option.some(e.sessionId));
                  yield* modifyChatSession(chatSession.id, (current) => {
                    const target = withTargetSessionId(current.target, e.sessionId);
                    return Predicate.isUndefined(sentNotes)
                      ? { ...current, target }
                      : { ...current, target, notesSeen: sentNotes };
                  });
                }),
              TextDelta: (e) =>
                Effect.gen(function* () {
                  yield* Ref.update(replyRef, (reply) => appendText(reply, e.text));
                  yield* PubSub.publish(pubsub, TaskTextDelta.make({ taskId, text: e.text }));
                }),
              ToolStarted: (e) =>
                Effect.gen(function* () {
                  const input = formatToolInput(e.input);
                  const recorded = yield* Ref.modify(runToolsRef, (m) => {
                    const existing = m.get(e.toolCallId);
                    const seq = Predicate.isNotUndefined(existing) ? existing.seq : m.size;
                    const outcome =
                      Predicate.isNotUndefined(existing) &&
                      existing.entry.outcome._tag !== "Running"
                        ? existing.entry.outcome
                        : ToolCallRunning.make({});
                    const entry = ToolCallTrace.make({
                      toolCallId: e.toolCallId,
                      name: e.name,
                      input,
                      outcome,
                    });
                    const next = new Map(m);
                    next.set(e.toolCallId, { seq, entry });
                    return [{ seq, entry }, next] as const;
                  });
                  yield* Ref.update(replyRef, (reply) => ({ ...reply, toolSinceText: true }));
                  yield* store.saveToolCall(taskId, recorded.seq, recorded.entry);
                  yield* PubSub.publish(
                    pubsub,
                    TaskToolStarted.make({
                      taskId,
                      toolCallId: e.toolCallId,
                      name: e.name,
                      input,
                    }),
                  );
                }),
              ToolSucceeded: (e) =>
                finishToolCall(
                  e.toolCallId,
                  Predicate.isNotUndefined(e.detail)
                    ? ToolCallSucceeded.make({
                        detail: clipText(e.detail, MAX_TOOL_RESULT_CHARS),
                      })
                    : ToolCallSucceeded.make({}),
                ),
              ToolFailed: (e) =>
                finishToolCall(
                  e.toolCallId,
                  ToolCallFailed.make({
                    error: clipText(e.error, MAX_TOOL_RESULT_CHARS),
                  }),
                ),
              SubagentUpdated: (e) =>
                PubSub.publish(pubsub, TaskSubagentUpdated.make({ taskId, subagent: e.subagent })),
              ContextUsageUpdated: (e) =>
                modifyChatSession(chatSession.id, (current) => ({
                  ...current,
                  contextUsage: e.usage,
                })),
              ContextCompacted: () => forgetNotesSeen(chatSession.id),
              RateLimitUpdated: (e) =>
                Effect.gen(function* () {
                  const observedAt = yield* Clock.currentTimeMillis;
                  if (Option.isSome(harnessInfo)) {
                    yield* harnessInfo.value.recordRateLimit(e.harness, e.window);
                  }
                  yield* PubSub.publish(
                    pubsub,
                    RateLimitObserved.make({ harness: e.harness, window: e.window, observedAt }),
                  );
                }),
              TurnCompleted: (e) =>
                Effect.gen(function* () {
                  const reply = yield* Ref.get(replyRef);
                  yield* transitionTask(
                    taskId,
                    makeDoneState(prompt, reply, e.sessionId, e.costUsd),
                  );
                }),
            }),
          );

          const sentPrompt = Predicate.isUndefined(sentNotes)
            ? prompt
            : yield* decodeNonBlank(withNotes(prompt, sentNotes, chatSession.notesSeen)).pipe(
                Effect.orDie,
              );
          const allowPlanApproval = canSessionApprovePlan(chatSession, bot);
          yield* adapter
            .runTurn(
              buildTurnRequest(chatSession, sentPrompt, mcpServers, allowPlanApproval),
              onRequest,
            )
            .pipe(
              Stream.runForEach(handleEvent),
              Effect.onExit((exit) =>
                Effect.gen(function* () {
                  const { output } = yield* Ref.get(replyRef);
                  const session = yield* Ref.get(sessionRef);
                  if (Exit.isSuccess(exit)) {
                    yield* transitionTask(
                      taskId,
                      makeFailedState(
                        prompt,
                        "Adapter stream ended without TurnCompleted",
                        output,
                        session,
                      ),
                    );
                  } else if (Cause.hasInterruptsOnly(exit.cause)) {
                    yield* transitionTask(taskId, makeCancelledState(prompt, output, session));
                  } else {
                    yield* transitionTask(
                      taskId,
                      makeFailedState(prompt, formatFailureCause(exit.cause), output, session),
                    );
                  }
                  // The harness may not have kept a message whose turn failed.
                  if (Exit.isFailure(exit) && Predicate.isNotUndefined(sentNotes)) {
                    yield* forgetNotesSeen(chatSession.id);
                  }
                  yield* finalizeTaskRun(taskId, chatSession.id, assignedBotId);
                }),
              ),
              Effect.ignore,
            );
        });

        /**
         * Runs once per run after its adapter stream scope has closed (or in cancelTask fallback):
         * releases busy locks, wakes `waitTask` waiters, and drains inboxes.
         */
        const finalizeTaskRun = Effect.fnUntraced(function* (
          taskId: TaskId,
          chatSessionId: ChatSessionId | undefined,
          assignedBotId: BotId | undefined,
        ) {
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const first = yield* Ref.modify(finalizedTasksRef, (s) => {
                if (s.has(taskId)) return [false, s] as const;
                const next = new Set(s);
                next.add(taskId);
                return [true, next] as const;
              });
              if (!first) return;
              yield* finalizeOnce(taskId, chatSessionId, assignedBotId).pipe(
                // Settled even if a write below dies, so it never blocks deleting forever.
                Effect.ensuring(
                  Ref.update(settledRunsRef, (settled) => new Set(settled).add(taskId)),
                ),
              );
            }),
          );
        });

        const finalizeOnce = Effect.fnUntraced(function* (
          taskId: TaskId,
          chatSessionId: ChatSessionId | undefined,
          assignedBotId: BotId | undefined,
        ) {
          if (Predicate.isNotUndefined(chatSessionId)) {
            yield* releaseSessionTurn(chatSessionId, taskId);
          }
          if (Predicate.isNotUndefined(assignedBotId)) {
            yield* releaseBotTurn(assignedBotId, taskId);
          }

          const record = (yield* Ref.get(tasksRef)).get(taskId);
          if (Predicate.isNotUndefined(record)) {
            const completion = (yield* Ref.get(completionsRef)).get(taskId);
            if (Predicate.isNotUndefined(completion)) {
              yield* Deferred.succeed(completion, record);
            }
            if (isTerminalTaskState(record.state)) {
              yield* onTaskTerminal(record, record.state);
            }
          }
        });

        const startSessionRun = Effect.fnUntraced(function* (
          chatSession: ChatSession,
          prompt: NonBlankString,
          delegatedBy?: DelegationCallback,
        ) {
          if (chatSession.archived) {
            return yield* new OrchestratorError({
              reason: new ChatSessionArchived({ chatSessionId: chatSession.id }),
            });
          }
          const assignedBotId = botIdOfOwner(chatSession.owner);
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const seq = yield* nextCounter;
              const taskId = TaskId.make(`task-${seq}`);

              const activeSessionTaskId = yield* Ref.modify(activeSessionTasksRef, (m) => {
                const existing = m.get(chatSession.id);
                if (Predicate.isNotUndefined(existing)) {
                  return [Option.some(existing), m] as const;
                }
                const next = new Map(m);
                next.set(chatSession.id, taskId);
                return [Option.none<TaskId>(), next] as const;
              });

              if (Option.isSome(activeSessionTaskId)) {
                return yield* new OrchestratorError({
                  reason: new ChatSessionBusy({
                    chatSessionId: chatSession.id,
                    activeTaskId: activeSessionTaskId.value,
                  }),
                });
              }

              if (Predicate.isNotUndefined(assignedBotId)) {
                const activeBotTaskId = yield* Ref.modify(activeBotTasksRef, (m) => {
                  const existing = m.get(assignedBotId);
                  if (Predicate.isNotUndefined(existing)) {
                    return [Option.some(existing), m] as const;
                  }
                  const next = new Map(m);
                  next.set(assignedBotId, taskId);
                  return [Option.none<TaskId>(), next] as const;
                });

                if (Option.isSome(activeBotTaskId)) {
                  yield* releaseSessionTurn(chatSession.id, taskId);
                  return yield* new OrchestratorError({
                    reason: new BotBusy({
                      botId: assignedBotId,
                      activeTaskId: activeBotTaskId.value,
                    }),
                  });
                }
              }

              const completion = yield* Deferred.make<TaskRecord>();
              yield* mapSet(completionsRef, taskId, completion);
              if (Predicate.isNotUndefined(delegatedBy)) {
                yield* mapSet(delegatedByRef, taskId, delegatedBy);
              }

              const initialState = makeRunningState(
                prompt,
                Option.fromUndefinedOr(chatSession.target.sessionId),
              );
              const taskOwner = taskOwnerForSession(chatSession);
              yield* Effect.gen(function* () {
                yield* transitionTask(taskId, initialState, taskOwner);
                yield* FiberMap.run(
                  fibers,
                  taskId,
                  runTaskFiber(taskId, chatSession, assignedBotId, prompt),
                );
              }).pipe(
                Effect.onExit((exit) =>
                  Exit.isFailure(exit)
                    ? Effect.gen(function* () {
                        yield* mapDelete(delegatedByRef, taskId);
                        yield* releaseSessionTurn(chatSession.id, taskId);
                        if (Predicate.isNotUndefined(assignedBotId)) {
                          yield* releaseBotTurn(assignedBotId, taskId);
                        }
                      })
                    : Effect.void,
                ),
              );

              return taskId;
            }),
          );
        });

        const enqueueBotInbox = (botId: BotId, item: BotInboxItem): Effect.Effect<number> =>
          Ref.modify(botInboxRef, (m) => {
            const nextList = [...(m.get(botId) ?? []), item];
            const next = new Map(m);
            next.set(botId, nextList);
            return [nextList.length, next] as const;
          });

        const inboxItemDestinationKey = (item: BotInboxItem): string =>
          Match.type<BotInboxItem>().pipe(
            Match.tagsExhaustive({
              DelegationCompleted: (d) =>
                Predicate.isNotUndefined(d.targetSessionId)
                  ? `session:${d.targetSessionId}`
                  : `wt:${d.workTaskId}`,
              PeerMessage: (m) =>
                Predicate.isNotUndefined(m.workTaskId) ? `wt:${m.workTaskId}` : "bot",
            }),
          )(item);

        const resolveSessionForInboxItem = Effect.fnUntraced(function* (
          bot: BotConfig,
          cwd: NonBlankString,
          item: BotInboxItem,
        ) {
          return yield* Match.value(item).pipe(
            Match.tagsExhaustive({
              DelegationCompleted: (delegation) =>
                Effect.gen(function* () {
                  if (Predicate.isNotUndefined(delegation.targetSessionId)) {
                    const existing = (yield* Ref.get(chatSessionsRef)).get(
                      delegation.targetSessionId,
                    );
                    if (Predicate.isNotUndefined(existing) && !existing.archived) {
                      return yield* followBotRole(existing);
                    }
                    return yield* resolveSessionForBot(bot, cwd, delegation.workTaskId);
                  }
                  return yield* resolveSessionForBot(bot, cwd);
                }),
              PeerMessage: (msg) =>
                Predicate.isNotUndefined(msg.workTaskId)
                  ? resolveSessionForBot(bot, cwd, msg.workTaskId)
                  : resolveSessionForBot(bot, cwd),
            }),
          );
        });

        const drainBotInboxUnlocked = Effect.fnUntraced(function* (
          botId: BotId,
        ): Effect.fn.Return<Option.Option<TaskId>> {
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const bots = yield* Ref.get(botsRef);
              const bot = bots.get(botId);
              if (Predicate.isUndefined(bot)) return Option.none();
              if ((yield* Ref.get(activeBotTasksRef)).has(botId)) return Option.none();
              // A turn now could end up half inside the fork; the fork drains the inbox when done.
              const forking = yield* Ref.get(forkingSessionsRef);
              if ((yield* botSessionIdsOf(botId)).some((id) => forking.has(id))) {
                return Option.none();
              }

              const currentAutoTurns =
                (yield* Ref.get(projectAutoTurnsRef)).get(bot.projectId) ?? 0;
              if (currentAutoTurns >= maxAutoBotTurns) {
                yield* Effect.logWarning(
                  `Project ${bot.projectId} reached auto-turn limit (${maxAutoBotTurns}); holding inbox for ${botId} until human input.`,
                );
                return Option.none();
              }

              const takenOpt = yield* Ref.modify(botInboxRef, (m) => {
                const existing = m.get(botId);
                if (Predicate.isUndefined(existing) || !Arr.isReadonlyArrayNonEmpty(existing)) {
                  return [Option.none<Arr.NonEmptyReadonlyArray<BotInboxItem>>(), m] as const;
                }
                const firstKey = inboxItemDestinationKey(existing[0]);
                const batch: Array<BotInboxItem> = [];
                const remaining: Array<BotInboxItem> = [];
                for (const item of existing) {
                  if (inboxItemDestinationKey(item) === firstKey) {
                    batch.push(item);
                  } else {
                    remaining.push(item);
                  }
                }
                if (!Arr.isReadonlyArrayNonEmpty(batch)) {
                  return [Option.none<Arr.NonEmptyReadonlyArray<BotInboxItem>>(), m] as const;
                }
                const next = new Map(m);
                if (remaining.length > 0) {
                  next.set(botId, remaining);
                } else {
                  next.delete(botId);
                }
                return [Option.some(batch), next] as const;
              });
              if (Option.isNone(takenOpt)) return Option.none();
              const taken = takenOpt.value;

              const project = (yield* Ref.get(projectsRef)).get(bot.projectId);
              if (Predicate.isUndefined(project)) return Option.none();

              const prompt = yield* decodeNonBlank(formatInboxPrompt(taken, bots)).pipe(
                Effect.orDie,
              );
              const effectiveCwd = bot.cwd ?? project.cwd;
              const started = yield* resolveSessionForInboxItem(bot, effectiveCwd, taken[0]).pipe(
                Effect.flatMap((chatSession) => startSessionRun(chatSession, prompt)),
                Effect.option,
              );
              if (Option.isNone(started)) {
                yield* Ref.update(botInboxRef, (m) => {
                  const next = new Map(m);
                  next.set(botId, [...taken, ...(m.get(botId) ?? [])]);
                  return next;
                });
                return Option.none();
              }
              yield* mapSet(projectAutoTurnsRef, bot.projectId, currentAutoTurns + 1);
              return started;
            }),
          );
        });

        const scheduleDrainBotInbox = (botId: BotId): Effect.Effect<void> =>
          FiberSet.run(
            backgroundFibers,
            sessionLock.withPermits(1)(drainBotInboxUnlocked(botId)).pipe(Effect.asVoid),
          ).pipe(Effect.asVoid);

        const onTaskTerminal = Effect.fnUntraced(function* (
          record: TaskRecord,
          terminalState: TerminalTaskState,
        ) {
          const pendingCallback = (yield* Ref.get(delegatedByRef)).get(record.id);
          if (Predicate.isNotUndefined(pendingCallback) && record.owner._tag === "Bot") {
            const workTask = (yield* Ref.get(workTasksRef)).get(pendingCallback.workTaskId);
            const result = summarizeDelegationOutcome(terminalState, record.id, workTask);
            // Answer the waiter before removing the callback: `stopWaiting` relies on it.
            if (Predicate.isNotUndefined(pendingCallback.waiter)) {
              yield* Deferred.succeed(pendingCallback.waiter, result);
            }
            const callback = yield* Ref.modify(delegatedByRef, (m) => {
              const next = new Map(m);
              next.delete(record.id);
              return [m.get(record.id), next] as const;
            });
            // Read again: the caller may have stopped waiting just now, or been cancelled.
            if (Predicate.isNotUndefined(callback) && Predicate.isUndefined(callback.waiter)) {
              yield* enqueueBotInbox(callback.callerBotId, {
                _tag: "DelegationCompleted",
                fromBotId: record.owner.botId,
                workTaskId: callback.workTaskId,
                runId: record.id,
                targetSessionId: callback.callerChatSessionId,
                outcome: result.outcome,
                summary: result.summary,
              });
              yield* scheduleDrainBotInbox(callback.callerBotId);
            }
          }

          if (record.owner._tag === "Bot" && terminalState._tag !== "Cancelled") {
            const pending = (yield* Ref.get(botInboxRef)).get(record.owner.botId);
            if (Predicate.isNotUndefined(pending) && pending.length > 0) {
              yield* scheduleDrainBotInbox(record.owner.botId);
            }
          }
        });

        const sendToChatSession = Effect.fn("Orchestrator.sendToChatSession")(function* (
          input: SendToChatSessionInput,
        ) {
          return yield* withSessionLockAfterFork(
            () => Effect.succeed([input.chatSessionId]),
            Effect.gen(function* () {
              const session = yield* followBotRole(yield* getChatSession(input.chatSessionId));
              if (session.owner._tag !== "OneOff") {
                yield* mapSet(projectAutoTurnsRef, session.projectId, 0);
              }
              return yield* startSessionRun(session, input.prompt);
            }),
          );
        });

        const delegateBotTurn = Effect.fnUntraced(function* (
          botId: BotId,
          prompt: NonBlankString,
          workTaskId?: WorkTaskId,
          delegatedBy?: DelegationCallback,
          choice?: SessionChoice,
        ) {
          return yield* withSessionLockAfterFork(
            () => botSessionIdsOf(botId),
            Effect.gen(function* () {
              const bots = yield* Ref.get(botsRef);
              const bot = bots.get(botId);
              if (Predicate.isUndefined(bot)) {
                return yield* new OrchestratorError({
                  reason: new BotNotFound({ botId }),
                });
              }

              const projects = yield* Ref.get(projectsRef);
              const project = projects.get(bot.projectId);
              if (Predicate.isUndefined(project)) {
                return yield* new OrchestratorError({
                  reason: new ProjectNotFound({ projectId: bot.projectId }),
                });
              }

              const activeBotTaskId = (yield* Ref.get(activeBotTasksRef)).get(bot.id);
              if (Predicate.isNotUndefined(activeBotTaskId)) {
                return yield* new OrchestratorError({
                  reason: new BotBusy({ botId: bot.id, activeTaskId: activeBotTaskId }),
                });
              }

              if (Predicate.isNotUndefined(delegatedBy)) {
                const currentAutoTurns =
                  (yield* Ref.get(projectAutoTurnsRef)).get(bot.projectId) ?? 0;
                if (currentAutoTurns >= maxAutoBotTurns) {
                  return yield* new OrchestratorError({
                    reason: new AutoTurnLimitReached({ botId: bot.id, limit: maxAutoBotTurns }),
                  });
                }
                const effectiveCwd = bot.cwd ?? project.cwd;
                const chatSession = yield* resolveSessionForBot(
                  bot,
                  effectiveCwd,
                  workTaskId,
                  choice,
                );
                const taskId = yield* startSessionRun(chatSession, prompt, delegatedBy);
                yield* mapSet(projectAutoTurnsRef, bot.projectId, currentAutoTurns + 1);
                return taskId;
              }

              yield* mapSet(projectAutoTurnsRef, bot.projectId, 0);
              const effectiveCwd = bot.cwd ?? project.cwd;
              const chatSession = yield* resolveSessionForBot(
                bot,
                effectiveCwd,
                workTaskId,
                choice,
              );
              return yield* startSessionRun(chatSession, prompt);
            }),
          );
        });

        const delegateTask = Effect.fn("Orchestrator.delegateTask")(function* (
          input: DelegateTaskInput,
        ) {
          return yield* delegateBotTurn(input.botId, input.prompt);
        });

        const sendBotMessage = Effect.fn("Orchestrator.sendBotMessage")(function* (
          input: SendBotMessageInput,
        ): Effect.fn.Return<BotMessageDelivery, OrchestratorError> {
          const fromBot = yield* getBot(input.fromBotId);
          const toBot = yield* getBot(input.toBotId);
          if (fromBot.projectId !== toBot.projectId) {
            return yield* new OrchestratorError({
              reason: new BotNotFound({ botId: input.toBotId }),
            });
          }
          if (Predicate.isNotUndefined(input.workTaskId)) {
            const wt = yield* getWorkTask(input.workTaskId);
            if (wt.projectId !== fromBot.projectId) {
              return yield* new OrchestratorError({
                reason: new WorkTaskNotFound({ workTaskId: input.workTaskId }),
              });
            }
          }
          const currentAutoTurns = (yield* Ref.get(projectAutoTurnsRef)).get(toBot.projectId) ?? 0;
          if (currentAutoTurns >= maxAutoBotTurns) {
            return yield* new OrchestratorError({
              reason: new AutoTurnLimitReached({ botId: toBot.id, limit: maxAutoBotTurns }),
            });
          }
          const queueDepth = yield* enqueueBotInbox(toBot.id, {
            _tag: "PeerMessage",
            fromBotId: fromBot.id,
            text: input.message,
            workTaskId: input.workTaskId,
          });
          const started = yield* drainBotInboxUnlocked(toBot.id);
          return Option.isSome(started)
            ? BotMessageDelivered.make({ runId: started.value })
            : BotMessageQueued.make({ queueDepth });
        }, sessionLock.withPermits(1));

        const cancelTask = Effect.fn("Orchestrator.cancelTask")(function* (taskId: TaskId) {
          const tasks = yield* Ref.get(tasksRef);
          const existing = tasks.get(taskId);
          if (Predicate.isUndefined(existing)) {
            return yield* new OrchestratorError({ reason: new TaskNotFound({ taskId }) });
          }
          if (isTerminalTaskState(existing.state)) {
            return;
          }
          if (existing.owner._tag === "Bot") {
            const cancelledBotId = existing.owner.botId;
            // Drop pending child callbacks targeting this cancelled bot so it stays stopped.
            yield* dropCallbacksTo(cancelledBotId);
          }
          yield* FiberMap.remove(fibers, taskId);
          // Fallback if the fiber was interrupted before entering `onExit`.
          const session = Option.fromUndefinedOr(existing.state.sessionId);
          yield* transitionTask(taskId, makeCancelledState(existing.state.prompt, "", session));
          yield* finalizeTaskRun(
            taskId,
            existing.owner.chatSessionId,
            existing.owner._tag === "Bot" ? existing.owner.botId : undefined,
          );
          if (existing.owner._tag === "Bot") {
            // Again, for a handoff it was starting while being cancelled.
            yield* dropCallbacksTo(existing.owner.botId);
            yield* mapDelete(botInboxRef, existing.owner.botId);
          }
        });

        const dispatchWith = Effect.fnUntraced(
          function* (
            input: DispatchWorkTaskInput,
            actor: WorkTaskActor,
            waiter: Deferred.Deferred<DelegationResult> | undefined,
          ) {
            const current = yield* getWorkTask(input.workTaskId);
            const bot = yield* getBot(input.botId);
            if (bot.projectId !== current.projectId) {
              return yield* new OrchestratorError({
                reason: new BotNotFound({ botId: input.botId }),
              });
            }
            const active = yield* activeRunOfWorkTask(current);
            if (Option.isSome(active)) {
              const isHandoff = actor._tag === "Bot" && actor.botId === active.value.botId;
              if (!isHandoff) {
                return yield* new OrchestratorError({
                  reason: new WorkTaskBusy({
                    workTaskId: current.id,
                    activeRunId: active.value.runId,
                  }),
                });
              }
            }
            const prompt = yield* decodeNonBlank(buildWorkTaskPrompt(current, input.note)).pipe(
              Effect.orDie,
            );
            let delegatedBy: DelegationCallback | undefined;
            if (actor._tag === "Bot") {
              const callerRunId = (yield* Ref.get(activeBotTasksRef)).get(actor.botId);
              const callerChatSessionId = Predicate.isNotUndefined(callerRunId)
                ? (yield* Ref.get(tasksRef)).get(callerRunId)?.owner.chatSessionId
                : undefined;
              delegatedBy = {
                callerBotId: actor.botId,
                callerChatSessionId,
                workTaskId: current.id,
                waiter,
              };
            }
            const taskId = yield* delegateBotTurn(
              input.botId,
              prompt,
              current.id,
              delegatedBy,
              input.session,
            );
            const now = yield* Clock.currentTimeMillis;
            const dispatched = yield* modifyWorkTask(input.workTaskId, (latest) =>
              Option.some(applyDispatch(latest, input.botId, taskId, actor, now, input.note)),
            );
            // The task existed a moment ago and tasks are never deleted.
            const workTask = Option.getOrElse(dispatched, () =>
              applyDispatch(current, input.botId, taskId, actor, now, input.note),
            );
            yield* commitWorkTask(workTask);
            // If the run finished before `Dispatched` was recorded, settle it now.
            yield* settleWorkTasksForRun(taskId);
            const settled = (yield* Ref.get(workTasksRef)).get(input.workTaskId) ?? workTask;
            return { workTask: settled, taskId };
          },
          (dispatch, input) =>
            // Wait here first: the lock is shared by every project.
            waitForForksOf(input.botId).pipe(Effect.andThen(dispatchLock.withPermits(1)(dispatch))),
        );

        const dispatchWorkTask = Effect.fn("Orchestrator.dispatchWorkTask")(function* (
          input: DispatchWorkTaskInput,
          actor: WorkTaskActor,
        ) {
          return yield* dispatchWith(input, actor, undefined);
        });

        /**
         * Sends the run's result to the caller's inbox instead of a waiter. False if the
         * callback is gone: the waiter was already answered, or the caller was cancelled.
         */
        const stopWaiting = (runId: TaskId): Effect.Effect<boolean> =>
          Ref.modify(delegatedByRef, (m) => {
            const callback = m.get(runId);
            if (Predicate.isUndefined(callback)) return [false, m] as const;
            const next = new Map(m);
            next.set(runId, { ...callback, waiter: undefined });
            return [true, next] as const;
          });

        const delegateAndWait = Effect.fn("Orchestrator.delegateAndWait")(function* (
          input: DispatchWorkTaskInput,
          callerBotId: BotId,
        ) {
          const waiter = yield* Deferred.make<DelegationResult>();
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const { taskId } = yield* dispatchWith(
                input,
                BotActor.make({ botId: callerBotId }),
                waiter,
              );
              const inTime = yield* restore(
                Deferred.await(waiter).pipe(Effect.timeoutOption(maxDelegationWait)),
              ).pipe(Effect.onInterrupt(() => stopWaiting(taskId)));
              if (Option.isNone(inTime)) {
                const handedToInbox = yield* stopWaiting(taskId);
                if (handedToInbox || !(yield* Deferred.isDone(waiter))) {
                  return {
                    _tag: "StillRunning" as const,
                    workTask: yield* getWorkTask(input.workTaskId),
                  };
                }
              }
              const result = yield* Deferred.await(waiter);
              const workTask = yield* getWorkTask(input.workTaskId);
              return { _tag: "Finished" as const, workTask, ...result };
            }),
          );
        });

        return Orchestrator.of({
          updateBot,
          updateNotes,
          removeBot,
          updateChatSession,
          deleteChatSession,
          registerProject,
          listProjects,
          registerBot,
          listBots,
          listRoles,
          createRole,
          updateRole,
          removeRole,
          listChatSessions,
          getChatSession,
          createChatSession,
          forkChatSession,
          sendToChatSession,
          archiveChatSession,
          resetBotSession,
          createWorkTask,
          updateWorkTask,
          getWorkTask,
          listWorkTasks,
          dispatchWorkTask,
          delegateAndWait,
          getBot,
          delegateTask,
          sendBotMessage,
          getTask,
          getTaskTrace,
          listTasks,
          waitTask,
          cancelTask,
          resolveApproval,
          events: Stream.fromPubSub(pubsub),
        });
      }),
    );
}
