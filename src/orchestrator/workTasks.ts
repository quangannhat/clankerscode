import {
  Array as Arr,
  Clock,
  Effect,
  Match,
  Option,
  Predicate,
  Semaphore,
  Struct,
  Result,
} from "effect";
import { NonBlankString } from "../harness/schema.ts";
import { ORCHESTRATOR_MCP_SERVER_NAME } from "../mcp/names.ts";
import {
  type BotConfig,
  type BotId,
  type CreateWorkTaskInput,
  LocalTaskSource,
  SystemActor,
  TaskDone,
  type TaskId,
  type UpdateWorkTaskInput,
  WorkTask,
  type WorkTaskActivity,
  type WorkTaskActor,
  WorkTaskBusy,
  WorkTaskCreatedActivity,
  WorkTaskDispatchedActivity,
  WorkTaskId,
  WorkTaskNoteActivity,
  WorkTaskStatusChangedActivity,
} from "./schema.ts";
import { isTerminalTaskState, refuse, type State, type TerminalTaskState } from "./state.ts";

export const buildWorkTaskPrompt = (workTask: WorkTask, note: string | undefined): string => {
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
export const applyDispatch = (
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
  outcome: TerminalTaskState,
  botWroteReport: boolean,
  now: number,
): WorkTask => {
  const latest = latestDispatch(workTask);
  if (Option.isNone(latest) || latest.value.runId !== runId) return workTask;
  const inProgress = workTask.status === "in_progress";
  const apply = (changes: Omit<UpdateWorkTaskInput, "id">) =>
    applyWorkTaskUpdate(workTask, { id: workTask.id, ...changes }, SystemActor.make({}), now);
  const blocked = (note: string) => (inProgress ? apply({ status: "blocked", note }) : workTask);
  return Match.valueTags(outcome, {
    Done: (done) => {
      const answer = finalAnswer(done);
      const details = botWroteReport || answer.length === 0 ? workTask.details : answer;
      if (!inProgress) return details === workTask.details ? workTask : apply({ details });
      const note =
        botWroteReport || answer.length > 0
          ? undefined
          : `Run ${runId} finished without an answer.`;
      return apply({ status: "in_review", details, note });
    },
    Failed: ({ error }) => blocked(`Run ${runId} failed: ${error}`),
    Cancelled: () => blocked(`Run ${runId} was cancelled.`),
  });
};

/** The text after a run's last tool call. */
export const finalAnswer = (state: typeof TaskDone.Type): string =>
  state.output.slice(state.answerStart).trim();

export const makeWorkTasks = Effect.fnUntraced(function* (state: State) {
  /** Runs whose bot wrote its own task report, so the final answer must not replace it. */
  const reportedRuns = new Set<TaskId>();
  /** Serializes work-task dispatches and user status checks so busy checks cannot interleave. */
  const dispatchLock = yield* Semaphore.make(1);

  /** Changes every task to what `f` makes of it, which can be the same task. */
  const modifyEach = (f: (existing: WorkTask) => WorkTask) =>
    Effect.forEach(
      Array.from(state.workTasks.keys()),
      // Tasks are never deleted, so there's always one to change.
      (id) => state.modifyWorkTask(id, (task) => Result.succeed(f(task))).pipe(Effect.orDie),
      { discard: true },
    );

  /** Settles any task whose current run just ended. */
  const settleRun = Effect.fnUntraced(function* (runId: TaskId) {
    const run = state.tasks.get(runId);
    if (Predicate.isUndefined(run)) return;
    const ended = run.state;
    if (!isTerminalTaskState(ended)) return;
    const now = yield* Clock.currentTimeMillis;
    yield* modifyEach((task) => settleAfterRun(task, runId, ended, reportedRuns.has(runId), now));
  });
  yield* Effect.forEach(state.interruptedRunIds, settleRun, { discard: true });

  /** Takes a deleted bot off its tasks. */
  const releaseFrom = Effect.fnUntraced(function* (bot: BotConfig) {
    const now = yield* Clock.currentTimeMillis;
    const note = NonBlankString.make(`${bot.name} was deleted, so the task has no bot now.`);
    yield* modifyEach((task) => {
      if (task.assignedBotId !== bot.id) return task;
      const status = task.status === "in_progress" ? "todo" : task.status;
      const released = applyWorkTaskUpdate(
        task,
        { id: task.id, status, note },
        SystemActor.make({}),
        now,
      );
      return WorkTask.make(Struct.omit(released, ["assignedBotId"]));
    });
  });

  /** The unfinished run working on a task. */
  const activeRunOf = (workTask: WorkTask) =>
    Option.filter(latestDispatch(workTask), ({ runId }) => {
      const run = state.tasks.get(runId);
      return Predicate.isNotUndefined(run) && !isTerminalTaskState(run.state);
    });

  const create = Effect.fn("Orchestrator.createWorkTask")(function* (
    input: CreateWorkTaskInput,
    actor: WorkTaskActor,
  ) {
    yield* state.getProject(input.projectId);
    const now = yield* Clock.currentTimeMillis;
    const workTask = WorkTask.make({
      id: WorkTaskId.make(`wt-${state.nextWorkTaskNumber()}`),
      projectId: input.projectId,
      title: input.title,
      description: input.description ?? "",
      status: "todo",
      source: input.source ?? LocalTaskSource.make({}),
      details: "",
      activity: [WorkTaskCreatedActivity.make({ at: now, actor })],
      updatedAt: now,
    });
    yield* state.addWorkTask(workTask);
    return workTask;
  });

  const update = Effect.fn("Orchestrator.updateWorkTask")(function* (
    input: UpdateWorkTaskInput,
    actor: WorkTaskActor,
  ) {
    const apply = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      return yield* state.modifyWorkTask(input.id, (current) => {
        const active = activeRunOf(current);
        if (
          actor._tag === "User" &&
          Predicate.isNotUndefined(input.status) &&
          Option.isSome(active)
        ) {
          const { runId: activeRunId } = active.value;
          return Result.fail(refuse(new WorkTaskBusy({ workTaskId: current.id, activeRunId })));
        }
        if (actor._tag === "Bot" && Predicate.isNotUndefined(input.details)) {
          const latest = latestDispatch(current);
          // Only its own task: a report on another one doesn't replace this run's answer.
          if (
            Option.isSome(latest) &&
            latest.value.runId === state.activeBotRuns.get(actor.botId)
          ) {
            reportedRuns.add(latest.value.runId);
          }
        }
        return Result.succeed(applyWorkTaskUpdate(current, input, actor, now));
      });
    });
    return yield* actor._tag === "User" ? dispatchLock.withPermits(1)(apply) : apply;
  });

  return { dispatchLock, settleRun, releaseFrom, activeRunOf, create, update };
});
export type WorkTasks = Effect.Success<ReturnType<typeof makeWorkTasks>>;
