import {
  Array as Arr,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  FiberSet,
  Match,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect";
import { NonBlankString } from "../harness/schema.ts";
import {
  AutoTurnLimitReached,
  BotActor,
  type BotConfig,
  type BotId,
  BotMessageDelivered,
  type BotMessageDelivery,
  BotMessageQueued,
  BotNotFound,
  type ChatSession,
  type DelegateTaskInput,
  type DispatchWorkTaskInput,
  OrchestratorError,
  type SendBotMessageInput,
  type SendToChatSessionInput,
  type SessionChoice,
  type TaskId,
  type WorkTask,
  type WorkTaskActor,
  WorkTaskBusy,
  type WorkTaskId,
  WorkTaskNoteActivity,
  WorkTaskNotFound,
} from "./schema.ts";
import type { Sessions } from "./sessions.ts";
import {
  type BotInboxItem,
  type DelegationCallback,
  type DelegationResult,
  refuse,
  type State,
  type TerminalTaskState,
} from "./state.ts";
import type { OnRunEnded, Turns } from "./turns.ts";
import { applyDispatch, buildWorkTaskPrompt, finalAnswer, type WorkTasks } from "./workTasks.ts";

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

/** What a waiting bot gets back. `StillRunning` results arrive in its inbox later. */
export type DelegationReply =
  | ({ readonly _tag: "Finished"; readonly workTask: WorkTask } & DelegationResult)
  | { readonly _tag: "StillRunning"; readonly workTask: WorkTask };

const decodeNonBlank = Schema.decodeUnknownEffect(NonBlankString);

const MAX_INBOX_SUMMARY = 4000;

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}… (cut short)` : text;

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
  const status = Predicate.isUndefined(workTask) ? "" : `[${workTask.status}] `;
  const activity = workTask?.activity ?? [];
  // Only consider notes posted after this run's Dispatched entry so stale notes never leak.
  const latestNote = Arr.findLastIndex(
    activity,
    (e) => e._tag === "Dispatched" && e.runId === runId,
  ).pipe(
    Option.flatMap((dispatched) =>
      Arr.findLast(
        activity.slice(dispatched + 1),
        (e): e is typeof WorkTaskNoteActivity.Type =>
          e._tag === "Note" && e.actor._tag !== "System",
      ),
    ),
    Option.match({ onNone: () => "Completed.", onSome: (note) => note.text }),
  );
  const summary = Match.type<TerminalTaskState>().pipe(
    Match.tagsExhaustive({
      Done: (s) => finalAnswer(s) || latestNote,
      Failed: (s) => `Failed: ${s.error}`,
      Cancelled: () => "Cancelled.",
    }),
  )(state);
  return { outcome: state._tag, summary: `${status}${summary}` };
};

/** Items with the same key are answered in one turn, in the same session. */
const destinationOf = (item: BotInboxItem): string => {
  if (item._tag === "DelegationCompleted" && Predicate.isNotUndefined(item.targetSessionId)) {
    return `session:${item.targetSessionId}`;
  }
  return Predicate.isUndefined(item.workTaskId) ? "bot" : `wt:${item.workTaskId}`;
};

/** Gets turns started: from messages, by bots handing out work, and from bots' inboxes. */
export const makeDelegation = Effect.fnUntraced(function* (
  state: State,
  sessions: Sessions,
  workTasks: WorkTasks,
  turns: Turns,
) {
  const { autoTurns, callbacks, inboxes } = state;
  const limit = yield* MaxAutoBotTurns;
  const maxWait = yield* MaxDelegationWait;
  const background = yield* FiberSet.make<void>();

  const autoTurnsOf = (bot: BotConfig) => autoTurns.get(bot.projectId) ?? 0;
  const failIfOverLimit = Effect.fnUntraced(function* (bot: BotConfig) {
    if (autoTurnsOf(bot) >= limit) {
      return yield* refuse(new AutoTurnLimitReached({ botId: bot.id, limit }));
    }
  });

  const sessionForItem = Effect.fnUntraced(function* (bot: BotConfig, item: BotInboxItem) {
    if (item._tag === "PeerMessage") return yield* sessions.resolveForBot(bot, item.workTaskId);
    if (Predicate.isUndefined(item.targetSessionId)) {
      return yield* sessions.resolveForBot(bot, undefined);
    }
    const existing = state.chatSessions.get(item.targetSessionId);
    return Predicate.isNotUndefined(existing) && !existing.archived
      ? yield* sessions.followBotRole(existing)
      : yield* sessions.resolveForBot(bot, item.workTaskId);
  });

  /** Starts a turn on the bot's oldest waiting items, if it's free. Call it holding `sessionLock`. */
  const drainInbox = Effect.fnUntraced(function* (
    botId: BotId,
  ): Effect.fn.Return<Option.Option<TaskId>> {
    const bot = state.bots.get(botId);
    if (Predicate.isUndefined(bot) || state.activeBotRuns.has(botId)) return Option.none();
    // A turn now could end up half inside the fork; the fork drains the inbox when done.
    if (Predicate.isNotUndefined(sessions.forkAmong(sessions.idsOfBot(botId)))) {
      return Option.none();
    }
    if (autoTurnsOf(bot) >= limit) {
      yield* Effect.logWarning(
        `Project ${bot.projectId} reached auto-turn limit (${limit}); holding inbox for ${botId} until human input.`,
      );
      return Option.none();
    }
    const items = inboxes.get(botId) ?? [];
    const first = items[0];
    if (Predicate.isUndefined(first)) return Option.none();
    const joins = (item: BotInboxItem) => destinationOf(item) === destinationOf(first);
    const batch = items.filter(joins);
    inboxes.set(
      botId,
      items.filter((item) => !joins(item)),
    );
    const prompt = yield* decodeNonBlank(formatInboxPrompt(batch, state.bots)).pipe(Effect.orDie);
    const started = yield* sessionForItem(bot, first).pipe(
      Effect.flatMap((session) => turns.start(session, prompt)),
      Effect.option,
    );
    if (Option.isSome(started)) autoTurns.set(bot.projectId, autoTurnsOf(bot) + 1);
    else inboxes.set(botId, [...batch, ...(inboxes.get(botId) ?? [])]);
    return started;
  }, Effect.uninterruptible);

  const scheduleDrain = (botId: BotId): Effect.Effect<void> =>
    FiberSet.run(
      background,
      state.sessionLock.withPermits(1)(drainInbox(botId)).pipe(Effect.asVoid),
    ).pipe(Effect.asVoid);

  const enqueue = (botId: BotId, item: BotInboxItem): number => {
    const items = [...(inboxes.get(botId) ?? []), item];
    inboxes.set(botId, items);
    return items.length;
  };

  /** Reports a handed-out run to whoever is waiting for it, and lets its bot get to its inbox. */
  const onRunEnded: OnRunEnded = Effect.fnUntraced(function* ({ id, owner }, ended) {
    if (owner._tag !== "Bot") return;
    const pending = callbacks.get(id);
    if (Predicate.isNotUndefined(pending)) {
      const { callerBotId, callerChatSessionId, workTaskId } = pending;
      const result = summarizeDelegationOutcome(ended, id, state.workTasks.get(workTaskId));
      // Answer the waiter before removing the callback: `stopWaiting` relies on it.
      if (Predicate.isNotUndefined(pending.waiter)) {
        yield* Deferred.succeed(pending.waiter, result);
      }
      // Read again: the caller may have stopped waiting just now, or been cancelled.
      const callback = callbacks.get(id);
      callbacks.delete(id);
      if (Predicate.isNotUndefined(callback) && Predicate.isUndefined(callback.waiter)) {
        enqueue(callerBotId, {
          _tag: "DelegationCompleted",
          fromBotId: owner.botId,
          workTaskId,
          runId: id,
          targetSessionId: callerChatSessionId,
          ...result,
        });
        yield* scheduleDrain(callerBotId);
      }
    }
    if (ended._tag !== "Cancelled" && (inboxes.get(owner.botId) ?? []).length > 0) {
      yield* scheduleDrain(owner.botId);
    }
  });

  const sendToChatSession = Effect.fn("Orchestrator.sendToChatSession")(function* ({
    chatSessionId,
    prompt,
  }: SendToChatSessionInput) {
    return yield* sessions.whenNotForking(
      () => [chatSessionId],
      Effect.gen(function* () {
        const session: ChatSession = yield* sessions.followBotRole(
          yield* state.getChatSession(chatSessionId),
        );
        if (session.owner._tag !== "OneOff") autoTurns.set(session.projectId, 0);
        return yield* turns.start(session, prompt);
      }),
    );
  });

  const startBotTurn = (
    botId: BotId,
    prompt: NonBlankString,
    workTaskId?: WorkTaskId,
    choice?: SessionChoice,
    callback?: DelegationCallback,
  ) =>
    sessions.whenNotForking(
      () => sessions.idsOfBot(botId),
      Effect.gen(function* () {
        const bot = yield* state.getBot(botId);
        yield* state.failIfBotBusy(botId);
        // A person starting a turn gives the project's bots their full allowance again.
        if (Predicate.isUndefined(callback)) autoTurns.set(bot.projectId, 0);
        else yield* failIfOverLimit(bot);
        const session = yield* sessions.resolveForBot(bot, workTaskId, choice);
        const taskId = yield* turns.start(session, prompt, callback);
        if (Predicate.isNotUndefined(callback)) {
          autoTurns.set(bot.projectId, autoTurnsOf(bot) + 1);
        }
        return taskId;
      }),
    );

  const delegateTask = Effect.fn("Orchestrator.delegateTask")((input: DelegateTaskInput) =>
    startBotTurn(input.botId, input.prompt),
  );

  const sendBotMessage = Effect.fn("Orchestrator.sendBotMessage")(function* ({
    fromBotId,
    toBotId,
    message,
    workTaskId,
  }: SendBotMessageInput): Effect.fn.Return<BotMessageDelivery, OrchestratorError> {
    const { projectId } = yield* state.getBot(fromBotId);
    const toBot = yield* state.getBot(toBotId);
    if (toBot.projectId !== projectId) return yield* refuse(new BotNotFound({ botId: toBotId }));
    if (Predicate.isNotUndefined(workTaskId)) {
      const workTask = yield* state.getWorkTask(workTaskId);
      if (workTask.projectId !== projectId) {
        return yield* refuse(new WorkTaskNotFound({ workTaskId }));
      }
    }
    yield* failIfOverLimit(toBot);
    const queueDepth = enqueue(toBotId, {
      _tag: "PeerMessage",
      fromBotId,
      text: message,
      workTaskId,
    });
    return Option.match(yield* drainInbox(toBotId), {
      onNone: () => BotMessageQueued.make({ queueDepth }),
      onSome: (runId) => BotMessageDelivered.make({ runId }),
    });
  }, state.sessionLock.withPermits(1));

  const dispatch = Effect.fnUntraced(
    function* (
      { workTaskId, botId, note, session }: DispatchWorkTaskInput,
      actor: WorkTaskActor,
      waiter?: Deferred.Deferred<DelegationResult>,
    ) {
      const current = yield* state.getWorkTask(workTaskId);
      const bot = yield* state.getBot(botId);
      if (bot.projectId !== current.projectId) return yield* refuse(new BotNotFound({ botId }));
      const active = workTasks.activeRunOf(current);
      const handsOff = (runBy: BotId) => actor._tag === "Bot" && actor.botId === runBy;
      if (Option.isSome(active) && !handsOff(active.value.botId)) {
        return yield* refuse(new WorkTaskBusy({ workTaskId, activeRunId: active.value.runId }));
      }
      const prompt = yield* decodeNonBlank(buildWorkTaskPrompt(current, note)).pipe(Effect.orDie);
      let callback: DelegationCallback | undefined;
      if (actor._tag === "Bot") {
        const callerRunId = state.activeBotRuns.get(actor.botId);
        callback = {
          callerBotId: actor.botId,
          callerChatSessionId: Predicate.isUndefined(callerRunId)
            ? undefined
            : state.tasks.get(callerRunId)?.owner.chatSessionId,
          workTaskId,
          waiter,
        };
      }
      const taskId = yield* startBotTurn(botId, prompt, workTaskId, session, callback);
      const now = yield* Clock.currentTimeMillis;
      const dispatched = yield* state.modifyWorkTask(workTaskId, (latest) =>
        Result.succeed(applyDispatch(latest, botId, taskId, actor, now, note)),
      );
      // If the run finished before `Dispatched` was recorded, settle it now.
      yield* workTasks.settleRun(taskId);
      return { workTask: state.workTasks.get(workTaskId) ?? dispatched, taskId };
    },
    (body, input) =>
      // Wait here first: the lock is shared by every project.
      sessions
        .waitForForks(() => sessions.idsOfBot(input.botId))
        .pipe(Effect.andThen(workTasks.dispatchLock.withPermits(1)(body))),
  );

  const dispatchWorkTask = Effect.fn("Orchestrator.dispatchWorkTask")(
    (input: DispatchWorkTaskInput, actor: WorkTaskActor) => dispatch(input, actor),
  );

  /**
   * Sends the run's result to the caller's inbox instead of a waiter. False if the
   * callback is gone: the waiter was already answered, or the caller was cancelled.
   */
  const stopWaiting = (runId: TaskId) =>
    Effect.sync(() => {
      const callback = callbacks.get(runId);
      if (Predicate.isUndefined(callback)) return false;
      callbacks.set(runId, { ...callback, waiter: undefined });
      return true;
    });

  const delegateAndWait = Effect.fn("Orchestrator.delegateAndWait")(function* (
    input: DispatchWorkTaskInput,
    callerBotId: BotId,
  ) {
    const waiter = yield* Deferred.make<DelegationResult>();
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { taskId } = yield* dispatch(input, BotActor.make({ botId: callerBotId }), waiter);
        const inTime = yield* restore(
          Deferred.await(waiter).pipe(Effect.timeoutOption(maxWait)),
        ).pipe(Effect.onInterrupt(() => stopWaiting(taskId)));
        if (Option.isNone(inTime)) {
          const handedToInbox = yield* stopWaiting(taskId);
          if (handedToInbox || !(yield* Deferred.isDone(waiter))) {
            const workTask = yield* state.getWorkTask(input.workTaskId);
            return { _tag: "StillRunning" as const, workTask };
          }
        }
        const result = yield* Deferred.await(waiter);
        const workTask = yield* state.getWorkTask(input.workTaskId);
        return { _tag: "Finished" as const, workTask, ...result };
      }),
    );
  });

  return {
    scheduleDrain,
    onRunEnded,
    sendToChatSession,
    delegateTask,
    sendBotMessage,
    dispatchWorkTask,
    delegateAndWait,
  };
});
