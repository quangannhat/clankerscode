import { Context, Effect, Layer, Match, Option, Predicate, Schema } from "effect";
import { McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { NonBlankString } from "../harness/schema.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import {
  BotActor,
  BotId,
  OrchestratorError,
  TaskId,
  WorkTaskId,
  WorkTaskStatus,
  type BotConfig,
  type WorkTask,
  type WorkTaskActivity,
  type WorkTaskActor,
} from "../orchestrator/schema.ts";
import { ORCHESTRATOR_MCP_PATH, RUN_ID_HEADER } from "./names.ts";

/** The bot making an MCP call, resolved from the run id the orchestrator gave its harness. */
export class McpCaller extends Context.Service<
  McpCaller,
  { readonly runId: TaskId; readonly bot: BotConfig }
>()("clankerscode/mcp/McpCaller") {}

export class UnknownCaller extends Schema.Error<UnknownCaller>("UnknownCaller")({
  ...McpSchema.McpErrorBase.fields,
  _tag: Schema.tag("UnknownCaller"),
  code: Schema.tag(-32001),
}) {}

/** Returned to the model as an `isError` tool result carrying `message`. */
export class ToolFailure extends Schema.TaggedError<ToolFailure>()("ToolFailure", {
  message: Schema.String,
}) {}

const describeOrchestratorError = (err: OrchestratorError): string =>
  Match.type<OrchestratorError["reason"]>().pipe(
    Match.tagsExhaustive({
      DuplicateProject: (r) => `Project already exists: ${r.projectId}`,
      ProjectNotFound: (r) => `Project not found: ${r.projectId}`,
      DuplicateBot: (r) => `Bot already exists: ${r.botId}`,
      BotBusy: (r) =>
        `Bot ${r.botId} is busy with run ${r.activeTaskId}; try again later or pick another bot.`,
      BotNotFound: (r) => `No bot ${r.botId} in this project. Call list_bots to see who exists.`,
      TaskNotFound: (r) => `Run not found: ${r.taskId}`,
      WorkTaskNotFound: (r) => `Work task not found: ${r.workTaskId}`,
      WorkTaskBusy: (r) =>
        `Work task ${r.workTaskId} is still being worked on by run ${r.activeRunId}; wait for it to finish.`,
      ApprovalNotFound: (r) => `Approval not found: ${r.approvalId}`,
    }),
  )(err.reason);

const toToolFailure = (err: OrchestratorError) =>
  new ToolFailure({ message: describeOrchestratorError(err) });

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const WorkTaskIdParam = WorkTaskId.annotate({ description: "Work task id, e.g. 'wt-3'" });

const toolOptions = { success: Schema.String, failure: ToolFailure, dependencies: [McpCaller] };

const ListBots = Tool.make("list_bots", {
  ...toolOptions,
  description:
    "List the bots in your project (id, name, harness/model, permission mode, role, and whether they are busy). Use it to pick a bot for delegate_work_task.",
});

const ListWorkTasks = Tool.make("list_work_tasks", {
  ...toolOptions,
  description: "List the work tasks in your project, optionally filtered by status.",
  parameters: Schema.Struct({
    status: Schema.optionalKey(WorkTaskStatus).annotate({ description: "Only this status" }),
  }),
});

const GetWorkTask = Tool.make("get_work_task", {
  ...toolOptions,
  description: "Read one work task: description, current report, assignee and activity log.",
  parameters: Schema.Struct({ id: WorkTaskIdParam }),
});

const CreateWorkTask = Tool.make("create_work_task", {
  ...toolOptions,
  description:
    "Create a work task in your project (status 'todo'). Use it to break a goal into pieces; then delegate_work_task to hand one to a bot.",
  parameters: Schema.Struct({
    title: NonBlankString,
    description: Schema.optionalKey(Schema.String),
  }),
});

const UpdateWorkTask = Tool.make("update_work_task", {
  ...toolOptions,
  description:
    "Report on a work task instead of writing long chat replies. `note` appends a short line to the activity log; `details` replaces the full current report (markdown); `status` moves the task (todo, in_progress, in_review, blocked, done).",
  parameters: Schema.Struct({
    id: WorkTaskIdParam,
    status: Schema.optionalKey(WorkTaskStatus),
    note: Schema.optionalKey(NonBlankString).annotate({
      description: "One-line progress note, e.g. 'Wired MCP endpoint; tests green'",
    }),
    details: Schema.optionalKey(Schema.String).annotate({
      description: "Full current report in markdown; replaces the previous report",
    }),
  }),
});

const DelegateWorkTask = Tool.make("delegate_work_task", {
  ...toolOptions,
  description:
    "Hand a work task to another bot in your project. It starts a run of that bot on the task right away, assigns it, and sets it to in_progress. Fails if the bot is busy.",
  parameters: Schema.Struct({
    workTaskId: WorkTaskIdParam,
    botId: BotId.annotate({ description: "Target bot id from list_bots" }),
    note: Schema.optionalKey(NonBlankString).annotate({
      description: "Extra instructions for the receiving bot",
    }),
  }),
});

export const OrchestratorToolkit = Toolkit.make(
  ListBots,
  ListWorkTasks,
  GetWorkTask,
  CreateWorkTask,
  UpdateWorkTask,
  DelegateWorkTask,
);

// ---------------------------------------------------------------------------
// Formatting (tools answer in plain text the model can read directly)
// ---------------------------------------------------------------------------

const formatActor = Match.type<WorkTaskActor>().pipe(
  Match.tagsExhaustive({
    User: () => "user",
    Bot: (a) => `bot ${a.botId}`,
    System: () => "orchestrator",
  }),
);

const formatActivity = (entry: WorkTaskActivity): string => {
  const when = new Date(entry.at).toISOString();
  const who = formatActor(entry.actor);
  return Match.type<WorkTaskActivity>().pipe(
    Match.tagsExhaustive({
      Created: () => `${when} ${who} created the task`,
      StatusChanged: (e) => `${when} ${who} moved ${e.from} → ${e.to}`,
      Note: (e) => `${when} ${who}: ${e.text}`,
      Dispatched: (e) => `${when} ${who} dispatched it to ${e.botId} (run ${e.runId})`,
    }),
  )(entry);
};

const formatWorkTaskLine = (task: WorkTask): string =>
  `${task.id} [${task.status}] ${task.title}${
    Predicate.isNotUndefined(task.assignedBotId) ? ` (assignee: ${task.assignedBotId})` : ""
  }`;

const formatWorkTask = (task: WorkTask): string =>
  [
    formatWorkTaskLine(task),
    task.description.trim().length > 0 ? `Description:\n${task.description.trim()}` : undefined,
    task.details.trim().length > 0 ? `Current report:\n${task.details.trim()}` : undefined,
    task.activity.length > 0
      ? `Activity (latest last):\n${task.activity.slice(-20).map(formatActivity).join("\n")}`
      : undefined,
  ]
    .filter(Predicate.isNotUndefined)
    .join("\n\n");

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export const OrchestratorToolkitHandlers = OrchestratorToolkit.toLayer(
  Effect.gen(function* () {
    const orch = yield* Orchestrator;

    const callerActor = Effect.gen(function* () {
      const { bot } = yield* McpCaller;
      return BotActor.make({ botId: bot.id });
    });

    /** A work task the caller may touch: it must belong to the caller's project. */
    const ownWorkTask = Effect.fnUntraced(function* (id: WorkTaskId) {
      const { bot } = yield* McpCaller;
      const task = yield* orch.getWorkTask(id).pipe(Effect.mapError(toToolFailure));
      if (task.projectId !== bot.projectId) {
        return yield* new ToolFailure({ message: `Work task ${id} is not in your project.` });
      }
      return task;
    });

    return OrchestratorToolkit.of({
      list_bots: Effect.fn("Mcp.list_bots")(function* () {
        const { bot: caller } = yield* McpCaller;
        const [bots, runs] = yield* Effect.all([orch.listBots(), orch.listTasks()]);
        const busy = new Set(
          runs
            .filter((r) => r.state._tag === "Running" || r.state._tag === "WaitingApproval")
            .map((r) => r.state.assignedBotId),
        );
        const lines = bots
          .filter((b) => b.projectId === caller.projectId)
          .map((b) => {
            const flags = [
              b.id === caller.id ? "you" : undefined,
              busy.has(b.id) ? "busy" : "idle",
            ].filter(Predicate.isNotUndefined);
            const role = Predicate.isNotUndefined(b.systemPrompt)
              ? ` — role: ${b.systemPrompt.slice(0, 120)}`
              : "";
            return `${b.id} "${b.name}" ${b.target._tag}/${b.target.model} mode=${b.mode} [${flags.join(", ")}]${role}`;
          });
        return lines.join("\n");
      }),

      list_work_tasks: Effect.fn("Mcp.list_work_tasks")(function* ({ status }) {
        const { bot } = yield* McpCaller;
        const tasks = yield* orch.listWorkTasks();
        const lines = tasks
          .filter((t) => t.projectId === bot.projectId)
          .filter((t) => Predicate.isUndefined(status) || t.status === status)
          .map(formatWorkTaskLine);
        return lines.length > 0 ? lines.join("\n") : "No work tasks.";
      }),

      get_work_task: Effect.fn("Mcp.get_work_task")(function* ({ id }) {
        return formatWorkTask(yield* ownWorkTask(id));
      }),

      create_work_task: Effect.fn("Mcp.create_work_task")(function* (params) {
        const { bot } = yield* McpCaller;
        const actor = yield* callerActor;
        const created = yield* orch
          .createWorkTask({ ...params, projectId: bot.projectId }, actor)
          .pipe(Effect.mapError(toToolFailure));
        return `Created ${formatWorkTaskLine(created)}`;
      }),

      update_work_task: Effect.fn("Mcp.update_work_task")(function* (report) {
        yield* ownWorkTask(report.id);
        if (
          Predicate.isUndefined(report.status) &&
          Predicate.isUndefined(report.note) &&
          Predicate.isUndefined(report.details)
        ) {
          return yield* new ToolFailure({ message: "Pass at least one of status, note, details." });
        }
        const actor = yield* callerActor;
        const updated = yield* orch
          .updateWorkTask(report, actor)
          .pipe(Effect.mapError(toToolFailure));
        return `Updated ${formatWorkTaskLine(updated)}`;
      }),

      delegate_work_task: Effect.fn("Mcp.delegate_work_task")(function* (handoff) {
        const { bot: caller } = yield* McpCaller;
        yield* ownWorkTask(handoff.workTaskId);
        if (handoff.botId === caller.id) {
          return yield* new ToolFailure({
            message: "You cannot delegate to yourself; work on the task directly.",
          });
        }
        const actor = yield* callerActor;
        const { workTask, taskId } = yield* orch
          .dispatchWorkTask(handoff, actor)
          .pipe(Effect.mapError(toToolFailure));
        return `Started run ${taskId} of ${handoff.botId} on ${formatWorkTaskLine(workTask)}. It will report on the task; check it later with get_work_task.`;
      }),
    });
  }),
);

// ---------------------------------------------------------------------------
// Caller resolution + transport
// ---------------------------------------------------------------------------

const decodeRunId = Schema.decodeUnknownEffect(TaskId);

export const CallerMiddleware = McpServer.middleware<{ provides: McpCaller }>()(
  Effect.gen(function* () {
    const orch = yield* Orchestrator;
    const unknownCaller = (message: string) => new UnknownCaller({ message });
    return (effect, { headers }) =>
      Effect.gen(function* () {
        const runId = yield* decodeRunId(headers[RUN_ID_HEADER]).pipe(
          Effect.mapError(() => unknownCaller(`Missing or invalid ${RUN_ID_HEADER} header`)),
        );
        const run = yield* orch
          .getTask(runId)
          .pipe(Effect.mapError(() => unknownCaller(`Unknown run ${runId}`)));
        if (run.state._tag !== "Running" && run.state._tag !== "WaitingApproval") {
          return yield* unknownCaller(`Run ${runId} is no longer active`);
        }
        const bot = yield* orch.getBot(run.state.assignedBotId).pipe(Effect.option);
        if (Option.isNone(bot)) {
          return yield* unknownCaller(`Bot of run ${runId} no longer exists`);
        }
        return yield* Effect.provideService(effect, McpCaller, { runId, bot: bot.value });
      });
  }),
);

export const OrchestratorMcpRegistrations = McpServer.toolkit(OrchestratorToolkit).pipe(
  Layer.provide(CallerMiddleware.layer),
  Layer.provide(OrchestratorToolkitHandlers),
);

/** Streamable-HTTP MCP endpoint the orchestrator attaches to every bot run. */
export const OrchestratorMcpRoute = McpServer.layerHttp({
  name: "clankerscode",
  version: "0.1.0",
  instructions:
    "Control-plane tools of the clankerscode orchestrator: report progress on work tasks and delegate them to other bots in your project.",
  path: ORCHESTRATOR_MCP_PATH,
  protocols: [
    McpProtocol.v2025_11_25,
    McpProtocol.v2025_06_18,
    McpProtocol.v2025_03_26,
    McpProtocol.v2024_11_05,
  ],
  registrations: OrchestratorMcpRegistrations,
});
