import { Clock, Deferred, Effect, Match, Predicate } from "effect";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import {
  ClaudeForkRequest,
  type ForkRequest,
  GeminiForkRequest,
  NonBlankString,
  OpenCodeForkRequest,
  type SessionId,
} from "../harness/schema.ts";
import {
  type BotId,
  type BotSessionOwner,
  ChatSession,
  ChatSessionArchived,
  ChatSessionBusy,
  ChatSessionId,
  ChatSessionNotForkable,
  ChatSessionUpdated,
  type ForkChatSessionInput,
  ForkChatSessionResult,
  ForkedFromBot,
  ForkedFromOneOff,
  ForkFailed,
  InheritedTurnOrigin,
  OneOffSessionOwner,
  type OrchestratorError,
  TaskCancelled,
  TaskDone,
  TaskFailed,
  TaskId,
  TaskOneOffOwner,
  TaskRecord,
  type TaskState,
  TaskUpdated,
} from "./schema.ts";
import { botIdOfOwner, type Sessions, withTargetSessionId } from "./sessions.ts";
import { isTerminalTaskState, refuse, type State } from "./state.ts";

type ForkableSessionOwner = typeof BotSessionOwner.Type | typeof OneOffSessionOwner.Type;

/** A conversation with a harness session to fork, and what to call it and its fork. */
interface ForkSource {
  readonly session: ChatSession;
  readonly owner: ForkableSessionOwner;
  readonly name: NonBlankString;
  readonly title: NonBlankString;
}

const forkRequestOf = ({ session, title }: ForkSource, sessionId: SessionId): ForkRequest => {
  const { cwd, systemPrompt } = session;
  return Match.value(session.target).pipe(
    Match.tagsExhaustive({
      Claude: () => ClaudeForkRequest.make({ sessionId, cwd, title }),
      Gemini: () => GeminiForkRequest.make({ sessionId, cwd, systemPrompt }),
      OpenCode: () => OpenCodeForkRequest.make({ sessionId, cwd }),
    }),
  );
};

/**
 * Builds the new one-off `ChatSession` for a fork. Inherits model, folder,
 * permission mode, system prompt, and context usage, but drops bot identity
 * and `notesSeen` so the fork never receives or updates bot notes.
 */
export const buildForkedChatSession = (
  id: ChatSessionId,
  { session, owner, name: sourceName, title }: ForkSource,
  forkedSessionId: SessionId,
  now: number,
): ChatSession => {
  const origin = { sourceSessionId: session.id, sourceName, forkedAt: now };
  return ChatSession.make({
    id,
    projectId: session.projectId,
    owner: OneOffSessionOwner.make({ title }),
    target: withTargetSessionId(session.target, forkedSessionId),
    cwd: session.cwd,
    // An approved plan and always-allow grants belong to the source conversation only.
    mode: session.planApproved ? "plan" : session.mode,
    setup: "full",
    systemPrompt: session.systemPrompt,
    contextUsage: session.contextUsage,
    forkedFrom:
      owner._tag === "Bot"
        ? ForkedFromBot.make({ ...origin, sourceBotId: owner.botId })
        : ForkedFromOneOff.make(origin),
    archived: false,
    createdAt: now,
    updatedAt: now,
  });
};

/**
 * Copies a terminal turn state for a fork snapshot. Omits `costUsd` on `Done`
 * so spending is never double-counted across original and forked conversations.
 */
const copyTaskStateForFork = (state: TaskState): TaskState => {
  const unfinished = ({ prompt, sessionId }: TaskState) =>
    TaskCancelled.make({ prompt, output: "", sessionId });
  return Match.value(state).pipe(
    Match.tagsExhaustive({
      Done: (s) => TaskDone.make({ ...s, costUsd: undefined }),
      Failed: (s) => TaskFailed.make(s),
      Cancelled: (s) => TaskCancelled.make(s),
      Running: unfinished,
      WaitingApproval: unfinished,
    }),
  );
};

/**
 * Snapshots a turn onto `forkId` with a derived `fork-*` ID (never consuming
 * the `task-N` counter or matching work-task dispatch IDs).
 */
const copyTaskForFork = (
  forkId: ChatSessionId,
  index: number,
  source: ForkSource,
  task: TaskRecord,
  toolCount: number,
): TaskRecord =>
  TaskRecord.make({
    id: TaskId.make(`fork-${forkId}-${index + 1}`),
    owner: TaskOneOffOwner.make({ chatSessionId: forkId }),
    state: copyTaskStateForFork(task.state),
    toolCount,
    inheritedFrom:
      task.inheritedFrom ??
      InheritedTurnOrigin.make({
        sourceTaskId: task.id,
        sourceSessionId: source.session.id,
        sourceName: source.name,
      }),
  });

export const makeForking = Effect.fnUntraced(function* (
  state: State,
  sessions: Sessions,
  scheduleDrain: (botId: BotId) => Effect.Effect<void>,
) {
  const { store } = state;
  const { forkSession } = yield* HarnessAdapter;

  /**
   * A finished run keeps its session busy until its harness process has closed, which takes a
   * few seconds when the process ignores SIGTERM. Runs still working are not waited for.
   */
  const waitForClosingRun = Effect.fnUntraced(function* (id: ChatSessionId) {
    const taskId = state.activeSessionRuns.get(id);
    if (Predicate.isUndefined(taskId)) return;
    const task = state.tasks.get(taskId);
    const completion = state.completions.get(taskId);
    if (Predicate.isUndefined(task) || Predicate.isUndefined(completion)) return;
    if (isTerminalTaskState(task.state)) yield* Deferred.await(completion);
  });

  /** Checks the source can be forked now, applying any bot or role edits it has yet to follow. */
  const prepare = Effect.fnUntraced(function* (
    input: ForkChatSessionInput,
    done: Deferred.Deferred<void>,
  ) {
    const { chatSessionId } = input;
    const { archived, owner, ...rest } = yield* state.getChatSession(chatSessionId);
    if (archived) return yield* refuse(new ChatSessionArchived({ chatSessionId }));
    if (owner._tag === "WorkTask") {
      return yield* refuse(new ChatSessionNotForkable({ chatSessionId, reason: "worker_session" }));
    }
    if (owner._tag === "Bot") yield* state.failIfBotBusy(owner.botId);
    const name = owner._tag === "Bot" ? (yield* state.getBot(owner.botId)).name : owner.title;
    yield* state.failIfSessionBusy(chatSessionId);
    const turns = Array.from(state.tasks.values()).filter(
      (task) => task.owner.chatSessionId === chatSessionId,
    );
    const active = turns.find((task) => !isTerminalTaskState(task.state));
    if (Predicate.isNotUndefined(active)) {
      return yield* refuse(new ChatSessionBusy({ chatSessionId, activeTaskId: active.id }));
    }
    const session = yield* sessions.followBotRole({ archived, owner, ...rest });
    const { sessionId } = session.target;
    if (Predicate.isUndefined(sessionId)) {
      return yield* refuse(
        new ChatSessionNotForkable({ chatSessionId, reason: "no_harness_session" }),
      );
    }
    if (Predicate.isUndefined(forkSession)) {
      const message = "Harness adapter does not support forking";
      return yield* refuse(new ForkFailed({ chatSessionId, message }));
    }
    const title = input.title ?? NonBlankString.make(`Fork of ${name}`);
    const source: ForkSource = { session, owner, name, title };
    const history = yield* Effect.forEach(turns, (task) =>
      Effect.map(store.loadTaskTrace(task.id), (traces) => ({ task, traces })),
    );
    sessions.forking.set(chatSessionId, done);
    return { source, history, forkHarness: forkSession(forkRequestOf(source, sessionId)) };
  });

  const saveFork = Effect.fnUntraced(function* (
    source: ForkSource,
    history: Effect.Success<ReturnType<typeof prepare>>["history"],
    forkedSessionId: SessionId,
  ) {
    const id = ChatSessionId.make(`sess-${state.nextChatSessionNumber()}`);
    const now = yield* Clock.currentTimeMillis;
    const session = buildForkedChatSession(id, source, forkedSessionId, now);
    const copies = history.map(({ task, traces }, index) => ({
      task: copyTaskForFork(id, index, source, task, traces.length),
      traces,
    }));
    const copiedTasks = copies.map((copy) => copy.task);
    yield* store.saveForkedChatSession(session, copies);
    state.chatSessions.set(id, session);
    for (const task of copiedTasks) {
      state.tasks.set(task.id, task);
      state.settledRuns.add(task.id);
    }
    yield* state.publish(ChatSessionUpdated.make({ session }));
    for (const task of copiedTasks) yield* state.publish(TaskUpdated.make({ task }));
    return ForkChatSessionResult.make({ session, copiedTasks });
  }, Effect.uninterruptible);

  return Effect.fn("Orchestrator.forkChatSession")(function* (
    input: ForkChatSessionInput,
  ): Effect.fn.Return<ForkChatSessionResult, OrchestratorError> {
    const { chatSessionId } = input;
    yield* waitForClosingRun(chatSessionId);
    const done = yield* Deferred.make<void>();
    // The harness forks outside `sessionLock`; until it's done the source counts as being forked.
    return yield* Effect.gen(function* () {
      const { source, history, forkHarness } = yield* sessions.whenNotForking(
        () => [chatSessionId],
        prepare(input, done),
      );
      const forkedSessionId = yield* forkHarness.pipe(
        Effect.mapError(({ reason }) =>
          refuse(new ForkFailed({ chatSessionId, message: reason.message })),
        ),
      );
      return yield* state.sessionLock.withPermits(1)(saveFork(source, history, forkedSessionId));
    }).pipe(
      // Covers every step, so a fork stopped at any point never leaves its source locked.
      Effect.ensuring(
        Effect.gen(function* () {
          if (sessions.forking.get(chatSessionId) === done) sessions.forking.delete(chatSessionId);
          yield* Deferred.succeed(done, undefined);
          const owner = state.chatSessions.get(chatSessionId)?.owner;
          const botId = Predicate.isUndefined(owner) ? undefined : botIdOfOwner(owner);
          if (Predicate.isNotUndefined(botId)) yield* scheduleDrain(botId);
        }),
      ),
    );
  });
});
