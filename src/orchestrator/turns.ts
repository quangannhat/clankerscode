import {
  Array as Arr,
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  FiberMap,
  Match,
  Option,
  Predicate,
  Ref,
  Schema,
  Stream,
} from "effect";
import { HarnessAdapter, type UserRequestHandler } from "../harness/HarnessAdapter.ts";
import { HarnessInfo } from "../harness/HarnessInfo.ts";
import {
  type HarnessError,
  type HarnessEvent,
  type McpServerSpec,
  NonBlankString,
  type ToolCallId,
} from "../harness/schema.ts";
import {
  type HarnessPrompt,
  mergeSessionGrants,
  type UserResponse,
} from "../harness/userRequests.ts";
import {
  ORCHESTRATOR_MCP_SERVER_NAME,
  ORCHESTRATOR_MCP_TOOLS,
  RUN_ID_HEADER,
} from "../mcp/names.ts";
import {
  ApprovalId,
  ApprovalNotFound,
  type ApprovalOwner,
  ApprovalRequested,
  ApprovalResolved,
  type BotConfig,
  type BotId,
  type ChatSession,
  ChatSessionArchived,
  type ChatSessionId,
  clipText,
  formatToolInput,
  InvalidApprovalResponse,
  MAX_BOT_NOTES,
  MAX_TOOL_RESULT_CHARS,
  PendingApprovalRequest,
  PendingPlanRequest,
  PendingQuestionRequest,
  type PendingRequest,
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
  type TaskState,
  TaskSubagentUpdated,
  TaskTextDelta,
  TaskToolFinished,
  TaskToolStarted,
  TaskUpdated,
  TaskWaitingApproval,
  type ToolCallFinishedOutcome,
  ToolCallFailed,
  ToolCallInterrupted,
  ToolCallRunning,
  ToolCallSucceeded,
  ToolCallTrace,
} from "./schema.ts";
import { botIdOfOwner, withTargetSessionId } from "./sessions.ts";
import {
  type DelegationCallback,
  isTerminalTaskState,
  refuse,
  type State,
  type TerminalTaskState,
} from "./state.ts";
import type { WorkTasks } from "./workTasks.ts";

const decodeNonBlank = Schema.decodeUnknownEffect(NonBlankString);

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

const orchestratorMcpServer = (url: NonBlankString, runId: TaskId): McpServerSpec => ({
  name: ORCHESTRATOR_MCP_SERVER_NAME,
  url,
  headers: { [RUN_ID_HEADER]: runId },
  trustedTools: [...ORCHESTRATOR_MCP_TOOLS],
});

const formatFailureCause = (cause: Cause.Cause<HarnessError>): string => {
  const errOpt = Cause.findErrorOption(cause);
  if (Option.isSome(errOpt)) {
    return errOpt.value.reason.message;
  }
  const defect = Cause.squash(cause);
  return Predicate.isError(defect) ? defect.message : String(defect);
};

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

/** What each kind of request can be answered with. */
const ANSWERS: Record<
  PendingRequest["_tag"],
  { readonly to: string; readonly allowed: ReadonlyArray<UserResponse["_tag"]> }
> = {
  Approval: { to: "an approval", allowed: ["Allow", "Deny", "AllowAlways"] },
  Question: { to: "a question", allowed: ["Answered", "Dismissed"] },
  Plan: { to: "a plan", allowed: ["KeepPlanning", "FinishReadOnly", "ApprovePlan"] },
};

const whyInvalid = (request: PendingRequest, { _tag }: UserResponse): string | undefined => {
  const { to, allowed } = ANSWERS[request._tag];
  if (!allowed.includes(_tag)) return `Response "${_tag}" is not valid for ${to} request.`;
  if (
    request._tag === "Approval" &&
    _tag === "AllowAlways" &&
    Predicate.isUndefined(request.alwaysAllow)
  ) {
    return "Always allow is not available for this approval.";
  }
  return request._tag === "Plan" && _tag === "ApprovePlan" && !request.canApprove
    ? "This read-only role cannot leave plan mode."
    : undefined;
};

interface ActivePendingRequest {
  readonly request: PendingRequest;
  readonly chatSessionId: ChatSessionId;
  readonly deferred: Deferred.Deferred<UserResponse>;
}

export type OnRunEnded = (record: TaskRecord, ended: TerminalTaskState) => Effect.Effect<void>;

/** Runs turns on the harness, from start to their final state, with the requests they pause for. */
export const makeTurns = Effect.fnUntraced(function* (
  state: State,
  workTasks: WorkTasks,
  mcpUrl: NonBlankString | undefined,
  onRunEnded: OnRunEnded,
) {
  const { publish, store, tasks } = state;
  const adapter = yield* HarnessAdapter;
  const harnessInfo = yield* Effect.serviceOption(HarnessInfo);
  const fibers = yield* FiberMap.make<TaskId>();
  const requests = new Map<ApprovalId, ActivePendingRequest>();
  const finalized = new Set<TaskId>();

  /** Has the conversation's next turn send the notes again. */
  const forgetNotesSeen = (id: ChatSessionId) =>
    state.modifyChatSession(id, (session) => ({ ...session, notesSeen: undefined }));

  /** Moves a run to its next state, unless it has already ended: a final state never changes. */
  const transition = Effect.fnUntraced(function* (
    id: TaskId,
    next: TaskState,
    startedBy?: TaskRecord["owner"],
  ) {
    const ended = isTerminalTaskState(next);
    const toolCount = ended ? yield* store.countTaskTrace(id) : undefined;
    const existing = tasks.get(id);
    const owner = startedBy ?? existing?.owner;
    if (Predicate.isUndefined(owner)) return;
    if (Predicate.isNotUndefined(existing) && isTerminalTaskState(existing.state)) return;
    const task = TaskRecord.make({ id, owner, state: next, toolCount });
    tasks.set(id, task);
    if (ended) {
      const outcome = ToolCallInterrupted.make({});
      for (const toolCallId of yield* store.interruptRunningToolCalls(id)) {
        yield* publish(TaskToolFinished.make({ taskId: id, toolCallId, outcome }));
      }
    }
    yield* store.saveTask(task);
    yield* publish(TaskUpdated.make({ task }));
    if (ended) yield* workTasks.settleRun(id);
  }, Effect.uninterruptible);

  const releaseTurn = (taskId: TaskId, sessionId: ChatSessionId | undefined, botId?: BotId) => {
    if (Predicate.isNotUndefined(sessionId) && state.activeSessionRuns.get(sessionId) === taskId) {
      state.activeSessionRuns.delete(sessionId);
    }
    if (Predicate.isNotUndefined(botId) && state.activeBotRuns.get(botId) === taskId) {
      state.activeBotRuns.delete(botId);
    }
  };

  /**
   * Runs once per run, after its adapter stream scope has closed (or in `cancel`'s fallback):
   * releases busy locks, wakes `wait`ers, and tells whoever handed out the run.
   */
  const finalize = Effect.fnUntraced(function* (
    taskId: TaskId,
    chatSessionId: ChatSessionId | undefined,
    botId: BotId | undefined,
  ) {
    if (finalized.has(taskId)) return;
    finalized.add(taskId);
    yield* Effect.gen(function* () {
      releaseTurn(taskId, chatSessionId, botId);
      const record = tasks.get(taskId);
      if (Predicate.isUndefined(record)) return;
      const completion = state.completions.get(taskId);
      if (Predicate.isNotUndefined(completion)) yield* Deferred.succeed(completion, record);
      if (isTerminalTaskState(record.state)) yield* onRunEnded(record, record.state);
    }).pipe(
      // Even if a write above dies, so it never blocks deleting forever.
      Effect.ensuring(Effect.sync(() => state.settledRuns.add(taskId))),
    );
  }, Effect.uninterruptible);

  const run = Effect.fnUntraced(function* (
    taskId: TaskId,
    session: ChatSession,
    bot: BotConfig | undefined,
    prompt: NonBlankString,
  ) {
    const mcpServers =
      Predicate.isNotUndefined(mcpUrl) && Predicate.isNotUndefined(bot)
        ? [orchestratorMcpServer(mcpUrl, taskId)]
        : [];
    /**
     * The bot's notes, if this turn should carry them: they're news to the conversation,
     * and either say something or can be filled in. A slash command must come first in
     * its message, so there they wait for the next turn.
     */
    const sentNotes =
      Predicate.isNotUndefined(bot) &&
      bot.notes !== session.notesSeen &&
      (bot.notes.length > 0 || mcpServers.length > 0) &&
      !prompt.startsWith("/")
        ? bot.notes
        : undefined;
    const replyRef = yield* Ref.make<Reply>({ output: "", answerStart: 0, toolSinceText: false });
    const sessionIdRef = yield* Ref.make(session.target.sessionId);
    const pending = new Map<ApprovalId, PendingRequest>();
    const tools = new Map<ToolCallId, { readonly seq: number; readonly entry: ToolCallTrace }>();

    const saveTool = Effect.fnUntraced(function* (seq: number, entry: ToolCallTrace) {
      tools.set(entry.toolCallId, { seq, entry });
      yield* store.saveToolCall(taskId, seq, entry);
    });

    const finishTool = Effect.fnUntraced(function* (
      toolCallId: ToolCallId,
      outcome: ToolCallFinishedOutcome,
    ) {
      const known = tools.get(toolCallId);
      if (Predicate.isNotUndefined(known)) {
        yield* saveTool(known.seq, ToolCallTrace.make({ ...known.entry, outcome }));
      }
      yield* publish(TaskToolFinished.make({ taskId, toolCallId, outcome }));
    });

    const showPending = Effect.gen(function* () {
      const sessionId = yield* Ref.get(sessionIdRef);
      const approvals = Array.from(pending.values());
      yield* transition(
        taskId,
        Arr.isReadonlyArrayNonEmpty(approvals)
          ? TaskWaitingApproval.make({ prompt, approvals, sessionId })
          : TaskRunning.make({ prompt, sessionId }),
      );
    });

    const onRequest: UserRequestHandler = Effect.fnUntraced(function* (harnessPrompt) {
      const id = ApprovalId.make(`approval-${state.nextRunNumber()}`);
      const deferred = yield* Deferred.make<UserResponse>();
      const owner: ApprovalOwner = Predicate.isNotUndefined(bot)
        ? { _tag: "Bot", botId: bot.id }
        : { _tag: "OneOff", chatSessionId: session.id };
      const request = Match.type<HarnessPrompt>().pipe(
        Match.tagsExhaustive({
          Approval: (p) => PendingApprovalRequest.make({ ...p, id, taskId, owner }),
          Question: (p) => PendingQuestionRequest.make({ ...p, id, taskId, owner }),
          Plan: (p) => PendingPlanRequest.make({ ...p, id, taskId, owner }),
        }),
      )(harnessPrompt);
      requests.set(id, { request, chatSessionId: session.id, deferred });
      pending.set(id, request);
      yield* showPending;
      yield* publish(ApprovalRequested.make({ approval: request }));
      return yield* Deferred.await(deferred).pipe(
        Effect.onExit((exit) => {
          requests.delete(id);
          pending.delete(id);
          return Exit.isSuccess(exit) ? showPending : Effect.void;
        }),
      );
    });

    const handleEvent = Match.type<HarnessEvent>().pipe(
      Match.tagsExhaustive({
        SessionReady: ({ sessionId }) =>
          Effect.andThen(
            Ref.set(sessionIdRef, sessionId),
            state.modifyChatSession(session.id, (current) => ({
              ...current,
              target: withTargetSessionId(current.target, sessionId),
              notesSeen: sentNotes ?? current.notesSeen,
            })),
          ),
        TextDelta: ({ text }) =>
          Effect.andThen(
            Ref.update(replyRef, (reply) => appendText(reply, text)),
            publish(TaskTextDelta.make({ taskId, text })),
          ),
        ToolStarted: Effect.fnUntraced(function* ({ toolCallId, name, input: rawInput }) {
          const input = formatToolInput(rawInput);
          const known = tools.get(toolCallId);
          const outcome = known?.entry.outcome ?? ToolCallRunning.make({});
          yield* Ref.update(replyRef, (reply) => ({ ...reply, toolSinceText: true }));
          yield* saveTool(
            known?.seq ?? tools.size,
            ToolCallTrace.make({ toolCallId, name, input, outcome }),
          );
          yield* publish(TaskToolStarted.make({ taskId, toolCallId, name, input }));
        }),
        ToolSucceeded: ({ toolCallId, detail }) =>
          finishTool(
            toolCallId,
            ToolCallSucceeded.make({
              detail: Predicate.isUndefined(detail)
                ? undefined
                : clipText(detail, MAX_TOOL_RESULT_CHARS),
            }),
          ),
        ToolFailed: ({ toolCallId, error }) =>
          finishTool(
            toolCallId,
            ToolCallFailed.make({ error: clipText(error, MAX_TOOL_RESULT_CHARS) }),
          ),
        SubagentUpdated: ({ subagent }) => publish(TaskSubagentUpdated.make({ taskId, subagent })),
        ContextUsageUpdated: ({ usage }) =>
          state.modifyChatSession(session.id, (current) => ({ ...current, contextUsage: usage })),
        ContextCompacted: () => forgetNotesSeen(session.id),
        RateLimitUpdated: Effect.fnUntraced(function* ({ harness, window }) {
          const observedAt = yield* Clock.currentTimeMillis;
          if (Option.isSome(harnessInfo)) {
            yield* harnessInfo.value.recordRateLimit(harness, window);
          }
          yield* publish(RateLimitObserved.make({ harness, window, observedAt }));
        }),
        TurnCompleted: ({ sessionId, costUsd }) =>
          Effect.flatMap(Ref.get(replyRef), ({ output, answerStart }) =>
            transition(taskId, TaskDone.make({ prompt, output, answerStart, sessionId, costUsd })),
          ),
      }),
    );

    const sentPrompt = Predicate.isUndefined(sentNotes)
      ? prompt
      : yield* decodeNonBlank(withNotes(prompt, sentNotes, session.notesSeen)).pipe(Effect.orDie);
    yield* adapter
      .runTurn(
        {
          target: session.target,
          prompt: sentPrompt,
          cwd: session.cwd,
          mode: session.mode,
          setup: session.setup,
          systemPrompt: session.systemPrompt,
          mcpServers,
          grants: session.mode === "plan" ? [] : session.grants,
          // Only one-off chats and bots with their own settings can leave plan mode.
          allowPlanApproval: session.owner._tag === "OneOff" || bot?.role._tag === "Own",
        },
        onRequest,
      )
      .pipe(
        Stream.runForEach(handleEvent),
        Effect.onExit(
          Effect.fnUntraced(function* (exit) {
            const { output } = yield* Ref.get(replyRef);
            const sessionId = yield* Ref.get(sessionIdRef);
            const error = Exit.isSuccess(exit)
              ? "Adapter stream ended without TurnCompleted"
              : formatFailureCause(exit.cause);
            yield* transition(
              taskId,
              Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                ? TaskCancelled.make({ prompt, output, sessionId })
                : TaskFailed.make({ prompt, error, output, sessionId }),
            );
            // The harness may not have kept a message whose turn failed.
            if (Exit.isFailure(exit) && Predicate.isNotUndefined(sentNotes)) {
              yield* forgetNotesSeen(session.id);
            }
            yield* finalize(taskId, session.id, bot?.id);
          }),
        ),
        Effect.ignore,
      );
  });

  /** Starts a turn in the background. Call it holding `sessionLock`. */
  const start = Effect.fnUntraced(function* (
    session: ChatSession,
    prompt: NonBlankString,
    callback?: DelegationCallback,
  ) {
    if (session.archived) {
      return yield* refuse(new ChatSessionArchived({ chatSessionId: session.id }));
    }
    const chatSessionId = session.id;
    const botId = botIdOfOwner(session.owner);
    yield* state.failIfSessionBusy(chatSessionId);
    if (Predicate.isNotUndefined(botId)) yield* state.failIfBotBusy(botId);
    const taskId = TaskId.make(`task-${state.nextRunNumber()}`);
    state.activeSessionRuns.set(chatSessionId, taskId);
    if (Predicate.isNotUndefined(botId)) state.activeBotRuns.set(botId, taskId);
    state.completions.set(taskId, yield* Deferred.make<TaskRecord>());
    if (Predicate.isNotUndefined(callback)) state.callbacks.set(taskId, callback);

    const { sessionId } = session.target;
    const owner = Predicate.isUndefined(botId)
      ? TaskOneOffOwner.make({ chatSessionId })
      : TaskBotOwner.make({ botId, chatSessionId });
    const bot = Predicate.isUndefined(botId) ? undefined : state.bots.get(botId);
    yield* transition(taskId, TaskRunning.make({ prompt, sessionId }), owner).pipe(
      Effect.andThen(FiberMap.run(fibers, taskId, run(taskId, session, bot, prompt))),
      Effect.onError(() =>
        Effect.sync(() => {
          state.callbacks.delete(taskId);
          releaseTurn(taskId, chatSessionId, botId);
        }),
      ),
    );
    return taskId;
  }, Effect.uninterruptible);

  const wait = Effect.fn("Orchestrator.waitTask")(function* (taskId: TaskId) {
    const existing = tasks.get(taskId);
    if (Predicate.isNotUndefined(existing) && isTerminalTaskState(existing.state)) return existing;
    const completion = state.completions.get(taskId);
    return Predicate.isUndefined(completion)
      ? yield* refuse(new TaskNotFound({ taskId }))
      : yield* Deferred.await(completion);
  });

  const cancel = Effect.fn("Orchestrator.cancelTask")(function* (taskId: TaskId) {
    const { owner, state: current } = yield* state.getTask(taskId);
    if (isTerminalTaskState(current)) return;
    const botId = owner._tag === "Bot" ? owner.botId : undefined;
    // Drop pending child callbacks targeting this cancelled bot so it stays stopped.
    if (Predicate.isNotUndefined(botId)) state.dropCallbacksTo(botId);
    yield* FiberMap.remove(fibers, taskId);
    // Fallback if the fiber was interrupted before entering `onExit`.
    const { prompt, sessionId } = current;
    yield* transition(taskId, TaskCancelled.make({ prompt, output: "", sessionId }));
    yield* finalize(taskId, owner.chatSessionId, botId);
    if (Predicate.isNotUndefined(botId)) {
      // Again, for a handoff it was starting while being cancelled.
      state.dropCallbacksTo(botId);
      state.inboxes.delete(botId);
    }
  });

  const resolveApproval = Effect.fn("Orchestrator.resolveApproval")(function* (
    approvalId: ApprovalId,
    response: UserResponse,
  ) {
    const found = requests.get(approvalId);
    if (Predicate.isUndefined(found)) return yield* refuse(new ApprovalNotFound({ approvalId }));
    const { request, chatSessionId, deferred } = found;
    const message = whyInvalid(request, response);
    if (Predicate.isNotUndefined(message)) {
      return yield* refuse(new InvalidApprovalResponse({ approvalId, message }));
    }
    requests.delete(approvalId);
    if (request._tag === "Approval" && response._tag === "AllowAlways") {
      const added = request.alwaysAllow?.grants ?? [];
      yield* state.modifyChatSession(chatSessionId, (session) => ({
        ...session,
        grants: mergeSessionGrants(session.grants, added),
      }));
    } else if (response._tag === "ApprovePlan") {
      yield* state.modifyChatSession(chatSessionId, (session) => ({
        ...session,
        mode: "default",
        planApproved: true,
      }));
    }
    yield* Deferred.succeed(deferred, response);
    yield* publish(ApprovalResolved.make({ approvalId, response }));
  }, Effect.uninterruptible);

  return { start, wait, cancel, resolveApproval };
});
export type Turns = Effect.Success<ReturnType<typeof makeTurns>>;
