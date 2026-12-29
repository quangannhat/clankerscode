import { Context, Effect, Layer, Match, Option, Predicate, Schema } from "effect";
import { McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { NonBlankString } from "../harness/schema.ts";
import type { DelegationReply } from "../orchestrator/delegation.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { botSettings, sharedRoleOf } from "../orchestrator/roles.ts";
import {
  BotActor,
  BotId,
  BotNotes,
  MAX_BOT_NOTES,
  OrchestratorError,
  SessionChoice,
  TaskId,
  WorkTaskId,
  WorkTaskStatus,
  type BotConfig,
  type TaskOwner,
  type TaskState,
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
      RoleNotFound: (r) => `Role not found: ${r.roleId}`,
      RoleInUse: (r) => `Role ${r.roleId} is still held by ${r.botIds.join(", ")}.`,
      BotBusy: (r) =>
        `Bot ${r.botId} is busy with run ${r.activeTaskId}; try again later or pick another bot.`,
      BotNotFound: (r) => `No bot ${r.botId} in this project. Call list_bots to see who exists.`,
      BotNotesChanged: (r) =>
        `Your notes changed since you last saw them, so nothing was saved. Merge your changes into the current text and call update_notes again:\n\n${r.current || "(empty)"}`,
      TaskNotFound: (r) => `Run not found: ${r.taskId}`,
      WorkTaskNotFound: (r) => `Work task not found: ${r.workTaskId}`,
      WorkTaskBusy: (r) =>
        `Work task ${r.workTaskId} is still being worked on by run ${r.activeRunId}; wait for it to finish.`,
      ApprovalNotFound: (r) => `Approval not found: ${r.approvalId}`,
      InvalidApprovalResponse: (r) => `Invalid response for ${r.approvalId}: ${r.message}`,
      ChatSessionNotFound: (r) => `Session not found: ${r.chatSessionId}`,
      ChatSessionBusy: (r) => `Session ${r.chatSessionId} is busy with run ${r.activeTaskId}.`,
      ChatSessionArchived: (r) => `Session ${r.chatSessionId} is archived.`,
      ChatSessionNotOneOff: (r) =>
        `Session ${r.chatSessionId} belongs to a bot; change or delete the bot instead.`,
      ChatSessionNotForkable: (r) =>
        r.reason === "worker_session"
          ? `Session ${r.chatSessionId} is a worker session and cannot be forked.`
          : `Session ${r.chatSessionId} has no harness session yet and cannot be forked.`,
      ForkFailed: (r) => `Failed to fork session ${r.chatSessionId}: ${r.message}`,
      AutoTurnLimitReached: (r) =>
        `Bot ${r.botId} reached its automated turn limit (${r.limit}) without human input.`,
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
    "Change a work task. Your final reply is already saved as the report of the task you were assigned, so use this only for a different status, a milestone worth logging, or another task. `note` appends a short line to the activity log; `details` replaces the full current report (markdown); `status` moves the task (todo, in_progress, in_review, blocked, done).",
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
    "Hand a work task to another bot in your project. It starts right away, and this call returns the bot's final answer when it finishes. If that takes more than about two minutes, or you pass wait=false, the answer arrives in your inbox later: end your turn instead of polling. Use wait=false to run several bots at once. Fails if the bot is busy.",
  parameters: Schema.Struct({
    workTaskId: WorkTaskIdParam,
    botId: BotId.annotate({ description: "Target bot id from list_bots" }),
    note: Schema.optionalKey(NonBlankString).annotate({
      description: "Extra instructions for the receiving bot",
    }),
    session: Schema.optionalKey(SessionChoice).annotate({
      description:
        "'resume' (default) continues the bot's earlier session on this task, or its main conversation. 'new' starts a fresh worker with the bot's role and notes but none of its conversation: cheaper, and best for self-contained work.",
    }),
    wait: Schema.optionalKey(Schema.Boolean).annotate({
      description: "false returns at once and sends the answer to your inbox. Default true.",
    }),
  }),
});

const MessageBot = Tool.make("message_bot", {
  ...toolOptions,
  description:
    "Send a direct message to another bot in your project (e.g. ask a question, share review feedback, or coordinate). If the target bot is idle it starts a turn right away; if busy, your message is queued and coalesced into its next turn.",
  parameters: Schema.Struct({
    botId: BotId.annotate({ description: "Target bot id from list_bots" }),
    message: NonBlankString.annotate({ description: "Short, focused message for the target bot" }),
    workTaskId: Schema.optionalKey(WorkTaskIdParam),
  }),
});

const UpdateNotes = Tool.make("update_notes", {
  ...toolOptions,
  description:
    "Replace your own notes: what you will still know after your conversation is reset. Keep lasting facts (preferences, conventions, decisions, open work), not details of a single task.",
  parameters: Schema.Struct({
    notes: BotNotes.annotate({
      description: `Your full notes in markdown, at most ${MAX_BOT_NOTES} characters; replaces the old text`,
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
  MessageBot,
  UpdateNotes,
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

const formatStillRunning = (botId: BotId, task: WorkTask): string =>
  `${botId} is working on ${formatWorkTaskLine(task)}. Its answer will arrive in your inbox; end your turn instead of polling.`;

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
        const [bots, runs, roleList] = yield* Effect.all([
          orch.listBots(),
          orch.listTasks(),
          orch.listRoles(),
        ]);
        const roles = new Map(roleList.map((r) => [r.id, r]));
        const busy = new Set(
          runs.flatMap((r) => {
            if (!isActiveTaskState(r.state)) return [];
            return Option.match(botIdOfOwner(r.owner), {
              onNone: () => [],
              onSome: (botId) => [botId],
            });
          }),
        );
        const lines = bots
          .filter((b) => b.projectId === caller.projectId)
          .map((b) => {
            const flags = [
              b.id === caller.id ? "you" : undefined,
              busy.has(b.id) ? "busy" : "idle",
            ].filter(Predicate.isNotUndefined);
            const settings = botSettings(b, roles);
            const mode = Option.match(settings, { onNone: () => "?", onSome: (s) => s.mode });
            const role = Option.match(sharedRoleOf(b, roles), {
              onSome: (r) => ` — role: ${r.name}`,
              onNone: () =>
                Option.match(
                  Option.flatMap(settings, (s) => Option.fromUndefinedOr(s.systemPrompt)),
                  { onNone: () => "", onSome: (prompt) => ` — role: ${prompt.slice(0, 120)}` },
                ),
            });
            return `${b.id} "${b.name}" ${b.target._tag}/${b.target.model} mode=${mode} [${flags.join(", ")}]${role}`;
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
        if (handoff.wait === false) {
          const actor = yield* callerActor;
          const { workTask } = yield* orch
            .dispatchWorkTask(handoff, actor)
            .pipe(Effect.mapError(toToolFailure));
          return formatStillRunning(handoff.botId, workTask);
        }
        const reply = yield* orch
          .delegateAndWait(handoff, caller.id)
          .pipe(Effect.mapError(toToolFailure));
        return Match.type<DelegationReply>().pipe(
          Match.tagsExhaustive({
            StillRunning: ({ workTask }) => formatStillRunning(handoff.botId, workTask),
            Finished: ({ workTask, outcome, summary }) => {
              const report = workTask.details.trim();
              const more =
                outcome === "Done" && report.length > 0 && !summary.includes(report)
                  ? `\n\nFull report: get_work_task("${workTask.id}").`
                  : "";
              return `${handoff.botId} on ${workTask.id}: ${outcome}\n${summary}${more}`;
            },
          }),
        )(reply);
      }),

      update_notes: Effect.fn("Mcp.update_notes")(function* ({ notes }) {
        const { runId } = yield* McpCaller;
        yield* orch.updateNotes(runId, notes).pipe(Effect.mapError(toToolFailure));
        return "Notes saved.";
      }),

      message_bot: Effect.fn("Mcp.message_bot")(function* ({ botId, message, workTaskId }) {
        const { bot: caller } = yield* McpCaller;
        if (botId === caller.id) {
          return yield* new ToolFailure({
            message: "You cannot message yourself.",
          });
        }
        const delivery = yield* orch
          .sendBotMessage(
            Predicate.isNotUndefined(workTaskId)
              ? { fromBotId: caller.id, toBotId: botId, message, workTaskId }
              : { fromBotId: caller.id, toBotId: botId, message },
          )
          .pipe(Effect.mapError(toToolFailure));
        return Match.type<typeof delivery>().pipe(
          Match.tagsExhaustive({
            Delivered: ({ runId }) => `Delivered to ${botId} (started run ${runId}).`,
            Queued: ({ queueDepth }) =>
              `Queued for ${botId} (${queueDepth} pending in inbox; will deliver when its current turn finishes).`,
          }),
        )(delivery);
      }),
    });
  }),
);

// ---------------------------------------------------------------------------
// Caller resolution + transport
// ---------------------------------------------------------------------------

const isActiveTaskState = Match.type<TaskState>().pipe(
  Match.tagsExhaustive({
    Running: () => true,
    WaitingApproval: () => true,
    Done: () => false,
    Failed: () => false,
    Cancelled: () => false,
  }),
);

const botIdOfOwner = Match.type<TaskOwner>().pipe(
  Match.tagsExhaustive({
    Bot: (owner) => Option.some(owner.botId),
    OneOff: () => Option.none(),
  }),
);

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
        if (!isActiveTaskState(run.state)) {
          return yield* unknownCaller(`Run ${runId} is no longer active`);
        }
        const botId = yield* botIdOfOwner(run.owner).pipe(
          Effect.fromOption,
          Effect.mapError(() =>
            unknownCaller(`Run ${runId} is a one-off session with no bot identity`),
          ),
        );
        const bot = yield* orch
          .getBot(botId)
          .pipe(Effect.mapError(() => unknownCaller(`Bot of run ${runId} no longer exists`)));
        return yield* Effect.provideService(effect, McpCaller, { runId, bot });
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
    "Control-plane tools of the clankerscode orchestrator: read and update work tasks, and delegate them to other bots in your project.",
  path: ORCHESTRATOR_MCP_PATH,
  protocols: [
    McpProtocol.v2025_11_25,
    McpProtocol.v2025_06_18,
    McpProtocol.v2025_03_26,
    McpProtocol.v2024_11_05,
  ],
  registrations: OrchestratorMcpRegistrations,
});
