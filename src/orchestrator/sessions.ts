import { Array as Arr, Clock, Deferred, Effect, Match, Option, Predicate, Struct } from "effect";
import {
  ClaudeTarget,
  DEFAULT_THINKING_LEVEL,
  GeminiTarget,
  type HarnessTarget,
  OpenCodeTarget,
  type SessionId,
  type SessionSetup,
} from "../harness/schema.ts";
import { settingsOfRole } from "./roles.ts";
import {
  type BotConfig,
  type BotId,
  BotSessionOwner,
  type BotSettings,
  ChatSession,
  ChatSessionBusy,
  ChatSessionId,
  ChatSessionNotOneOff,
  type ChatSessionOwner,
  type CreateChatSessionInput,
  OneOffSessionOwner,
  RoleNotFound,
  type SessionChoice,
  type TaskId,
  type TaskRecord,
  type UpdateChatSessionInput,
  type WorkTaskId,
  WorkTaskSessionOwner,
} from "./schema.ts";
import { refuse, type State } from "./state.ts";

export const withTargetSessionId = (
  target: HarnessTarget,
  sessionId: SessionId | undefined,
): HarnessTarget =>
  Match.value(target).pipe(
    Match.tagsExhaustive({
      Claude: (t) => ClaudeTarget.make({ ...t, sessionId }),
      Gemini: (t) => GeminiTarget.make({ ...t, sessionId }),
      OpenCode: (t) => OpenCodeTarget.make({ ...t, sessionId }),
    }),
  );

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
  return withTargetSessionId(wanted, current._tag === wanted._tag ? current.sessionId : undefined);
};

/** Whether moving to `next` starts a new harness conversation, which drops grants and an approved plan. */
const losesHarnessSession = (current: HarnessTarget, next: HarnessTarget): boolean =>
  current._tag !== next._tag ||
  (Predicate.isUndefined(next.sessionId) && Predicate.isNotUndefined(current.sessionId));

export const botIdOfOwner = (owner: ChatSessionOwner): BotId | undefined =>
  owner._tag === "OneOff" ? undefined : owner.botId;

/** A worker loads what its role says; a conversation you hold gets your whole setup. */
const setupFor = (owner: ChatSessionOwner, settings: BotSettings): SessionSetup =>
  owner._tag === "WorkTask" ? settings.workerSetup : "full";

export const makeSessions = (state: State) => {
  const { chatSessions, modifyChatSession } = state;
  /**
   * Sessions being forked by their harness right now. Operations touching the same session
   * wait outside `sessionLock` so unrelated sessions and bots are never blocked by a fork.
   */
  const forking = new Map<ChatSessionId, Deferred.Deferred<void>>();
  const forkAmong = (ids: ReadonlyArray<ChatSessionId>) =>
    ids.map((id) => forking.get(id)).find(Predicate.isNotUndefined);

  const idsOfBot = (botId: BotId) =>
    Array.from(chatSessions.values())
      .filter((session) => botIdOfOwner(session.owner) === botId)
      .map((session) => session.id);

  const waitForForks = (ids: () => ReadonlyArray<ChatSessionId>): Effect.Effect<void> =>
    Effect.suspend(() => {
      const fork = forkAmong(ids());
      return Predicate.isUndefined(fork)
        ? Effect.void
        : Effect.andThen(Deferred.await(fork), waitForForks(ids));
    });

  /** Runs `body` holding `sessionLock`, once none of the sessions is being forked. */
  const whenNotForking = <A, E, R>(
    ids: () => ReadonlyArray<ChatSessionId>,
    body: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      while (true) {
        yield* waitForForks(ids);
        const done = yield* state.sessionLock.withPermits(1)(
          Effect.suspend(() =>
            Predicate.isUndefined(forkAmong(ids())) ? Effect.asSome(body) : Effect.succeedNone,
          ),
        );
        if (Option.isSome(done)) return done.value;
      }
    });

  const allocate = Effect.fnUntraced(function* (
    fields: Pick<
      ChatSession,
      "projectId" | "owner" | "target" | "cwd" | "mode" | "setup" | "systemPrompt"
    >,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const session = ChatSession.make({
      ...fields,
      id: ChatSessionId.make(`sess-${state.nextChatSessionNumber()}`),
      target: withTargetSessionId(fields.target, undefined),
      archived: false,
      createdAt: now,
      updatedAt: now,
    });
    yield* state.addChatSession(session);
    return session;
  });

  const create = Effect.fn("Orchestrator.createChatSession")(function* (
    input: CreateChatSessionInput,
  ) {
    const { cwd } = yield* state.getProject(input.projectId);
    const { projectId, title, target, mode, systemPrompt } = input;
    const owner = OneOffSessionOwner.make({ title });
    return yield* allocate({ projectId, owner, target, cwd, mode, setup: "full", systemPrompt });
  });

  const archive = Effect.fn("Orchestrator.archiveChatSession")(function* (id: ChatSessionId) {
    return yield* whenNotForking(
      () => [id],
      Effect.gen(function* () {
        const existing = yield* state.getChatSession(id);
        yield* state.failIfSessionBusy(id);
        if (existing.archived) return existing;
        const archived = yield* modifyChatSession(id, (latest) => ({ ...latest, archived: true }));
        return archived ?? existing;
      }),
    );
  });

  const resetBot = Effect.fn("Orchestrator.resetBotSession")(function* (botId: BotId) {
    yield* whenNotForking(
      () => idsOfBot(botId),
      Effect.gen(function* () {
        yield* state.getBot(botId);
        yield* state.failIfBotBusy(botId);
        state.inboxes.delete(botId);
        const open = idsOfBot(botId).filter((id) => chatSessions.get(id)?.archived === false);
        yield* Effect.forEach(
          open,
          (id) => modifyChatSession(id, (session) => ({ ...session, archived: true })),
          { discard: true },
        ).pipe(Effect.uninterruptible);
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
    const wanted = {
      target,
      planApproved,
      // Shared read-only roles never leave plan mode; a bot with its own settings keeps
      // an approved plan's `default` mode for this conversation only.
      mode: bot.role._tag === "Own" && planApproved ? ("default" as const) : settings.mode,
      setup: setupFor(session.owner, settings),
      systemPrompt: settings.systemPrompt,
      grants: startsOver ? [] : session.grants,
    };
    const unchanged = Struct.keys(wanted).every((key) => session[key] === wanted[key]);
    // A turn in flight still reports its harness session for the target it began with.
    if (unchanged || state.activeSessionRuns.has(session.id)) return session;
    const updated = yield* modifyChatSession(session.id, (latest) => ({
      ...latest,
      ...wanted,
      // Without its harness session it starts afresh, so it has yet to see the notes.
      notesSeen: Predicate.isUndefined(target.sessionId) ? undefined : latest.notesSeen,
    }));
    return updated ?? session;
  });

  /** How a bot runs right now: its own settings, or its shared role's as they are now. */
  const settingsFor = Effect.fnUntraced(function* ({ role }: BotConfig) {
    if (role._tag === "Own") return settingsOfRole(role);
    const shared = state.roles.get(role.roleId);
    // Roles in use can't be removed, so this only fails if that ever slips.
    return Predicate.isUndefined(shared)
      ? yield* refuse(new RoleNotFound({ roleId: role.roleId }))
      : settingsOfRole(shared);
  });

  /** Same, for a session you write to directly; one-off sessions have no bot to follow. */
  const followBotRole = Effect.fnUntraced(function* (session: ChatSession) {
    const botId = botIdOfOwner(session.owner);
    const bot = Predicate.isUndefined(botId) ? undefined : state.bots.get(botId);
    if (session.archived || Predicate.isUndefined(bot)) return session;
    return yield* withSettings(session, bot, yield* settingsFor(bot));
  });

  /** The bot's session for a turn: see `SessionChoice`. Without a work task, its own conversation. */
  const resolveForBot = Effect.fnUntraced(function* (
    bot: BotConfig,
    workTaskId: WorkTaskId | undefined,
    choice: SessionChoice = "resume",
  ) {
    const settings = yield* settingsFor(bot);
    const project = yield* state.getProject(bot.projectId);
    const startFresh = (owner: ChatSessionOwner) =>
      allocate({
        projectId: bot.projectId,
        owner,
        target: bot.target,
        cwd: bot.cwd ?? project.cwd,
        mode: settings.mode,
        setup: setupFor(owner, settings),
        systemPrompt: settings.systemPrompt,
      });

    if (choice === "new" && Predicate.isNotUndefined(workTaskId)) {
      return yield* startFresh(WorkTaskSessionOwner.make({ botId: bot.id, workTaskId }));
    }
    const open = Array.from(chatSessions.values()).filter(
      (session) => !session.archived && botIdOfOwner(session.owner) === bot.id,
    );
    const worker = Arr.findLast(
      open,
      ({ owner }) => owner._tag === "WorkTask" && owner.workTaskId === workTaskId,
    );
    const reusable = Option.orElse(worker, () =>
      Arr.findLast(open, ({ owner }) => owner._tag === "Bot"),
    );
    return Option.isSome(reusable)
      ? yield* withSettings(reusable.value, bot, settings)
      : yield* startFresh(BotSessionOwner.make({ botId: bot.id }));
  });

  /** A run matching `ranHere` that hasn't fully finished yet. */
  const unsettledRun = (ranHere: (task: TaskRecord) => boolean): TaskId | undefined =>
    Array.from(state.tasks.values()).find(
      (task) => ranHere(task) && !state.settledRuns.has(task.id),
    )?.id;

  /** Drops deleted sessions and runs, once the store has. */
  const forget = (ids: ReadonlyArray<ChatSessionId>, ranHere: (task: TaskRecord) => boolean) => {
    for (const id of ids) chatSessions.delete(id);
    for (const task of Array.from(state.tasks.values())) {
      if (ranHere(task)) state.tasks.delete(task.id);
    }
  };

  const getOneOff = Effect.fnUntraced(function* (id: ChatSessionId) {
    const session = yield* state.getChatSession(id);
    if (session.owner._tag !== "OneOff") {
      return yield* refuse(new ChatSessionNotOneOff({ chatSessionId: id }));
    }
    return session;
  });

  const update = Effect.fn("Orchestrator.updateChatSession")(function* (
    input: UpdateChatSessionInput,
  ) {
    const id = input.chatSessionId;
    return yield* whenNotForking(
      () => [id],
      Effect.gen(function* () {
        const existing = yield* getOneOff(id);
        // A turn in flight reports its harness session for the target it began with.
        if (retarget(existing.target, input.target) !== existing.target) {
          yield* state.failIfSessionBusy(id);
        }
        // From the latest copy: a running turn may have just recorded its session.
        const updated = yield* modifyChatSession(id, (latest) => {
          const target = retarget(latest.target, input.target);
          const startsOver = losesHarnessSession(latest.target, target);
          return {
            ...latest,
            owner: OneOffSessionOwner.make({ title: input.title }),
            target,
            grants: startsOver ? [] : latest.grants,
            planApproved: !startsOver && latest.planApproved,
            // The approval covered the old conversation only; the new one plans again.
            mode: startsOver && latest.planApproved ? "plan" : latest.mode,
          };
        });
        return updated ?? existing;
      }),
    );
  });

  const remove = Effect.fn("Orchestrator.deleteChatSession")(function* (id: ChatSessionId) {
    yield* whenNotForking(
      () => [id],
      Effect.gen(function* () {
        yield* getOneOff(id);
        const ranHere = (task: TaskRecord) => task.owner.chatSessionId === id;
        const activeTaskId = unsettledRun(ranHere);
        if (Predicate.isNotUndefined(activeTaskId)) {
          return yield* refuse(new ChatSessionBusy({ chatSessionId: id, activeTaskId }));
        }
        yield* state.store
          .deleteChatSession(id)
          .pipe(Effect.andThen(Effect.sync(() => forget([id], ranHere))), Effect.uninterruptible);
      }),
    );
  });

  return {
    forking,
    forkAmong,
    idsOfBot,
    waitForForks,
    whenNotForking,
    create,
    archive,
    resetBot,
    followBotRole,
    resolveForBot,
    unsettledRun,
    forget,
    update,
    remove,
  };
};
export type Sessions = ReturnType<typeof makeSessions>;
