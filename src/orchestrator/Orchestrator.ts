import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  FiberMap,
  Layer,
  Match,
  Option,
  Predicate,
  PubSub,
  Ref,
  Schema,
  Stream,
} from "effect";
import { HarnessAdapter, type ApprovalHandler } from "../harness/HarnessAdapter.ts";
import {
  ClaudeTarget,
  GeminiTarget,
  type ApprovalDecision,
  type HarnessError,
  type HarnessEvent,
  type HarnessTarget,
  type NonBlankString,
  type SessionId,
  type TurnRequest,
} from "../harness/schema.ts";
import {
  ApprovalId,
  ApprovalNotFound,
  ApprovalRequested,
  ApprovalResolved,
  BotBusy,
  BotNotFound,
  DuplicateBot,
  DuplicateProject,
  OrchestratorError,
  PendingApproval,
  ProjectNotFound,
  TaskCancelled,
  TaskDone,
  TaskFailed,
  TaskId,
  TaskNotFound,
  TaskRecord,
  TaskRunning,
  TaskTextDelta,
  TaskToolFinished,
  TaskToolStarted,
  TaskUpdated,
  TaskWaitingApproval,
  type BotConfig,
  type BotId,
  type DelegateTaskInput,
  type OrchestratorEvent,
  type ProjectConfig,
  type ProjectId,
  type TaskState,
} from "./schema.ts";
import { OrchestratorStore } from "./Store.ts";

export type { DelegateTaskInput };

const decodeTaskId = Schema.decodeUnknownEffect(TaskId);
const decodeApprovalId = Schema.decodeUnknownEffect(ApprovalId);

const withSessionId = (target: HarnessTarget, sessionId: SessionId): HarnessTarget =>
  Match.type<HarnessTarget>().pipe(
    Match.tagsExhaustive({
      Claude: (t) => ClaudeTarget.make({ model: t.model, sessionId }),
      Gemini: (t) => GeminiTarget.make({ model: t.model, sessionId }),
    }),
  )(target);

const buildTurnRequest = (
  bot: BotConfig,
  cwd: NonBlankString,
  prompt: NonBlankString,
): TurnRequest =>
  Predicate.isNotUndefined(bot.systemPrompt)
    ? {
        target: bot.target,
        prompt,
        cwd,
        mode: bot.mode,
        systemPrompt: bot.systemPrompt,
      }
    : {
        target: bot.target,
        prompt,
        cwd,
        mode: bot.mode,
      };

const isTerminalState = (state: TaskState): boolean =>
  state._tag === "Done" || state._tag === "Failed" || state._tag === "Cancelled";

const formatFailureCause = (cause: Cause.Cause<HarnessError>): string => {
  const errOpt = Cause.findErrorOption(cause);
  if (Option.isSome(errOpt)) {
    return errOpt.value.reason.message;
  }
  const defect = Cause.squash(cause);
  return Predicate.isError(defect) ? defect.message : String(defect);
};

const makeRunningState = (
  assignedBotId: BotId,
  prompt: NonBlankString,
  session: Option.Option<SessionId>,
) =>
  Option.isSome(session)
    ? TaskRunning.make({ assignedBotId, prompt, sessionId: session.value })
    : TaskRunning.make({ assignedBotId, prompt });

const makeWaitingOrRunningState = (
  assignedBotId: BotId,
  prompt: NonBlankString,
  pendingApprovals: ReadonlyArray<PendingApproval>,
  session: Option.Option<SessionId>,
): TaskState => {
  const [first, ...rest] = pendingApprovals;
  if (Predicate.isUndefined(first)) {
    return makeRunningState(assignedBotId, prompt, session);
  }
  const approvals: [PendingApproval, ...Array<PendingApproval>] = [first, ...rest];
  return Option.isSome(session)
    ? TaskWaitingApproval.make({ assignedBotId, prompt, approvals, sessionId: session.value })
    : TaskWaitingApproval.make({ assignedBotId, prompt, approvals });
};

const makeFailedState = (
  assignedBotId: BotId,
  prompt: NonBlankString,
  error: string,
  output: string,
  session: Option.Option<SessionId>,
) =>
  Option.isSome(session)
    ? TaskFailed.make({ assignedBotId, prompt, error, output, sessionId: session.value })
    : TaskFailed.make({ assignedBotId, prompt, error, output });

const makeCancelledState = (
  assignedBotId: BotId,
  prompt: NonBlankString,
  output: string,
  session: Option.Option<SessionId>,
) =>
  Option.isSome(session)
    ? TaskCancelled.make({ assignedBotId, prompt, output, sessionId: session.value })
    : TaskCancelled.make({ assignedBotId, prompt, output });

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
    readonly delegateTask: (input: DelegateTaskInput) => Effect.Effect<TaskId, OrchestratorError>;
    readonly getTask: (taskId: TaskId) => Effect.Effect<TaskRecord, OrchestratorError>;
    readonly listTasks: () => Effect.Effect<ReadonlyArray<TaskRecord>>;
    readonly waitTask: (taskId: TaskId) => Effect.Effect<TaskRecord, OrchestratorError>;
    readonly cancelTask: (taskId: TaskId) => Effect.Effect<void, OrchestratorError>;
    readonly resolveApproval: (
      approvalId: ApprovalId,
      decision: ApprovalDecision,
    ) => Effect.Effect<void, OrchestratorError>;
    readonly events: Stream.Stream<OrchestratorEvent>;
  }
>()("clankerscode/orchestrator/Orchestrator") {
  static readonly layer: Layer.Layer<Orchestrator, never, HarnessAdapter | OrchestratorStore> =
    Layer.effect(
      Orchestrator,
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        const store = yield* OrchestratorStore;
        const snapshot = yield* store.loadSnapshot();

        const initialTasks = new Map<TaskId, TaskRecord>();
        for (const task of snapshot.tasks) {
          if (task.state._tag === "Running" || task.state._tag === "WaitingApproval") {
            const interrupted = TaskRecord.make({
              id: task.id,
              state: makeFailedState(
                task.state.assignedBotId,
                task.state.prompt,
                "Interrupted by server restart",
                "",
                Option.fromUndefinedOr(task.state.sessionId),
              ),
            });
            yield* store.saveTask(interrupted);
            initialTasks.set(task.id, interrupted);
          } else {
            initialTasks.set(task.id, task);
          }
        }

        const projectsRef = yield* Ref.make<ReadonlyMap<ProjectId, ProjectConfig>>(
          new Map(snapshot.projects.map((p) => [p.id, p])),
        );
        const botsRef = yield* Ref.make<ReadonlyMap<BotId, BotConfig>>(
          new Map(snapshot.bots.map((b) => [b.id, b])),
        );
        const tasksRef = yield* Ref.make<ReadonlyMap<TaskId, TaskRecord>>(initialTasks);
        const activeBotTasksRef = yield* Ref.make<ReadonlyMap<BotId, TaskId>>(new Map());
        const approvalsRef = yield* Ref.make<
          ReadonlyMap<ApprovalId, Deferred.Deferred<ApprovalDecision>>
        >(new Map());
        const completionsRef = yield* Ref.make<ReadonlyMap<TaskId, Deferred.Deferred<TaskRecord>>>(
          new Map(),
        );
        const counterRef = yield* Ref.make(snapshot.nextCounter);
        const fibers = yield* FiberMap.make<TaskId>();
        const pubsub = yield* PubSub.unbounded<OrchestratorEvent>();

        const nextCounter = Ref.updateAndGet(counterRef, (n) => n + 1);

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

        /**
         * Monotonic task state transition: once a task reaches a terminal state
         * (`Done`, `Failed`, `Cancelled`), it is immutable and cannot be overwritten.
         */
        const transitionTask = Effect.fnUntraced(function* (
          taskId: TaskId,
          nextState: TaskState,
        ): Effect.fn.Return<Option.Option<TaskRecord>> {
          const updated = yield* Ref.modify(tasksRef, (m) => {
            const existing = m.get(taskId);
            if (Predicate.isNotUndefined(existing) && isTerminalState(existing.state)) {
              return [Option.none<TaskRecord>(), m] as const;
            }
            const record = TaskRecord.make({ id: taskId, state: nextState });
            const next = new Map(m);
            next.set(taskId, record);
            return [Option.some(record), next] as const;
          });

          if (Option.isSome(updated)) {
            yield* store.saveTask(updated.value);
            yield* PubSub.publish(pubsub, TaskUpdated.make({ task: updated.value }));
            if (isTerminalState(nextState)) {
              const completions = yield* Ref.get(completionsRef);
              const completion = completions.get(taskId);
              if (Predicate.isNotUndefined(completion)) {
                yield* Deferred.succeed(completion, updated.value);
              }
            }
          }
          return updated;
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
        });

        const listBots = Effect.fn("Orchestrator.listBots")(function* () {
          const bots = yield* Ref.get(botsRef);
          return Array.from(bots.values());
        });

        const getTask = Effect.fn("Orchestrator.getTask")(function* (taskId: TaskId) {
          const tasks = yield* Ref.get(tasksRef);
          const task = tasks.get(taskId);
          if (Predicate.isUndefined(task)) {
            return yield* new OrchestratorError({ reason: new TaskNotFound({ taskId }) });
          }
          return task;
        });

        const listTasks = Effect.fn("Orchestrator.listTasks")(function* () {
          const tasks = yield* Ref.get(tasksRef);
          return Array.from(tasks.values());
        });

        const waitTask = Effect.fn("Orchestrator.waitTask")(function* (taskId: TaskId) {
          const tasks = yield* Ref.get(tasksRef);
          const existing = tasks.get(taskId);
          if (Predicate.isNotUndefined(existing) && isTerminalState(existing.state)) {
            return existing;
          }
          const completions = yield* Ref.get(completionsRef);
          const completion = completions.get(taskId);
          if (Predicate.isUndefined(completion)) {
            return yield* new OrchestratorError({ reason: new TaskNotFound({ taskId }) });
          }
          return yield* Deferred.await(completion);
        });

        const resolveApproval = Effect.fn("Orchestrator.resolveApproval")(function* (
          approvalId: ApprovalId,
          decision: ApprovalDecision,
        ) {
          const deferred = yield* Ref.modify(approvalsRef, (m) => {
            const found = m.get(approvalId);
            if (Predicate.isUndefined(found)) return [undefined, m] as const;
            const next = new Map(m);
            next.delete(approvalId);
            return [found, next] as const;
          });
          if (Predicate.isUndefined(deferred)) {
            return yield* new OrchestratorError({
              reason: new ApprovalNotFound({ approvalId }),
            });
          }
          yield* Deferred.succeed(deferred, decision);
          yield* PubSub.publish(pubsub, ApprovalResolved.make({ approvalId, decision }));
        });

        const runTaskFiber = Effect.fnUntraced(function* (
          taskId: TaskId,
          bot: BotConfig,
          cwd: NonBlankString,
          prompt: NonBlankString,
        ) {
          const outputRef = yield* Ref.make("");
          const sessionRef = yield* Ref.make(Option.fromUndefinedOr(bot.target.sessionId));
          const taskApprovalsRef = yield* Ref.make<ReadonlyMap<ApprovalId, PendingApproval>>(
            new Map(),
          );

          const syncApprovalState = Effect.fnUntraced(function* () {
            const [pendingMap, session] = yield* Effect.all([
              Ref.get(taskApprovalsRef),
              Ref.get(sessionRef),
            ]);
            const nextState = makeWaitingOrRunningState(
              bot.id,
              prompt,
              Array.from(pendingMap.values()),
              session,
            );
            yield* transitionTask(taskId, nextState);
          });

          const onApproval: ApprovalHandler = (approvalPrompt) =>
            Effect.gen(function* () {
              const seq = yield* nextCounter;
              const approvalId = yield* decodeApprovalId(`approval-${seq}`).pipe(Effect.orDie);
              const deferred = yield* Deferred.make<ApprovalDecision>();

              const approval = PendingApproval.make({
                id: approvalId,
                taskId,
                botId: bot.id,
                toolName: approvalPrompt.toolName,
                input: approvalPrompt.input,
              });

              yield* mapSet(approvalsRef, approvalId, deferred);
              yield* mapSet(taskApprovalsRef, approvalId, approval);
              yield* syncApprovalState();
              yield* PubSub.publish(pubsub, ApprovalRequested.make({ approval }));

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
                  const updatedBot = yield* Ref.modify(botsRef, (m) => {
                    const current = m.get(bot.id);
                    if (Predicate.isUndefined(current))
                      return [Option.none<BotConfig>(), m] as const;
                    const nextBot: BotConfig = {
                      ...current,
                      target: withSessionId(current.target, e.sessionId),
                    };
                    const next = new Map(m);
                    next.set(bot.id, nextBot);
                    return [Option.some(nextBot), next] as const;
                  });
                  if (Option.isSome(updatedBot)) {
                    yield* store.saveBot(updatedBot.value);
                  }
                }),
              TextDelta: (e) =>
                Effect.gen(function* () {
                  yield* Ref.update(outputRef, (s) => `${s}${e.text}`);
                  yield* PubSub.publish(pubsub, TaskTextDelta.make({ taskId, text: e.text }));
                }),
              ToolStarted: (e) =>
                PubSub.publish(
                  pubsub,
                  TaskToolStarted.make({ taskId, toolCallId: e.toolCallId, name: e.name }),
                ),
              ToolSucceeded: (e) =>
                PubSub.publish(
                  pubsub,
                  TaskToolFinished.make({ taskId, toolCallId: e.toolCallId, ok: true }),
                ),
              ToolFailed: (e) =>
                PubSub.publish(
                  pubsub,
                  TaskToolFinished.make({ taskId, toolCallId: e.toolCallId, ok: false }),
                ),
              TurnCompleted: (e) =>
                Effect.gen(function* () {
                  const output = yield* Ref.get(outputRef);
                  const doneState = Predicate.isNotUndefined(e.costUsd)
                    ? TaskDone.make({
                        assignedBotId: bot.id,
                        prompt,
                        output,
                        sessionId: e.sessionId,
                        costUsd: e.costUsd,
                      })
                    : TaskDone.make({
                        assignedBotId: bot.id,
                        prompt,
                        output,
                        sessionId: e.sessionId,
                      });
                  yield* transitionTask(taskId, doneState);
                }),
            }),
          );

          yield* adapter.runTurn(buildTurnRequest(bot, cwd, prompt), onApproval).pipe(
            Stream.runForEach(handleEvent),
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                const output = yield* Ref.get(outputRef);
                const session = yield* Ref.get(sessionRef);
                if (Exit.isSuccess(exit)) {
                  yield* transitionTask(
                    taskId,
                    makeFailedState(
                      bot.id,
                      prompt,
                      "Adapter stream ended without TurnCompleted",
                      output,
                      session,
                    ),
                  );
                } else if (Cause.hasInterruptsOnly(exit.cause)) {
                  yield* transitionTask(
                    taskId,
                    makeCancelledState(bot.id, prompt, output, session),
                  );
                } else {
                  yield* transitionTask(
                    taskId,
                    makeFailedState(
                      bot.id,
                      prompt,
                      formatFailureCause(exit.cause),
                      output,
                      session,
                    ),
                  );
                }
                yield* releaseBotTurn(bot.id, taskId);
              }),
            ),
            Effect.ignore,
          );
        });

        const delegateTask = Effect.fn("Orchestrator.delegateTask")(function* (
          input: DelegateTaskInput,
        ) {
          const bots = yield* Ref.get(botsRef);
          const bot = bots.get(input.botId);
          if (Predicate.isUndefined(bot)) {
            return yield* new OrchestratorError({
              reason: new BotNotFound({ botId: input.botId }),
            });
          }

          const projects = yield* Ref.get(projectsRef);
          const project = projects.get(bot.projectId);
          if (Predicate.isUndefined(project)) {
            return yield* new OrchestratorError({
              reason: new ProjectNotFound({ projectId: bot.projectId }),
            });
          }
          const effectiveCwd = bot.cwd ?? project.cwd;

          const seq = yield* nextCounter;
          const taskId = yield* decodeTaskId(`task-${seq}`).pipe(Effect.orDie);

          const activeTaskId = yield* Ref.modify(activeBotTasksRef, (m) => {
            const existing = m.get(bot.id);
            if (Predicate.isNotUndefined(existing)) {
              return [Option.some(existing), m] as const;
            }
            const next = new Map(m);
            next.set(bot.id, taskId);
            return [Option.none<TaskId>(), next] as const;
          });

          if (Option.isSome(activeTaskId)) {
            return yield* new OrchestratorError({
              reason: new BotBusy({ botId: bot.id, activeTaskId: activeTaskId.value }),
            });
          }

          const completion = yield* Deferred.make<TaskRecord>();
          yield* mapSet(completionsRef, taskId, completion);

          const initialState = makeRunningState(
            bot.id,
            input.prompt,
            Option.fromUndefinedOr(bot.target.sessionId),
          );
          yield* transitionTask(taskId, initialState);
          yield* FiberMap.run(
            fibers,
            taskId,
            runTaskFiber(taskId, bot, effectiveCwd, input.prompt),
          );

          return taskId;
        });

        const cancelTask = Effect.fn("Orchestrator.cancelTask")(function* (taskId: TaskId) {
          const tasks = yield* Ref.get(tasksRef);
          const existing = tasks.get(taskId);
          if (Predicate.isUndefined(existing)) {
            return yield* new OrchestratorError({ reason: new TaskNotFound({ taskId }) });
          }
          if (isTerminalState(existing.state)) {
            return;
          }
          yield* FiberMap.remove(fibers, taskId);
          // Fallback if the fiber was interrupted before entering `onExit`.
          const session =
            existing.state._tag === "Running" || existing.state._tag === "WaitingApproval"
              ? Option.fromUndefinedOr(existing.state.sessionId)
              : Option.none<SessionId>();
          yield* transitionTask(
            taskId,
            makeCancelledState(existing.state.assignedBotId, existing.state.prompt, "", session),
          );
          yield* releaseBotTurn(existing.state.assignedBotId, taskId);
        });

        return Orchestrator.of({
          registerProject,
          listProjects,
          registerBot,
          listBots,
          delegateTask,
          getTask,
          listTasks,
          waitTask,
          cancelTask,
          resolveApproval,
          events: Stream.fromPubSub(pubsub),
        });
      }),
    );
}
