import {
  Context,
  Deferred,
  Effect,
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
  BotNotFound,
  DuplicateBot,
  OrchestratorError,
  PendingApproval,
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
  type OrchestratorEvent,
} from "./schema.ts";

export interface DelegateTaskInput {
  readonly botId: BotId;
  readonly prompt: NonBlankString;
}

const decodeTaskId = Schema.decodeUnknownEffect(TaskId);
const decodeApprovalId = Schema.decodeUnknownEffect(ApprovalId);

const withSessionId = (target: HarnessTarget, sessionId: SessionId): HarnessTarget =>
  Match.type<HarnessTarget>().pipe(
    Match.tagsExhaustive({
      Claude: (t) => ClaudeTarget.make({ model: t.model, sessionId }),
      Gemini: (t) => GeminiTarget.make({ model: t.model, sessionId }),
    }),
  )(target);

const buildTurnRequest = (bot: BotConfig, prompt: NonBlankString): TurnRequest =>
  Predicate.isNotUndefined(bot.systemPrompt)
    ? {
        target: bot.target,
        prompt,
        cwd: bot.cwd,
        mode: bot.mode,
        systemPrompt: bot.systemPrompt,
      }
    : {
        target: bot.target,
        prompt,
        cwd: bot.cwd,
        mode: bot.mode,
      };

const formatHarnessError = (err: HarnessError): string => err.reason.message;

/**
 * Core cross-harness task & approval orchestrator backed by `Ref`, `PubSub`, and `FiberMap`.
 */
export class Orchestrator extends Context.Service<
  Orchestrator,
  {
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
  static readonly layer: Layer.Layer<Orchestrator, never, HarnessAdapter> = Layer.effect(
    Orchestrator,
    Effect.gen(function* () {
      const adapter = yield* HarnessAdapter;
      const botsRef = yield* Ref.make<ReadonlyMap<BotId, BotConfig>>(new Map());
      const tasksRef = yield* Ref.make<ReadonlyMap<TaskId, TaskRecord>>(new Map());
      const approvalsRef = yield* Ref.make<
        ReadonlyMap<ApprovalId, Deferred.Deferred<ApprovalDecision>>
      >(new Map());
      const completionsRef = yield* Ref.make<ReadonlyMap<TaskId, Deferred.Deferred<TaskRecord>>>(
        new Map(),
      );
      const counterRef = yield* Ref.make(0);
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
          const next = new Map(m);
          next.delete(key);
          return next;
        });

      const saveTask = Effect.fnUntraced(function* (task: TaskRecord) {
        yield* mapSet(tasksRef, task.id, task);
        yield* PubSub.publish(pubsub, TaskUpdated.make({ task }));
      });

      const registerBot = Effect.fn("Orchestrator.registerBot")(function* (bot: BotConfig) {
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
        prompt: NonBlankString,
        completion: Deferred.Deferred<TaskRecord>,
      ) {
        const outputRef = yield* Ref.make("");
        const sessionRef = yield* Ref.make(Option.fromUndefinedOr(bot.target.sessionId));

        const makeRunningState = (session: Option.Option<SessionId>) =>
          Option.isSome(session)
            ? TaskRunning.make({ assignedBotId: bot.id, prompt, sessionId: session.value })
            : TaskRunning.make({ assignedBotId: bot.id, prompt });

        const onApproval: ApprovalHandler = (approvalPrompt) =>
          Effect.gen(function* () {
            const seq = yield* nextCounter;
            const approvalId = yield* decodeApprovalId(`approval-${seq}`).pipe(Effect.orDie);
            const deferred = yield* Deferred.make<ApprovalDecision>();

            yield* mapSet(approvalsRef, approvalId, deferred);

            const approval = PendingApproval.make({
              id: approvalId,
              taskId,
              botId: bot.id,
              toolName: approvalPrompt.toolName,
              input: approvalPrompt.input,
            });
            const session = yield* Ref.get(sessionRef);
            const waitingState = Option.isSome(session)
              ? TaskWaitingApproval.make({
                  assignedBotId: bot.id,
                  prompt,
                  approval,
                  sessionId: session.value,
                })
              : TaskWaitingApproval.make({ assignedBotId: bot.id, prompt, approval });

            yield* saveTask(TaskRecord.make({ id: taskId, state: waitingState }));
            yield* PubSub.publish(pubsub, ApprovalRequested.make({ approval }));

            const decision = yield* Deferred.await(deferred).pipe(
              Effect.ensuring(mapDelete(approvalsRef, approvalId)),
            );
            const currentSession = yield* Ref.get(sessionRef);
            yield* saveTask(
              TaskRecord.make({ id: taskId, state: makeRunningState(currentSession) }),
            );
            return decision;
          });

        const handleEvent = Match.type<HarnessEvent>().pipe(
          Match.tagsExhaustive({
            SessionReady: (e) =>
              Effect.gen(function* () {
                yield* Ref.set(sessionRef, Option.some(e.sessionId));
                yield* Ref.update(botsRef, (m) => {
                  const current = m.get(bot.id);
                  if (Predicate.isUndefined(current)) return m;
                  const next = new Map(m);
                  next.set(bot.id, {
                    ...current,
                    target: withSessionId(current.target, e.sessionId),
                  });
                  return next;
                });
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
                const doneTask = TaskRecord.make({ id: taskId, state: doneState });
                yield* saveTask(doneTask);
                yield* Deferred.succeed(completion, doneTask);
              }),
          }),
        );

        yield* adapter.runTurn(buildTurnRequest(bot, prompt), onApproval).pipe(
          Stream.runForEach(handleEvent),
          Effect.catch((err) =>
            Effect.gen(function* () {
              const failedTask = TaskRecord.make({
                id: taskId,
                state: TaskFailed.make({
                  assignedBotId: bot.id,
                  prompt,
                  error: formatHarnessError(err),
                }),
              });
              yield* saveTask(failedTask);
              yield* Deferred.succeed(completion, failedTask);
            }),
          ),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              const cancelledTask = TaskRecord.make({
                id: taskId,
                state: TaskCancelled.make({ assignedBotId: bot.id, prompt }),
              });
              yield* saveTask(cancelledTask);
              yield* Deferred.succeed(completion, cancelledTask);
            }),
          ),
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

        const seq = yield* nextCounter;
        const taskId = yield* decodeTaskId(`task-${seq}`).pipe(Effect.orDie);
        const completion = yield* Deferred.make<TaskRecord>();

        yield* mapSet(completionsRef, taskId, completion);

        const initialState = Predicate.isNotUndefined(bot.target.sessionId)
          ? TaskRunning.make({
              assignedBotId: bot.id,
              prompt: input.prompt,
              sessionId: bot.target.sessionId,
            })
          : TaskRunning.make({ assignedBotId: bot.id, prompt: input.prompt });

        yield* saveTask(TaskRecord.make({ id: taskId, state: initialState }));
        yield* FiberMap.run(fibers, taskId, runTaskFiber(taskId, bot, input.prompt, completion));

        return taskId;
      });

      const cancelTask = Effect.fn("Orchestrator.cancelTask")(function* (taskId: TaskId) {
        const tasks = yield* Ref.get(tasksRef);
        if (!tasks.has(taskId)) {
          return yield* new OrchestratorError({ reason: new TaskNotFound({ taskId }) });
        }
        yield* FiberMap.remove(fibers, taskId);
      });

      return Orchestrator.of({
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
