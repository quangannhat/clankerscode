import { Array as Arr, Effect, Predicate, Semaphore } from "effect";
import {
  BotBusy,
  BotConfig,
  type BotId,
  BotNotesChanged,
  type BotNotesEdit,
  DuplicateBot,
  DuplicateProject,
  type ProjectConfig,
  Role,
  RoleId,
  type RoleInput,
  RoleInUse,
  RoleNotFound,
  RoleRemoved,
  RoleSaved,
  type TaskId,
  TaskNotFound,
  type TaskRecord,
  type UpdateBotInput,
} from "./schema.ts";
import { type Sessions, withTargetSessionId } from "./sessions.ts";
import { refuse, type State } from "./state.ts";
import type { WorkTasks } from "./workTasks.ts";

/** Projects, roles and bots. */
export const makeRegistry = Effect.fnUntraced(function* (
  state: State,
  sessions: Sessions,
  workTasks: WorkTasks,
) {
  const { projects, roles, bots, store } = state;
  /** A bot's role can't go away between checking it and using it. */
  const rolesLock = yield* Semaphore.make(1);

  const registerProject = Effect.fn("Orchestrator.registerProject")(function* (
    project: ProjectConfig,
  ) {
    if (projects.has(project.id)) {
      return yield* refuse(new DuplicateProject({ projectId: project.id }));
    }
    projects.set(project.id, project);
    yield* store.saveProject(project);
  });

  const failIfNoRole = Effect.fnUntraced(function* (roleId: RoleId) {
    if (!roles.has(roleId)) return yield* refuse(new RoleNotFound({ roleId }));
  });

  const registerBot = Effect.fn("Orchestrator.registerBot")(function* (bot: BotConfig) {
    yield* state.getProject(bot.projectId);
    if (bot.role._tag === "Shared") yield* failIfNoRole(bot.role.roleId);
    if (bots.has(bot.id)) return yield* refuse(new DuplicateBot({ botId: bot.id }));
    bots.set(bot.id, bot);
    yield* store.saveBot(bot);
  }, rolesLock.withPermits(1));

  const saveRole = Effect.fnUntraced(function* (role: Role) {
    yield* store.saveRole(role);
    roles.set(role.id, role);
    yield* state.publish(RoleSaved.make({ role }));
  });

  const createRole = Effect.fn("Orchestrator.createRole")(function* (input: RoleInput) {
    const role = Role.make({ ...input, id: RoleId.make(`role-${state.nextRoleNumber()}`) });
    yield* saveRole(role);
    return role;
  }, rolesLock.withPermits(1));

  const updateRole = Effect.fn("Orchestrator.updateRole")(function* (role: Role) {
    yield* failIfNoRole(role.id);
    yield* saveRole(role);
  }, rolesLock.withPermits(1));

  const removeRole = Effect.fn("Orchestrator.removeRole")(function* (roleId: RoleId) {
    yield* failIfNoRole(roleId);
    const botIds = Array.from(bots.values())
      .filter((bot) => bot.role._tag === "Shared" && bot.role.roleId === roleId)
      .map((bot) => bot.id);
    if (Arr.isReadonlyArrayNonEmpty(botIds)) {
      return yield* refuse(new RoleInUse({ roleId, botIds }));
    }
    yield* store.deleteRole(roleId);
    roles.delete(roleId);
    yield* state.publish(RoleRemoved.make({ roleId }));
  }, rolesLock.withPermits(1));

  const editedNotes = Effect.fnUntraced(function* (bot: BotConfig, edit: BotNotesEdit) {
    if (bot.notes !== edit.before) {
      return yield* refuse(new BotNotesChanged({ botId: bot.id, current: bot.notes }));
    }
    return edit.after;
  });

  const updateBot = Effect.fn("Orchestrator.updateBot")(function* (input: UpdateBotInput) {
    const bot = yield* state.getBot(input.botId);
    const updated = BotConfig.make({
      ...bot,
      name: input.name,
      target: withTargetSessionId(input.target, undefined),
      notes: Predicate.isUndefined(input.notes) ? bot.notes : yield* editedNotes(bot, input.notes),
    });
    yield* state.saveBot(updated);
    return updated;
  }, state.sessionLock.withPermits(1));

  const updateNotes = Effect.fn("Orchestrator.updateNotes")(function* (
    runId: TaskId,
    notes: string,
  ) {
    const { owner } = yield* state.getTask(runId);
    if (owner._tag !== "Bot") return yield* refuse(new TaskNotFound({ taskId: runId }));
    const bot = yield* state.getBot(owner.botId);
    const { chatSessionId } = owner;
    const markSeen = (notesSeen: string) =>
      Predicate.isUndefined(chatSessionId)
        ? Effect.void
        : state.modifyChatSession(chatSessionId, (session) => ({ ...session, notesSeen }));
    const seen = Predicate.isUndefined(chatSessionId)
      ? undefined
      : state.chatSessions.get(chatSessionId)?.notesSeen;
    yield* editedNotes(bot, { before: seen ?? "", after: notes }).pipe(
      Effect.tapError(() => markSeen(bot.notes)),
    );
    yield* state
      .saveBot(BotConfig.make({ ...bot, notes }))
      .pipe(Effect.andThen(markSeen(notes)), Effect.uninterruptible);
  }, state.sessionLock.withPermits(1));

  const removeBot = Effect.fn("Orchestrator.removeBot")(function* (botId: BotId) {
    yield* sessions.whenNotForking(
      () => sessions.idsOfBot(botId),
      Effect.gen(function* () {
        const bot = yield* state.getBot(botId);
        const sessionIds = sessions.idsOfBot(botId);
        const ranHere = ({ owner }: TaskRecord) =>
          (owner._tag === "Bot" && owner.botId === botId) ||
          sessionIds.some((id) => id === owner.chatSessionId);
        const activeTaskId = sessions.unsettledRun(ranHere);
        if (Predicate.isNotUndefined(activeTaskId)) {
          return yield* refuse(new BotBusy({ botId, activeTaskId }));
        }
        yield* Effect.gen(function* () {
          yield* store.deleteBot(botId, sessionIds);
          bots.delete(botId);
          state.inboxes.delete(botId);
          state.dropCallbacksTo(botId);
          sessions.forget(sessionIds, ranHere);
          yield* workTasks.releaseFrom(bot);
        }).pipe(Effect.uninterruptible);
      }),
    );
  });

  return {
    registerProject,
    registerBot,
    createRole,
    updateRole,
    removeRole,
    updateBot,
    updateNotes,
    removeBot,
  };
});
