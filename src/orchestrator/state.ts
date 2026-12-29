import { Clock, Deferred, Effect, Predicate, PubSub, Result, Semaphore } from "effect";
import type { NonBlankString } from "../harness/schema.ts";
import {
  BotBusy,
  type BotConfig,
  type BotId,
  BotNotFound,
  BotSaved,
  ChatSession,
  ChatSessionBusy,
  type ChatSessionId,
  ChatSessionNotFound,
  ChatSessionUpdated,
  OrchestratorError,
  type OrchestratorEvent,
  type ProjectConfig,
  type ProjectId,
  ProjectNotFound,
  type Role,
  type RoleId,
  TaskCancelled,
  TaskDone,
  TaskFailed,
  type TaskId,
  TaskNotFound,
  TaskRecord,
  type TaskState,
  type WorkTask,
  type WorkTaskId,
  WorkTaskNotFound,
  WorkTaskUpdated,
} from "./schema.ts";
import { OrchestratorStore } from "./Store.ts";

export type TerminalTaskState =
  | typeof TaskDone.Type
  | typeof TaskFailed.Type
  | typeof TaskCancelled.Type;

export const isTerminalTaskState = (state: TaskState): state is TerminalTaskState =>
  state._tag === "Done" || state._tag === "Failed" || state._tag === "Cancelled";

export const refuse = (reason: OrchestratorError["reason"]) => new OrchestratorError({ reason });

export interface DelegationResult {
  readonly outcome: "Done" | "Failed" | "Cancelled";
  readonly summary: string;
}

export interface DelegationCallback {
  readonly callerBotId: BotId;
  readonly callerChatSessionId: ChatSessionId | undefined;
  readonly workTaskId: WorkTaskId;
  /** Set while the caller's turn is still waiting; without it the result goes to the inbox. */
  readonly waiter: Deferred.Deferred<DelegationResult> | undefined;
}

export type BotInboxItem =
  | ({
      readonly _tag: "DelegationCompleted";
      readonly fromBotId: BotId;
      readonly workTaskId: WorkTaskId;
      readonly runId: TaskId;
      readonly targetSessionId: ChatSessionId | undefined;
    } & DelegationResult)
  | {
      readonly _tag: "PeerMessage";
      readonly fromBotId: BotId;
      readonly text: NonBlankString;
      readonly workTaskId: WorkTaskId | undefined;
    };

const byId = <K, V extends { readonly id: K }>(records: ReadonlyArray<V>) =>
  new Map(records.map((record) => [record.id, record] as const));

const lookup =
  <K, V>(records: ReadonlyMap<K, V>, missing: (id: K) => OrchestratorError["reason"]) =>
  (id: K): Effect.Effect<V, OrchestratorError> =>
    Effect.suspend(() => {
      const found = records.get(id);
      return Predicate.isUndefined(found)
        ? Effect.fail(refuse(missing(id)))
        : Effect.succeed(found);
    });

/**
 * What the orchestrator knows, loaded from the store. The maps are plain and mutable. Any
 * `yield*` can let another fiber run, so a change that depends on what a map holds must be made
 * before the next one: through `modify*`, or while holding a lock every writer takes.
 */
export const makeState = Effect.gen(function* () {
  const store = yield* OrchestratorStore;
  const snapshot = yield* store.loadSnapshot();
  yield* store.interruptRunningToolCalls();
  const pubsub = yield* Effect.acquireRelease(
    PubSub.unbounded<OrchestratorEvent>(),
    PubSub.shutdown,
  );
  const publish = (event: OrchestratorEvent) => PubSub.publish(pubsub, event);

  const projects: Map<ProjectId, ProjectConfig> = byId(snapshot.projects);
  const roles: Map<RoleId, Role> = byId(snapshot.roles);
  const bots: Map<BotId, BotConfig> = byId(snapshot.bots);
  const chatSessions: Map<ChatSessionId, ChatSession> = byId(snapshot.chatSessions);
  const workTasks: Map<WorkTaskId, WorkTask> = byId(snapshot.workTasks);
  const tasks: Map<TaskId, TaskRecord> = byId(snapshot.tasks);

  const interruptedRunIds: Array<TaskId> = [];
  for (const { id, owner, state } of snapshot.tasks) {
    if (isTerminalTaskState(state)) continue;
    const { prompt, sessionId } = state;
    const error = "Interrupted by server restart";
    const interrupted = TaskRecord.make({
      id,
      owner,
      state: TaskFailed.make({ prompt, error, output: "", sessionId }),
      toolCount: yield* store.countTaskTrace(id),
    });
    yield* store.saveTask(interrupted);
    tasks.set(id, interrupted);
    interruptedRunIds.push(id);
  }

  let runCount = snapshot.nextCounter;
  let workTaskCount = snapshot.nextWorkTaskCounter;
  let chatSessionCount = snapshot.nextChatSessionCounter;
  let roleCount = snapshot.nextRoleCounter;

  const activeBotRuns = new Map<BotId, TaskId>();
  const activeSessionRuns = new Map<ChatSessionId, TaskId>();

  const callbacks = new Map<TaskId, DelegationCallback>();
  /** Runs this bot handed out no longer report back to it. */
  const dropCallbacksTo = (botId: BotId) => {
    for (const [runId, callback] of Array.from(callbacks)) {
      if (callback.callerBotId === botId) callbacks.delete(runId);
    }
  };

  /** For a new bot, or a changed one while holding `sessionLock`. */
  const saveBot = Effect.fnUntraced(function* (bot: BotConfig) {
    yield* store.saveBot(bot);
    bots.set(bot.id, bot);
    yield* publish(BotSaved.make({ bot }));
  }, Effect.uninterruptible);

  const addChatSession = Effect.fnUntraced(function* (session: ChatSession) {
    yield* store.saveChatSession(session);
    chatSessions.set(session.id, session);
    yield* publish(ChatSessionUpdated.make({ session }));
  }, Effect.uninterruptible);

  /** Changes a session, from its latest copy; undefined if the session is gone. */
  const modifyChatSession = Effect.fnUntraced(function* (
    id: ChatSessionId,
    f: (current: ChatSession) => ChatSession,
  ) {
    const updatedAt = yield* Clock.currentTimeMillis;
    const current = chatSessions.get(id);
    if (Predicate.isUndefined(current)) return undefined;
    const session = ChatSession.make({ ...f(current), updatedAt });
    chatSessions.set(id, session);
    yield* store.saveChatSession(session);
    yield* publish(ChatSessionUpdated.make({ session }));
    return session;
  }, Effect.uninterruptible);

  const persistWorkTask = (workTask: WorkTask) =>
    Effect.andThen(store.saveWorkTask(workTask), publish(WorkTaskUpdated.make({ workTask })));

  const addWorkTask = Effect.fnUntraced(function* (workTask: WorkTask) {
    workTasks.set(workTask.id, workTask);
    yield* persistWorkTask(workTask);
  }, Effect.uninterruptible);

  /** Changes a task to what `f` makes of its latest copy; `f` can refuse, or return it unchanged. */
  const modifyWorkTask = Effect.fnUntraced(function* (
    id: WorkTaskId,
    f: (current: WorkTask) => Result.Result<WorkTask, OrchestratorError>,
  ) {
    const current = workTasks.get(id);
    if (Predicate.isUndefined(current))
      return yield* refuse(new WorkTaskNotFound({ workTaskId: id }));
    const changed = f(current);
    if (Result.isFailure(changed)) return yield* changed.failure;
    const workTask = changed.success;
    if (workTask === current) return current;
    workTasks.set(id, workTask);
    yield* persistWorkTask(workTask);
    return workTask;
  }, Effect.uninterruptible);

  return {
    store,
    pubsub,
    publish,
    projects,
    roles,
    bots,
    chatSessions,
    workTasks,
    tasks,
    interruptedRunIds,
    activeBotRuns,
    activeSessionRuns,
    /** Resolves once a run has ended and its harness has closed. */
    completions: new Map<TaskId, Deferred.Deferred<TaskRecord>>(),
    /**
     * Runs that have fully finished, plus every run from before startup. Busy flags
     * drop a little earlier, so deletes wait for this instead.
     */
    settledRuns: new Set<TaskId>(tasks.keys()),
    inboxes: new Map<BotId, ReadonlyArray<BotInboxItem>>(),
    /** Who to tell when a handed-out run ends. */
    callbacks,
    dropCallbacksTo,
    /** Turns bots started by themselves since a person last wrote, per project. */
    autoTurns: new Map<ProjectId, number>(),
    /** Serializes session resolution, run start, reset, and archive to prevent TOCTOU races. */
    sessionLock: yield* Semaphore.make(1),
    nextRunNumber: () => (runCount += 1),
    nextWorkTaskNumber: () => (workTaskCount += 1),
    nextChatSessionNumber: () => (chatSessionCount += 1),
    nextRoleNumber: () => (roleCount += 1),
    getProject: lookup(projects, (projectId) => new ProjectNotFound({ projectId })),
    getBot: lookup(bots, (botId) => new BotNotFound({ botId })),
    getChatSession: lookup(
      chatSessions,
      (chatSessionId) => new ChatSessionNotFound({ chatSessionId }),
    ),
    getTask: lookup(tasks, (taskId) => new TaskNotFound({ taskId })),
    getWorkTask: lookup(workTasks, (workTaskId) => new WorkTaskNotFound({ workTaskId })),
    failIfBotBusy: Effect.fnUntraced(function* (botId: BotId) {
      const activeTaskId = activeBotRuns.get(botId);
      if (Predicate.isNotUndefined(activeTaskId)) {
        return yield* refuse(new BotBusy({ botId, activeTaskId }));
      }
    }),
    failIfSessionBusy: Effect.fnUntraced(function* (chatSessionId: ChatSessionId) {
      const activeTaskId = activeSessionRuns.get(chatSessionId);
      if (Predicate.isNotUndefined(activeTaskId)) {
        return yield* refuse(new ChatSessionBusy({ chatSessionId, activeTaskId }));
      }
    }),
    saveBot,
    addChatSession,
    modifyChatSession,
    addWorkTask,
    modifyWorkTask,
  };
});
export type State = Effect.Success<typeof makeState>;
