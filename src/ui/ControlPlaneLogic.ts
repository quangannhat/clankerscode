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
import {
  ApprovalId,
  BotConfig,
  BotId,
  OrchestratorEvent,
  ProjectConfig,
  ProjectId,
  TaskId,
  TaskRecord,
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

export const NewProjectField = Schema.Literals(["name", "cwd"]);
export type NewProjectField = typeof NewProjectField.Type;

export const NewProjectFormClosed = Schema.TaggedStruct("Closed", {});
export const NewProjectFormOpen = Schema.TaggedStruct("Open", {
  name: Schema.String,
  cwd: Schema.String,
});
export const NewProjectFormState = Schema.Union([NewProjectFormClosed, NewProjectFormOpen]);
export type NewProjectFormState = typeof NewProjectFormState.Type;

export const NewBotField = Schema.Literals(["name", "harness", "model", "mode"]);
export type NewBotField = typeof NewBotField.Type;

export const NewBotFormClosed = Schema.TaggedStruct("Closed", {});
export const NewBotFormOpen = Schema.TaggedStruct("Open", {
  projectId: ProjectId,
  name: Schema.String,
  target: HarnessTarget,
  mode: PermissionMode,
});
export const NewBotFormState = Schema.Union([NewBotFormClosed, NewBotFormOpen]);
export type NewBotFormState = typeof NewBotFormState.Type;

const defaultTargetForHarness = (harness: HarnessId): HarnessTarget =>
  Match.value(harness).pipe(
    Match.when("claude", () => ClaudeTarget.make({ model: ClaudeModel.literals[0] })),
    Match.when("gemini", () => GeminiTarget.make({ model: GeminiModel.literals[0] })),
    Match.exhaustive,
  );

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
  });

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
  ClosedTask: {},
  ToggledNewProjectForm: {},
  ChangedNewProjectField: { field: NewProjectField, value: Schema.String },
  SubmittedNewProject: {},
  ProjectRegistered: { project: ProjectConfig },
  OpenedNewBotForm: { projectId: ProjectId },
  ClosedNewBotForm: {},
  ChangedNewBotField: { field: NewBotField, value: Schema.String },
  SubmittedNewBot: {},
  BotRegistered: { bot: BotConfig },
  ChangedPrompt: { prompt: Schema.String },
  SubmittedPrompt: {},
  RequestedCancel: { taskId: TaskId },
  RequestedApproval: { approvalId: ApprovalId, decision: ApprovalDecision },
  LoadedSnapshot: {
    projects: Schema.Array(ProjectConfig),
    bots: Schema.Array(BotConfig),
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
          Effect.all([client.listProjects(), client.listBots(), client.listTasks()]),
          ([projects, bots, tasks]) =>
            ControlPlaneMessage.LoadedSnapshot({ projects, bots, tasks }),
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
  DelegateTask.layer,
  CancelTask.layer,
  ResolveApproval.layer,
);

export const ControlPlaneModel = Schema.Struct({
  sidebarTab: SidebarTab,
  projects: Schema.Array(ProjectConfig),
  bots: Schema.Array(BotConfig),
  selectedBotId: Schema.NullOr(BotId),
  selectedTaskId: Schema.NullOr(TaskId),
  tasks: Schema.Array(TaskRecord),
  deltas: Schema.Record(TaskId, Schema.String),
  toolTraces: Schema.Record(TaskId, Schema.Array(ToolTraceEntry)),
  prompt: Schema.String,
  newProjectForm: NewProjectFormState,
  newBotForm: NewBotFormState,
  error: Schema.NullOr(Schema.String),
});
export type ControlPlaneModel = typeof ControlPlaneModel.Type;

const upsertProject = (
  projects: ReadonlyArray<ProjectConfig>,
  project: ProjectConfig,
): Array<ProjectConfig> => {
  const idx = projects.findIndex((p) => p.id === project.id);
  if (idx === -1) return [...projects, project];
  return projects.map((p, i) => (i === idx ? project : p));
};

const upsertTask = (tasks: ReadonlyArray<TaskRecord>, task: TaskRecord): Array<TaskRecord> => {
  const idx = tasks.findIndex((t) => t.id === task.id);
  if (idx === -1) return [...tasks, task];
  return tasks.map((t, i) => (i === idx ? task : t));
};

const upsertBot = (bots: ReadonlyArray<BotConfig>, bot: BotConfig): Array<BotConfig> => {
  const idx = bots.findIndex((b) => b.id === bot.id);
  if (idx === -1) return [...bots, bot];
  return bots.map((b, i) => (i === idx ? bot : b));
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
      selectedBotId: null,
      selectedTaskId: null,
      tasks: [],
      deltas: {},
      toolTraces: {},
      prompt: "",
      newProjectForm: closedNewProjectForm(),
      newBotForm: closedNewBotForm(),
      error: null,
    }).run(LoadSnapshot.make({})),
  subscriptions: () => [eventSub],
  update: {
    SelectedTab: ($, { tab }) => $.evolve({ sidebarTab: tab }),
    SelectedBot: ($, { botId }) => $.evolve({ selectedBotId: botId, error: null }),
    OpenedTask: ($, { taskId }) => {
      const task = $.model.tasks.find((t) => t.id === taskId);
      return $.evolve({
        selectedTaskId: taskId,
        selectedBotId: Predicate.isNotUndefined(task)
          ? task.state.assignedBotId
          : $.model.selectedBotId,
        error: null,
      });
    },
    ClosedTask: ($) => $.evolve({ selectedTaskId: null }),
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
        projects: upsertProject($.model.projects, project),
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
    ChangedNewBotField: ($, { field, value }) => {
      const form = $.model.newBotForm;
      if (form._tag !== "Open") return $.model;
      const nextForm: NewBotFormState = Match.value(field).pipe(
        Match.when("name", () => NewBotFormOpen.make({ ...form, name: value })),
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
      const botOpt = decodeBotConfig({
        id: rawId,
        projectId: form.projectId,
        name: form.name.trim(),
        target: form.target,
        mode: form.mode,
      });
      if (Option.isNone(botOpt)) {
        return $.evolve({
          error: "Invalid bot configuration. Check bot name and model.",
        });
      }
      return $.evolve({ error: null }).run(RegisterBot.make({ bot: botOpt.value }));
    },
    BotRegistered: ($, { bot }) =>
      $.evolve({
        bots: upsertBot($.model.bots, bot),
        selectedBotId: bot.id,
        sidebarTab: "sessions",
        newBotForm: closedNewBotForm(),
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
    LoadedSnapshot: ($, { projects, bots, tasks }) =>
      $.evolve({
        projects: [...projects],
        bots: [...bots],
        tasks: [...tasks],
        selectedBotId:
          Predicate.isNull($.model.selectedBotId) && Predicate.isNotUndefined(bots[0])
            ? bots[0].id
            : $.model.selectedBotId,
      }),
    ReceivedEvent: ($, { event }) =>
      Match.type<OrchestratorEvent>().pipe(
        Match.tagsExhaustive({
          TaskUpdated: ({ task }) => $.evolve({ tasks: upsertTask($.model.tasks, task) }),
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
