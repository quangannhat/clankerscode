import { Effect, Layer, Match, Option, Predicate, Schema, Stream } from "effect";
import { Command, Component, Head, Subscription, UiSchema } from "effect/ui";
import {
  ApprovalDecision,
  ClaudeModel,
  ClaudeTarget,
  GeminiModel,
  GeminiTarget,
  HarnessId,
  HarnessTarget,
  NonBlankString,
  PermissionMode,
  ToolCallId,
} from "../harness/schema.ts";
import { BotRolePresetId, getBotRolePreset, isPresetDefaultName } from "../orchestrator/roles.ts";
import {
  ApprovalId,
  BotConfig,
  BotId,
  CreateWorkTaskInput,
  DispatchWorkTaskInput,
  OrchestratorEvent,
  ProjectConfig,
  ProjectId,
  TaskId,
  TaskRecord,
  WorkTask,
  WorkTaskId,
  type WorkTaskActor,
} from "../orchestrator/schema.ts";
import { OrchestratorClient } from "./OrchestratorClient.ts";

export const SidebarTab = Schema.Literals(["sessions", "tasks"]);
export type SidebarTab = typeof SidebarTab.Type;

export const ToolTraceStatus = Schema.Literals(["running", "succeeded", "failed"]);
export type ToolTraceStatus = typeof ToolTraceStatus.Type;

export const ToolTraceEntry = Schema.Struct({
  toolCallId: ToolCallId,
  name: Schema.NonEmptyString,
  status: ToolTraceStatus,
});
export type ToolTraceEntry = typeof ToolTraceEntry.Type;

export const DrawerClosed = Schema.TaggedStruct("Closed", {});
export const DrawerRunDetail = Schema.TaggedStruct("RunDetail", { taskId: TaskId });
export const DrawerWorkTaskDetail = Schema.TaggedStruct("WorkTaskDetail", {
  workTaskId: WorkTaskId,
});
export const DrawerState = Schema.Union([DrawerClosed, DrawerRunDetail, DrawerWorkTaskDetail]);
export type DrawerState = typeof DrawerState.Type;

export const NewProjectField = Schema.Literals(["name", "cwd"]);
export type NewProjectField = typeof NewProjectField.Type;

export const NewProjectFormClosed = Schema.TaggedStruct("Closed", {});
export const NewProjectFormOpen = Schema.TaggedStruct("Open", {
  name: Schema.String,
  cwd: Schema.String,
});
export const NewProjectFormState = Schema.Union([NewProjectFormClosed, NewProjectFormOpen]);
export type NewProjectFormState = typeof NewProjectFormState.Type;

export const NewBotField = Schema.Literals(["name", "harness", "model", "mode", "systemPrompt"]);
export type NewBotField = typeof NewBotField.Type;

export const NewBotFormClosed = Schema.TaggedStruct("Closed", {});
export const NewBotFormOpen = Schema.TaggedStruct("Open", {
  projectId: ProjectId,
  name: Schema.String,
  target: HarnessTarget,
  mode: PermissionMode,
  systemPrompt: Schema.String,
});
export const NewBotFormState = Schema.Union([NewBotFormClosed, NewBotFormOpen]);
export type NewBotFormState = typeof NewBotFormState.Type;

export const NewWorkTaskField = Schema.Literals(["title", "description", "delegateToBotId"]);
export type NewWorkTaskField = typeof NewWorkTaskField.Type;

export const NewWorkTaskFormClosed = Schema.TaggedStruct("Closed", {});
export const NewWorkTaskFormOpen = Schema.TaggedStruct("Open", {
  projectId: ProjectId,
  title: Schema.String,
  description: Schema.String,
  /** Empty = just create the task; otherwise start this bot on it right away. */
  delegateToBotId: Schema.String,
});
export const NewWorkTaskFormState = Schema.Union([NewWorkTaskFormClosed, NewWorkTaskFormOpen]);
export type NewWorkTaskFormState = typeof NewWorkTaskFormState.Type;

const defaultTargetForHarness = (harness: HarnessId): HarnessTarget =>
  Match.value(harness).pipe(
    Match.when("claude", () => ClaudeTarget.make({ model: ClaudeModel.literals[0] })),
    Match.when("gemini", () => GeminiTarget.make({ model: GeminiModel.literals[0] })),
    Match.exhaustive,
  );

const closedDrawer = (): DrawerState => DrawerClosed.make({});
const closedNewProjectForm = (): NewProjectFormState => NewProjectFormClosed.make({});
const openNewProjectForm = (): NewProjectFormState =>
  NewProjectFormOpen.make({ name: "", cwd: "" });
const closedNewBotForm = (): NewBotFormState => NewBotFormClosed.make({});
const openNewBotForm = (projectId: ProjectId): NewBotFormState =>
  NewBotFormOpen.make({
    projectId,
    name: "",
    target: defaultTargetForHarness("claude"),
    mode: "default",
    systemPrompt: "",
  });
const closedNewWorkTaskForm = (): NewWorkTaskFormState => NewWorkTaskFormClosed.make({});
const openNewWorkTaskForm = (projectId: ProjectId): NewWorkTaskFormState =>
  NewWorkTaskFormOpen.make({
    projectId,
    title: "",
    description: "",
    delegateToBotId: "",
  });

/** Draft of the "Delegate to bot" bar on an open work task. */
export const DelegateDraftField = Schema.Literals(["botId", "note"]);
export type DelegateDraftField = typeof DelegateDraftField.Type;
export const DelegateDraft = Schema.Struct({ botId: Schema.String, note: Schema.String });
export type DelegateDraft = typeof DelegateDraft.Type;
const emptyDelegateDraft = (): DelegateDraft => ({ botId: "", note: "" });

/** A run started from a work task, found through the task's `Dispatched` activity entry. */
export interface RunOrigin {
  readonly workTask: WorkTask;
  readonly actor: WorkTaskActor;
}

/** Index of runs that came from a work task, by run id. */
export const runOriginsOf = (workTasks: ReadonlyArray<WorkTask>): ReadonlyMap<TaskId, RunOrigin> =>
  new Map(
    workTasks.flatMap((workTask) =>
      workTask.activity.flatMap((entry) =>
        entry._tag === "Dispatched"
          ? [[entry.runId, { workTask, actor: entry.actor }] as const]
          : [],
      ),
    ),
  );

export const actorLabel = (actor: WorkTaskActor, bots: ReadonlyArray<BotConfig>): string =>
  Match.type<WorkTaskActor>().pipe(
    Match.tagsExhaustive({
      User: () => "you",
      Bot: (a) => bots.find((b) => b.id === a.botId)?.name ?? a.botId,
      System: () => "orchestrator",
    }),
  )(actor);

/** Keeps the newest copy: RPC replies can arrive after a newer SSE update. */
const upsertWorkTask = (items: ReadonlyArray<WorkTask>, item: WorkTask): Array<WorkTask> => {
  const existing = items.find((x) => x.id === item.id);
  return Predicate.isNotUndefined(existing) && existing.updatedAt > item.updatedAt
    ? [...items]
    : upsertById(items, item);
};

const slugifyId = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");

export const ControlPlaneMessage = UiSchema.TaggedEnum({
  SelectedTab: { tab: SidebarTab },
  SelectedBot: { botId: BotId },
  OpenedTask: { taskId: TaskId },
  OpenedWorkTask: { workTaskId: WorkTaskId },
  ClosedDrawer: {},
  ToggledNewProjectForm: {},
  ChangedNewProjectField: { field: NewProjectField, value: Schema.String },
  SubmittedNewProject: {},
  ProjectRegistered: { project: ProjectConfig },
  OpenedNewBotForm: { projectId: ProjectId },
  ClosedNewBotForm: {},
  AppliedBotRolePreset: { presetId: BotRolePresetId },
  ChangedNewBotField: { field: NewBotField, value: Schema.String },
  SubmittedNewBot: {},
  BotRegistered: { bot: BotConfig },
  OpenedNewWorkTaskForm: { projectId: ProjectId },
  ClosedNewWorkTaskForm: {},
  ChangedNewWorkTaskField: { field: NewWorkTaskField, value: Schema.String },
  SubmittedNewWorkTask: {},
  WorkTaskCreated: { workTask: WorkTask, delegateTo: Schema.NullOr(BotId) },
  ChangedDelegateDraft: { field: DelegateDraftField, value: Schema.String },
  SubmittedDelegate: { workTaskId: WorkTaskId },
  WorkTaskDispatched: { workTask: WorkTask, taskId: TaskId },
  ChangedPrompt: { prompt: Schema.String },
  SubmittedPrompt: {},
  RequestedCancel: { taskId: TaskId },
  RequestedApproval: { approvalId: ApprovalId, decision: ApprovalDecision },
  LoadedSnapshot: {
    projects: Schema.Array(ProjectConfig),
    bots: Schema.Array(BotConfig),
    workTasks: Schema.Array(WorkTask),
    tasks: Schema.Array(TaskRecord),
  },
  ReceivedEvent: { event: OrchestratorEvent },
  CommandSucceeded: {},
  CommandFailed: { message: Schema.String },
});
export type ControlPlaneMessage = typeof ControlPlaneMessage.Type;

const mapCommand = <A>(
  effect: Effect.Effect<A, { readonly message: string }>,
  onSuccess: (value: A) => ControlPlaneMessage,
): Effect.Effect<ControlPlaneMessage> =>
  effect.pipe(
    Effect.match({
      onSuccess,
      onFailure: (err) => ControlPlaneMessage.CommandFailed({ message: err.message }),
    }),
  );

const mapUnitCommand = (
  effect: Effect.Effect<unknown, { readonly message: string }>,
): Effect.Effect<ControlPlaneMessage> =>
  mapCommand(effect, () => ControlPlaneMessage.CommandSucceeded());

export class LoadSnapshot extends Command.Service<LoadSnapshot>()("clankerscode/ui/LoadSnapshot", {
  args: {},
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return () =>
        mapCommand(
          Effect.all([
            client.listProjects(),
            client.listBots(),
            client.listWorkTasks(),
            client.listTasks(),
          ]),
          ([projects, bots, workTasks, tasks]) =>
            ControlPlaneMessage.LoadedSnapshot({ projects, bots, workTasks, tasks }),
        );
    }),
  );
}

export class RegisterProject extends Command.Service<RegisterProject>()(
  "clankerscode/ui/RegisterProject",
  {
    args: { project: ProjectConfig },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ project }) =>
        mapCommand(client.registerProject(project), () =>
          ControlPlaneMessage.ProjectRegistered({ project }),
        );
    }),
  );
}

export class RegisterBot extends Command.Service<RegisterBot>()("clankerscode/ui/RegisterBot", {
  args: { bot: BotConfig },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ bot }) =>
        mapCommand(client.registerBot(bot), () => ControlPlaneMessage.BotRegistered({ bot }));
    }),
  );
}

/**
 * Creates a work task. `delegateTo` is carried through to `WorkTaskCreated`,
 * which then dispatches as a separate step, so a failed dispatch never hides
 * (or duplicates) the created task.
 */
export class CreateWorkTask extends Command.Service<CreateWorkTask>()(
  "clankerscode/ui/CreateWorkTask",
  {
    args: { input: CreateWorkTaskInput, delegateTo: Schema.NullOr(BotId) },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ input, delegateTo }) =>
        mapCommand(client.createWorkTask(input), (workTask) =>
          ControlPlaneMessage.WorkTaskCreated({ workTask, delegateTo }),
        );
    }),
  );
}

export class DispatchWorkTask extends Command.Service<DispatchWorkTask>()(
  "clankerscode/ui/DispatchWorkTask",
  {
    args: { input: DispatchWorkTaskInput },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ input }) =>
        mapCommand(client.dispatchWorkTask(input), ({ workTask, taskId }) =>
          ControlPlaneMessage.WorkTaskDispatched({ workTask, taskId }),
        );
    }),
  );
}

export class DelegateTask extends Command.Service<DelegateTask>()("clankerscode/ui/DelegateTask", {
  args: { botId: BotId, prompt: NonBlankString },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ botId, prompt }) => mapUnitCommand(client.delegateTask({ botId, prompt }));
    }),
  );
}

export class CancelTask extends Command.Service<CancelTask>()("clankerscode/ui/CancelTask", {
  args: { taskId: TaskId },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ taskId }) => mapUnitCommand(client.cancelTask(taskId));
    }),
  );
}

export class ResolveApproval extends Command.Service<ResolveApproval>()(
  "clankerscode/ui/ResolveApproval",
  { args: { approvalId: ApprovalId, decision: ApprovalDecision }, success: ControlPlaneMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ approvalId, decision }) =>
        mapUnitCommand(client.resolveApproval(approvalId, decision));
    }),
  );
}

export const ControlPlaneCommandsLayer = Layer.mergeAll(
  LoadSnapshot.layer,
  RegisterProject.layer,
  RegisterBot.layer,
  CreateWorkTask.layer,
  DispatchWorkTask.layer,
  DelegateTask.layer,
  CancelTask.layer,
  ResolveApproval.layer,
);

export const ControlPlaneModel = Schema.Struct({
  sidebarTab: SidebarTab,
  projects: Schema.Array(ProjectConfig),
  bots: Schema.Array(BotConfig),
  workTasks: Schema.Array(WorkTask),
  selectedBotId: Schema.NullOr(BotId),
  drawer: DrawerState,
  tasks: Schema.Array(TaskRecord),
  deltas: Schema.Record(TaskId, Schema.String),
  toolTraces: Schema.Record(TaskId, Schema.Array(ToolTraceEntry)),
  prompt: Schema.String,
  newProjectForm: NewProjectFormState,
  newBotForm: NewBotFormState,
  newWorkTaskForm: NewWorkTaskFormState,
  delegateDraft: DelegateDraft,
  error: Schema.NullOr(Schema.String),
});
export type ControlPlaneModel = typeof ControlPlaneModel.Type;

const upsertById = <T extends { readonly id: string }>(
  items: ReadonlyArray<T>,
  item: T,
): Array<T> => {
  const idx = items.findIndex((x) => x.id === item.id);
  if (idx === -1) return [...items, item];
  return items.map((x, i) => (i === idx ? item : x));
};

const upsertToolTrace = (
  entries: ReadonlyArray<ToolTraceEntry>,
  next: ToolTraceEntry,
): Array<ToolTraceEntry> => {
  const idx = entries.findIndex((e) => e.toolCallId === next.toolCallId);
  if (idx === -1) return [...entries, next];
  return entries.map((e, i) => (i === idx ? next : e));
};

const eventSub = Subscription.make(
  "orchestrator-events",
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return client.events.pipe(
        Stream.map((event) => ControlPlaneMessage.ReceivedEvent({ event })),
        Stream.catch((err) =>
          Stream.succeed(ControlPlaneMessage.CommandFailed({ message: err.message })),
        ),
      );
    }),
  ),
);

const decodeHarness = Schema.decodeUnknownOption(HarnessId);
const decodeClaudeModel = Schema.decodeUnknownOption(ClaudeModel);
const decodeGeminiModel = Schema.decodeUnknownOption(GeminiModel);
const decodePermissionMode = Schema.decodeUnknownOption(PermissionMode);
const decodeProjectConfig = Schema.decodeUnknownOption(ProjectConfig);
const decodeBotConfig = Schema.decodeUnknownOption(BotConfig);
const decodeCreateWorkTaskInput = Schema.decodeUnknownOption(CreateWorkTaskInput);
const decodeDispatchWorkTaskInput = Schema.decodeUnknownOption(DispatchWorkTaskInput);
const decodeBotId = Schema.decodeUnknownOption(BotId);

/**
 * Host-agnostic Effect UI logic for the control plane.
 * Finish with `Html.component(ControlPlaneLogic)` for web or `OpenTui.component(ControlPlaneLogic)` for terminal.
 */
export const ControlPlaneLogic = Component.define({
  name: "ControlPlane",
  model: ControlPlaneModel,
  message: ControlPlaneMessage,
}).logic({
  init: ($) =>
    $.set({
      sidebarTab: "sessions",
      projects: [],
      bots: [],
      workTasks: [],
      selectedBotId: null,
      drawer: closedDrawer(),
      tasks: [],
      deltas: {},
      toolTraces: {},
      prompt: "",
      newProjectForm: closedNewProjectForm(),
      newBotForm: closedNewBotForm(),
      newWorkTaskForm: closedNewWorkTaskForm(),
      delegateDraft: emptyDelegateDraft(),
      error: null,
    }).run(LoadSnapshot.make({})),
  subscriptions: () => [eventSub],
  update: {
    SelectedTab: ($, { tab }) => $.evolve({ sidebarTab: tab }),
    SelectedBot: ($, { botId }) => $.evolve({ selectedBotId: botId, error: null }),
    OpenedTask: ($, { taskId }) => {
      const task = $.model.tasks.find((t) => t.id === taskId);
      // Runs live in a bot's session, so opening one (e.g. from a task's activity) goes there.
      return $.evolve({
        sidebarTab: "sessions",
        drawer: DrawerRunDetail.make({ taskId }),
        selectedBotId: Predicate.isNotUndefined(task)
          ? task.state.assignedBotId
          : $.model.selectedBotId,
        error: null,
      });
    },
    OpenedWorkTask: ($, { workTaskId }) =>
      $.evolve({
        sidebarTab: "tasks",
        drawer: DrawerWorkTaskDetail.make({ workTaskId }),
        delegateDraft: emptyDelegateDraft(),
        error: null,
      }),
    ClosedDrawer: ($) => $.evolve({ drawer: closedDrawer() }),
    ToggledNewProjectForm: ($) =>
      $.evolve({
        newProjectForm:
          $.model.newProjectForm._tag === "Open" ? closedNewProjectForm() : openNewProjectForm(),
        error: null,
      }),
    ChangedNewProjectField: ($, { field, value }) => {
      const form = $.model.newProjectForm;
      if (form._tag !== "Open") return $.model;
      const nextForm: NewProjectFormState = Match.value(field).pipe(
        Match.when("name", () => NewProjectFormOpen.make({ ...form, name: value })),
        Match.when("cwd", () => NewProjectFormOpen.make({ ...form, cwd: value })),
        Match.exhaustive,
      );
      return $.evolve({ newProjectForm: nextForm, error: null });
    },
    SubmittedNewProject: ($) => {
      const form = $.model.newProjectForm;
      if (form._tag !== "Open") return $.model;
      const projectOpt = decodeProjectConfig({
        id: slugifyId(form.name),
        name: form.name.trim(),
        cwd: form.cwd.trim(),
      });
      if (Option.isNone(projectOpt)) {
        return $.evolve({
          error: "Invalid project configuration. Provide a name and working directory.",
        });
      }
      return $.evolve({ error: null }).run(RegisterProject.make({ project: projectOpt.value }));
    },
    ProjectRegistered: ($, { project }) =>
      $.evolve({
        projects: upsertById($.model.projects, project),
        sidebarTab: "sessions",
        newProjectForm: closedNewProjectForm(),
        newBotForm: openNewBotForm(project.id),
        error: null,
      }),
    OpenedNewBotForm: ($, { projectId }) =>
      $.evolve({
        newBotForm:
          $.model.newBotForm._tag === "Open" && $.model.newBotForm.projectId === projectId
            ? closedNewBotForm()
            : openNewBotForm(projectId),
        error: null,
      }),
    ClosedNewBotForm: ($) => $.evolve({ newBotForm: closedNewBotForm(), error: null }),
    AppliedBotRolePreset: ($, { presetId }) => {
      const form = $.model.newBotForm;
      if (form._tag !== "Open") return $.model;
      const preset = getBotRolePreset(presetId);
      const trimmedName = form.name.trim();
      const nextName =
        trimmedName.length === 0 || isPresetDefaultName(trimmedName)
          ? preset.defaultName
          : form.name;
      return $.evolve({
        newBotForm: NewBotFormOpen.make({
          ...form,
          name: nextName,
          mode: preset.mode,
          systemPrompt: preset.systemPrompt,
        }),
        error: null,
      });
    },
    ChangedNewBotField: ($, { field, value }) => {
      const form = $.model.newBotForm;
      if (form._tag !== "Open") return $.model;
      const nextForm: NewBotFormState = Match.value(field).pipe(
        Match.when("name", () => NewBotFormOpen.make({ ...form, name: value })),
        Match.when("systemPrompt", () => NewBotFormOpen.make({ ...form, systemPrompt: value })),
        Match.when("model", () =>
          Match.type<HarnessTarget>().pipe(
            Match.tagsExhaustive({
              Claude: () => {
                const parsed = decodeClaudeModel(value);
                return Option.isSome(parsed)
                  ? NewBotFormOpen.make({
                      ...form,
                      target: ClaudeTarget.make({ model: parsed.value }),
                    })
                  : form;
              },
              Gemini: () => {
                const parsed = decodeGeminiModel(value);
                return Option.isSome(parsed)
                  ? NewBotFormOpen.make({
                      ...form,
                      target: GeminiTarget.make({ model: parsed.value }),
                    })
                  : form;
              },
            }),
          )(form.target),
        ),
        Match.when("harness", () => {
          const parsed = decodeHarness(value);
          return Option.isSome(parsed)
            ? NewBotFormOpen.make({ ...form, target: defaultTargetForHarness(parsed.value) })
            : form;
        }),
        Match.when("mode", () => {
          const parsed = decodePermissionMode(value);
          return Option.isSome(parsed)
            ? NewBotFormOpen.make({ ...form, mode: parsed.value })
            : form;
        }),
        Match.exhaustive,
      );
      return $.evolve({ newBotForm: nextForm, error: null });
    },
    SubmittedNewBot: ($) => {
      const form = $.model.newBotForm;
      if (form._tag !== "Open") return $.model;
      const slug = slugifyId(form.name);
      const rawId = slug.length > 0 ? `${form.projectId}-${slug}` : "";
      const trimmedPrompt = form.systemPrompt.trim();
      const rawBot =
        trimmedPrompt.length > 0
          ? {
              id: rawId,
              projectId: form.projectId,
              name: form.name.trim(),
              target: form.target,
              mode: form.mode,
              systemPrompt: trimmedPrompt,
            }
          : {
              id: rawId,
              projectId: form.projectId,
              name: form.name.trim(),
              target: form.target,
              mode: form.mode,
            };
      const botOpt = decodeBotConfig(rawBot);
      if (Option.isNone(botOpt)) {
        return $.evolve({
          error: "Invalid bot configuration. Check bot name and model.",
        });
      }
      return $.evolve({ error: null }).run(RegisterBot.make({ bot: botOpt.value }));
    },
    BotRegistered: ($, { bot }) =>
      $.evolve({
        bots: upsertById($.model.bots, bot),
        selectedBotId: bot.id,
        sidebarTab: "sessions",
        newBotForm: closedNewBotForm(),
        error: null,
      }),
    OpenedNewWorkTaskForm: ($, { projectId }) =>
      $.evolve({
        newWorkTaskForm:
          $.model.newWorkTaskForm._tag === "Open" && $.model.newWorkTaskForm.projectId === projectId
            ? closedNewWorkTaskForm()
            : openNewWorkTaskForm(projectId),
        error: null,
      }),
    ClosedNewWorkTaskForm: ($) =>
      $.evolve({ newWorkTaskForm: closedNewWorkTaskForm(), error: null }),
    ChangedNewWorkTaskField: ($, { field, value }) => {
      const form = $.model.newWorkTaskForm;
      if (form._tag !== "Open") return $.model;
      const nextForm: NewWorkTaskFormState = Match.value(field).pipe(
        Match.when("title", () => NewWorkTaskFormOpen.make({ ...form, title: value })),
        Match.when("description", () => NewWorkTaskFormOpen.make({ ...form, description: value })),
        Match.when("delegateToBotId", () =>
          NewWorkTaskFormOpen.make({ ...form, delegateToBotId: value }),
        ),
        Match.exhaustive,
      );
      return $.evolve({ newWorkTaskForm: nextForm, error: null });
    },
    SubmittedNewWorkTask: ($) => {
      const form = $.model.newWorkTaskForm;
      if (form._tag !== "Open") return $.model;
      const inputOpt = decodeCreateWorkTaskInput({
        projectId: form.projectId,
        title: form.title.trim(),
        description: form.description.trim(),
      });
      if (Option.isNone(inputOpt)) {
        return $.evolve({ error: "Provide a non-empty task title." });
      }
      const delegateTo = Option.getOrNull(decodeBotId(form.delegateToBotId));
      return $.evolve({ error: null }).run(
        CreateWorkTask.make({ input: inputOpt.value, delegateTo }),
      );
    },
    WorkTaskCreated: ($, { workTask, delegateTo }) => {
      const next = $.evolve({
        workTasks: upsertWorkTask($.model.workTasks, workTask),
        newWorkTaskForm: closedNewWorkTaskForm(),
        sidebarTab: "tasks",
        drawer: DrawerWorkTaskDetail.make({ workTaskId: workTask.id }),
        delegateDraft: emptyDelegateDraft(),
        error: null,
      });
      return Predicate.isNull(delegateTo)
        ? next
        : next.run(
            DispatchWorkTask.make({ input: { workTaskId: workTask.id, botId: delegateTo } }),
          );
    },
    ChangedDelegateDraft: ($, { field, value }) =>
      $.evolve({
        delegateDraft: Match.value(field).pipe(
          Match.when("botId", () => ({ ...$.model.delegateDraft, botId: value })),
          Match.when("note", () => ({ ...$.model.delegateDraft, note: value })),
          Match.exhaustive,
        ),
        error: null,
      }),
    SubmittedDelegate: ($, { workTaskId }) => {
      const { botId, note } = $.model.delegateDraft;
      const trimmedNote = note.trim();
      const inputOpt = decodeDispatchWorkTaskInput(
        trimmedNote.length > 0 ? { workTaskId, botId, note: trimmedNote } : { workTaskId, botId },
      );
      if (Option.isNone(inputOpt)) {
        return $.evolve({ error: "Pick a bot to delegate this task to." });
      }
      return $.evolve({ error: null }).run(DispatchWorkTask.make({ input: inputOpt.value }));
    },
    WorkTaskDispatched: ($, { workTask }) =>
      $.evolve({
        workTasks: upsertWorkTask($.model.workTasks, workTask),
        delegateDraft: emptyDelegateDraft(),
        error: null,
      }),
    ChangedPrompt: ($, { prompt }) => $.evolve({ prompt }),
    SubmittedPrompt: ($) => {
      const promptOpt = Schema.decodeUnknownOption(NonBlankString)($.model.prompt.trim());
      if (Predicate.isNull($.model.selectedBotId) || Option.isNone(promptOpt)) {
        return $.model;
      }
      return $.evolve({ prompt: "", error: null }).run(
        DelegateTask.make({ botId: $.model.selectedBotId, prompt: promptOpt.value }),
      );
    },
    RequestedCancel: ($, { taskId }) => $.run(CancelTask.make({ taskId })),
    RequestedApproval: ($, { approvalId, decision }) =>
      $.run(ResolveApproval.make({ approvalId, decision })),
    LoadedSnapshot: ($, { projects, bots, workTasks, tasks }) =>
      $.evolve({
        projects: [...projects],
        bots: [...bots],
        workTasks: [...workTasks],
        tasks: [...tasks],
        selectedBotId:
          Predicate.isNull($.model.selectedBotId) && Predicate.isNotUndefined(bots[0])
            ? bots[0].id
            : $.model.selectedBotId,
      }),
    ReceivedEvent: ($, { event }) =>
      Match.type<OrchestratorEvent>().pipe(
        Match.tagsExhaustive({
          TaskUpdated: ({ task }) => $.evolve({ tasks: upsertById($.model.tasks, task) }),
          WorkTaskUpdated: ({ workTask }) =>
            $.evolve({ workTasks: upsertWorkTask($.model.workTasks, workTask) }),
          TaskTextDelta: ({ taskId, text }) =>
            $.evolve({
              deltas: {
                ...$.model.deltas,
                [taskId]: `${$.model.deltas[taskId] ?? ""}${text}`,
              },
            }),
          TaskToolStarted: ({ taskId, toolCallId, name }) => {
            const existing = $.model.toolTraces[taskId] ?? [];
            const nextEntry: ToolTraceEntry = { toolCallId, name, status: "running" };
            return $.evolve({
              toolTraces: {
                ...$.model.toolTraces,
                [taskId]: upsertToolTrace(existing, nextEntry),
              },
            });
          },
          TaskToolFinished: ({ taskId, toolCallId, ok }) => {
            const existing = $.model.toolTraces[taskId] ?? [];
            const nextStatus: ToolTraceStatus = ok ? "succeeded" : "failed";
            return $.evolve({
              toolTraces: {
                ...$.model.toolTraces,
                [taskId]: existing.map((entry) =>
                  entry.toolCallId === toolCallId ? { ...entry, status: nextStatus } : entry,
                ),
              },
            });
          },
          ApprovalRequested: () => $.model,
          ApprovalResolved: () => $.model,
        }),
      )(event),
    CommandSucceeded: ($) => $.evolve({ error: null }),
    CommandFailed: ($, { message }) => $.evolve({ error: message }),
  },
  head: () => [Head.title("clankerscode")],
});
