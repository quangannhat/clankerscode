import {
  Array as Arr,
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
  Semaphore,
  Stream,
} from "effect";
import { HarnessAdapter, type ApprovalHandler } from "../harness/HarnessAdapter.ts";
import {
  ORCHESTRATOR_MCP_SERVER_NAME,
  ORCHESTRATOR_MCP_TOOLS,
  RUN_ID_HEADER,
} from "../mcp/names.ts";
import {
  ClaudeTarget,
  GeminiTarget,
  NonBlankString,
  type ApprovalDecision,
  type HarnessError,
  type HarnessEvent,
  type HarnessTarget,
  type McpServerSpec,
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
  LocalTaskSource,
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
  SystemActor,
  WorkTask,
  WorkTaskBusy,
  WorkTaskCreatedActivity,
  WorkTaskDispatchedActivity,
  WorkTaskId,
  WorkTaskNotFound,
  WorkTaskNoteActivity,
  WorkTaskStatusChangedActivity,
  WorkTaskUpdated,
  type BotConfig,
  type WorkTaskActivity,
  type WorkTaskActor,
  type BotId,
  type CreateWorkTaskInput,
  type DelegateTaskInput,
  type DispatchWorkTaskInput,
  type OrchestratorEvent,
  type ProjectConfig,
  type ProjectId,
  type TaskState,
  type UpdateWorkTaskInput,
} from "./schema.ts";
import { OrchestratorStore } from "./Store.ts";

export type { DelegateTaskInput };

const decodeTaskId = Schema.decodeUnknownEffect(TaskId);
const decodeWorkTaskId = Schema.decodeUnknownEffect(WorkTaskId);
const decodeApprovalId = Schema.decodeUnknownEffect(ApprovalId);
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
      `- Report progress on "${workTask.id}" with the \`update_work_task\` tool (MCP server "${ORCHESTRATOR_MCP_SERVER_NAME}"): add short \`note\`s at milestones and keep \`details\` as your current full report.`,
      `- When finished, set status "in_review" if a human should look at the result, otherwise "done". If you are stuck, set "blocked" with a note explaining why.`,
      `- Your chat reply must be one or two lines, e.g. "Finished <what> — see ${workTask.id} for details." Put everything else in the task, not the chat.`,
    ].join("\n"),
  );
  return sections.join("\n\n");
};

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

/** Assigns `botId`, moves the task to `in_progress` and logs the `Dispatched` run, atomically. */
const applyDispatch = (
  existing: WorkTask,
  botId: BotId,
  runId: TaskId,
  actor: WorkTaskActor,
  now: number,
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
  return WorkTask.make({
    ...existing,
    status: "in_progress",
    assignedBotId: botId,
    activity: [...existing.activity, ...statusChange, dispatched],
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
 * When a dispatched run ends but the task still says `in_progress`, the bot
 * never reported a result. Say so on the task instead of leaving it stuck.
 */
const settleAfterRun = (
  workTask: WorkTask,
  runId: TaskId,
  outcome: TaskState,
  now: number,
): Option.Option<WorkTask> => {
  const latest = latestDispatch(workTask);
  if (workTask.status !== "in_progress" || Option.isNone(latest) || latest.value.runId !== runId) {
    return Option.none();
  }
  const settled = Match.type<TaskState>().pipe(
    Match.tags({
      Done: () => ({
        to: "in_review" as const,
        text: `Run ${runId} finished without a status report; review its output.`,
      }),
      Failed: (s) => ({ to: "blocked" as const, text: `Run ${runId} failed: ${s.error}` }),
      Cancelled: () => ({ to: "blocked" as const, text: `Run ${runId} was cancelled.` }),
    }),
    Match.option,
  )(outcome);
  return Option.map(settled, ({ to, text }) =>
    applyWorkTaskUpdate(
      workTask,
      { id: workTask.id, status: to, note: text },
      SystemActor.make({}),
      now,
    ),
  );
};

const withSessionId = (target: HarnessTarget, sessionId: SessionId): HarnessTarget =>
  Match.type<HarnessTarget>().pipe(
    Match.tagsExhaustive({
      Claude: (t) => ClaudeTarget.make({ model: t.model, sessionId }),
      Gemini: (t) => GeminiTarget.make({ model: t.model, sessionId }),
    }),
  )(target);

const orchestratorMcpServer = (url: NonBlankString, runId: TaskId): McpServerSpec => ({
  name: ORCHESTRATOR_MCP_SERVER_NAME,
  url,
  headers: { [RUN_ID_HEADER]: runId },
  trustedTools: [...ORCHESTRATOR_MCP_TOOLS],
});

const buildTurnRequest = (
  bot: BotConfig,
  cwd: NonBlankString,
  prompt: NonBlankString,
  mcpServers: ReadonlyArray<McpServerSpec>,
): TurnRequest =>
  Predicate.isNotUndefined(bot.systemPrompt)
    ? {
        target: bot.target,
        prompt,
        cwd,
        mode: bot.mode,
        mcpServers,
        systemPrompt: bot.systemPrompt,
      }
    : { target: bot.target, prompt, cwd, mode: bot.mode, mcpServers };

/**
 * Base URL of the orchestrator's own MCP endpoint, attached to every run so
 * bots can report on and delegate work tasks. Unset (the default, e.g. in
 * tests) means runs get no MCP server.
 */
export const OrchestratorMcpUrl = Context.Reference<NonBlankString | undefined>(
  "clankerscode/orchestrator/OrchestratorMcpUrl",
  { defaultValue: () => undefined },
);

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
    readonly getBot: (botId: BotId) => Effect.Effect<BotConfig, OrchestratorError>;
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
        const interruptedRunIds: Array<TaskId> = [];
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
            interruptedRunIds.push(task.id);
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
        const workTasksRef = yield* Ref.make<ReadonlyMap<WorkTaskId, WorkTask>>(
          new Map(snapshot.workTasks.map((w) => [w.id, w])),
        );
        const activeBotTasksRef = yield* Ref.make<ReadonlyMap<BotId, TaskId>>(new Map());
        const approvalsRef = yield* Ref.make<
          ReadonlyMap<ApprovalId, Deferred.Deferred<ApprovalDecision>>
        >(new Map());
        const completionsRef = yield* Ref.make<ReadonlyMap<TaskId, Deferred.Deferred<TaskRecord>>>(
          new Map(),
        );
        const counterRef = yield* Ref.make(snapshot.nextCounter);
        const workTaskCounterRef = yield* Ref.make(snapshot.nextWorkTaskCounter);
        const mcpUrl = yield* OrchestratorMcpUrl;
        const fibers = yield* FiberMap.make<TaskId>();
        const pubsub = yield* PubSub.unbounded<OrchestratorEvent>();

        const nextCounter = Ref.updateAndGet(counterRef, (n) => n + 1);
        const nextWorkTaskCounter = Ref.updateAndGet(workTaskCounterRef, (n) => n + 1);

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
              // Settle the run's work task before waking waiters, so they see a consistent task.
              yield* settleWorkTasksForRun(taskId);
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

        /** Moves on any task whose current run just ended without the bot reporting a result. */
        const settleWorkTasksForRun = Effect.fnUntraced(function* (runId: TaskId) {
          const run = (yield* Ref.get(tasksRef)).get(runId);
          if (Predicate.isUndefined(run) || !isTerminalState(run.state)) return;
          const workTaskIds = Array.from((yield* Ref.get(workTasksRef)).keys());
          const now = Date.now();
          yield* Effect.forEach(workTaskIds, (id) =>
            modifyWorkTask(id, (latest) => settleAfterRun(latest, runId, run.state, now)).pipe(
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
          const id = yield* decodeWorkTaskId(`wt-${seq}`).pipe(Effect.orDie);
          const now = Date.now();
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

        const updateWorkTask = Effect.fn("Orchestrator.updateWorkTask")(function* (
          input: UpdateWorkTaskInput,
          actor: WorkTaskActor,
        ) {
          const now = Date.now();
          const updated = yield* modifyWorkTask(input.id, (existing) =>
            Option.some(applyWorkTaskUpdate(existing, input, actor, now)),
          );
          if (Option.isNone(updated)) {
            return yield* new OrchestratorError({
              reason: new WorkTaskNotFound({ workTaskId: input.id }),
            });
          }
          yield* commitWorkTask(updated.value);
          return updated.value;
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

          const mcpServers = Predicate.isNotUndefined(mcpUrl)
            ? [orchestratorMcpServer(mcpUrl, taskId)]
            : [];
          yield* adapter.runTurn(buildTurnRequest(bot, cwd, prompt, mcpServers), onApproval).pipe(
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

        /** Serializes dispatches so the busy check, run start and assignment cannot interleave. */
        const dispatchLock = yield* Semaphore.make(1);

        const dispatchWorkTask = Effect.fn("Orchestrator.dispatchWorkTask")(function* (
          input: DispatchWorkTaskInput,
          actor: WorkTaskActor,
        ) {
          const current = yield* getWorkTask(input.workTaskId);
          const bot = yield* getBot(input.botId);
          if (bot.projectId !== current.projectId) {
            return yield* new OrchestratorError({
              reason: new BotNotFound({ botId: input.botId }),
            });
          }
          const active = latestDispatch(current);
          if (Option.isSome(active)) {
            const tasks = yield* Ref.get(tasksRef);
            const run = tasks.get(active.value.runId);
            const isHandoff = actor._tag === "Bot" && actor.botId === active.value.botId;
            if (Predicate.isNotUndefined(run) && !isTerminalState(run.state) && !isHandoff) {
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
          const taskId = yield* delegateTask({ botId: input.botId, prompt });
          const now = Date.now();
          const dispatched = yield* modifyWorkTask(input.workTaskId, (latest) =>
            Option.some(applyDispatch(latest, input.botId, taskId, actor, now)),
          );
          // The task existed a moment ago and tasks are never deleted.
          const workTask = Option.getOrElse(dispatched, () =>
            applyDispatch(current, input.botId, taskId, actor, now),
          );
          yield* commitWorkTask(workTask);
          return { workTask, taskId };
        }, dispatchLock.withPermits(1));

        return Orchestrator.of({
          registerProject,
          listProjects,
          registerBot,
          listBots,
          createWorkTask,
          updateWorkTask,
          getWorkTask,
          listWorkTasks,
          dispatchWorkTask,
          getBot,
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
