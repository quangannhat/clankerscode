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
import { DirectoryListing } from "../rpc/directories.ts";
import {
  ImportJiraIssuesInput,
  JiraImportResult,
  JiraIssueDetail,
  JiraKey,
  JiraLinkInput,
  JiraLinkOverview,
  JiraProjectKey,
  JiraProjectList,
  JiraSearchResult,
  JiraStatus,
} from "../rpc/jira.ts";
import {
  JiraAssigneeFilter,
  JiraFilter,
  JiraNotDone,
  JiraStatusFilter,
  toggleStatus,
} from "../rpc/jiraFilter.ts";
import { type ClientError, OrchestratorClient } from "./OrchestratorClient.ts";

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

/** The new-project form's folder browser, walking the server's filesystem. */
export const FolderBrowserHidden = Schema.TaggedStruct("Hidden", {});
export const FolderBrowserLoading = Schema.TaggedStruct("Loading", {
  /** Null = start at the home folder. */
  path: Schema.NullOr(Schema.String),
});
export const FolderBrowserShowing = Schema.TaggedStruct("Showing", { listing: DirectoryListing });
export const FolderBrowserFailed = Schema.TaggedStruct("Failed", {
  path: Schema.String,
  message: Schema.String,
});
export const FolderBrowserState = Schema.Union([
  FolderBrowserHidden,
  FolderBrowserLoading,
  FolderBrowserShowing,
  FolderBrowserFailed,
]);
export type FolderBrowserState = typeof FolderBrowserState.Type;

export const NewProjectFormClosed = Schema.TaggedStruct("Closed", {});
export const NewProjectFormOpen = Schema.TaggedStruct("Open", {
  name: Schema.String,
  cwd: Schema.String,
  browser: FolderBrowserState,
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
  /** The face picked in the form; null keeps the automatic one, seeded by the bot id. */
  avatarSeed: Schema.NullOr(NonBlankString),
  /** Unique to this opening of the form, so no two forms offer the same faces. */
  avatarNonce: NonBlankString,
  /** Which batch of candidate faces the picker shows; Shuffle moves to the next. */
  avatarRound: Schema.Int,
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

/** Jira projects for the picker: fetched once, the first time the dialog opens. */
export const JiraProjectsNotLoaded = Schema.TaggedStruct("NotLoaded", {});
export const JiraProjectsLoading = Schema.TaggedStruct("Loading", {});
export const JiraProjectsLoaded = Schema.TaggedStruct("Loaded", { list: JiraProjectList });
export const JiraProjectsFailed = Schema.TaggedStruct("Failed", { message: Schema.String });
export const JiraProjectsState = Schema.Union([
  JiraProjectsNotLoaded,
  JiraProjectsLoading,
  JiraProjectsLoaded,
  JiraProjectsFailed,
]);
export type JiraProjectsState = typeof JiraProjectsState.Type;

/** The work item shown beside the results, so you can read it before picking it. */
export const JiraPreviewNone = Schema.TaggedStruct("None", {});
export const JiraPreviewLoading = Schema.TaggedStruct("Loading", { key: JiraKey });
export const JiraPreviewShowing = Schema.TaggedStruct("Showing", { issue: JiraIssueDetail });
export const JiraPreviewFailed = Schema.TaggedStruct("Failed", {
  key: JiraKey,
  message: Schema.String,
});
export const JiraPreview = Schema.Union([
  JiraPreviewNone,
  JiraPreviewLoading,
  JiraPreviewShowing,
  JiraPreviewFailed,
]);
export type JiraPreview = typeof JiraPreview.Type;

/**
 * Nothing to search yet: the links are loading or failed, or no Jira project is
 * synced here. Only synced projects are searched.
 */
export const JiraResultsIdle = Schema.TaggedStruct("Idle", {});
export const JiraResultsSearching = Schema.TaggedStruct("Searching", {});
export const JiraResultsListed = Schema.TaggedStruct("Listed", {
  result: JiraSearchResult,
  /** The search that found these, so a refresh repeats it rather than a half-typed draft. */
  filter: JiraFilter,
});
export const JiraResultsFailed = Schema.TaggedStruct("Failed", { message: Schema.String });
export const JiraResults = Schema.Union([
  JiraResultsIdle,
  JiraResultsSearching,
  JiraResultsListed,
  JiraResultsFailed,
]);
export type JiraResults = typeof JiraResults.Type;

/** What came of the last import, shown in the panel while it stays open. */
export const JiraImportFailedNote = Schema.TaggedStruct("Failed", { message: Schema.String });
export const JiraImportSkippedNote = Schema.TaggedStruct("Skipped", {
  keys: Schema.Array(JiraKey),
});
export const JiraImportNote = Schema.Union([JiraImportFailedNote, JiraImportSkippedNote]);
export type JiraImportNote = typeof JiraImportNote.Type;

/** Which Jira projects the dialog's project keeps synced locally. */
export const JiraLinksLoading = Schema.TaggedStruct("Loading", {});
export const JiraLinksLoaded = Schema.TaggedStruct("Loaded", { overview: JiraLinkOverview });
export const JiraLinksFailed = Schema.TaggedStruct("Failed", { message: Schema.String });
export const JiraLinksState = Schema.Union([JiraLinksLoading, JiraLinksLoaded, JiraLinksFailed]);
export type JiraLinksState = typeof JiraLinksState.Type;

/** The chosen Jira project's own statuses, for the Status filter. */
export const JiraStatusesNone = Schema.TaggedStruct("None", {});
export const JiraStatusesLoading = Schema.TaggedStruct("Loading", { jiraProject: JiraProjectKey });
export const JiraStatusesLoaded = Schema.TaggedStruct("Loaded", {
  jiraProject: JiraProjectKey,
  statuses: Schema.Array(JiraStatus),
});
export const JiraStatusesFailed = Schema.TaggedStruct("Failed", {
  jiraProject: JiraProjectKey,
  message: Schema.String,
});
export const JiraStatusesState = Schema.Union([
  JiraStatusesNone,
  JiraStatusesLoading,
  JiraStatusesLoaded,
  JiraStatusesFailed,
]);
export type JiraStatusesState = typeof JiraStatusesState.Type;

/** The dialog's filters: no project while no synced one is shown, and nothing is searched. */
export const JiraFilterDraft = Schema.Struct({
  ...JiraFilter.fields,
  project: Schema.NullOr(JiraProjectKey),
});
export type JiraFilterDraft = typeof JiraFilterDraft.Type;

const blankJiraFilter: JiraFilterDraft = {
  project: null,
  assignee: "unassigned",
  status: JiraNotDone.make({}),
  text: "",
};

/** The search the dialog's filters make, once they're in a project. */
const jiraSearchFilter = (filter: JiraFilterDraft): Option.Option<JiraFilter> => {
  const project = filter.project;
  return Predicate.isNull(project) ? Option.none() : Option.some({ ...filter, project });
};

/** Filters worth reopening the dialog with: the ones searched last. */
const rememberJiraFilter = (filter: JiraFilterDraft, current: JiraFilter | null) =>
  Option.getOrElse(jiraSearchFilter(filter), () => current);

/** The "Find Jira work" dialog, opened from a project's Tasks tab. */
export const JiraImportClosed = Schema.TaggedStruct("Closed", {});
export const JiraImportOpen = Schema.TaggedStruct("Open", {
  projectId: ProjectId,
  filter: JiraFilterDraft,
  results: JiraResults,
  preview: JiraPreview,
  /** Picked keys, in the order they were picked; kept across searches. */
  selected: Schema.Array(JiraKey),
  /** Why the last import added nothing; the panel stays open so you can act on it. */
  note: Schema.NullOr(JiraImportNote),
  links: JiraLinksState,
  statuses: JiraStatusesState,
});
export const JiraImportState = Schema.Union([JiraImportClosed, JiraImportOpen]);
export type JiraImportState = typeof JiraImportState.Type;

/** Jira projects the dialog's project keeps synced; none until the links load. */
export const linkedJiraProjects = (
  panel: typeof JiraImportOpen.Type,
): ReadonlyArray<JiraProjectKey> =>
  panel.links._tag === "Loaded" ? panel.links.overview.links.map((l) => l.jiraProject) : [];

/**
 * The synced Jira project a fresh dialog starts in: the one you used last if
 * it's synced here, else the first. Null when nothing is synced; undefined
 * while the links load.
 */
const startingJiraProject = (
  panel: typeof JiraImportOpen.Type,
  remembered: JiraFilter | null,
): JiraProjectKey | null | undefined => {
  if (panel.links._tag === "Loading") return undefined;
  const linked = linkedJiraProjects(panel);
  const last = remembered?.project ?? null;
  return Predicate.isNotNull(last) && linked.includes(last) ? last : (linked[0] ?? null);
};

/** The dialog moved to `project`: statuses picked elsewhere don't apply here. */
const showJiraProject = (panel: typeof JiraImportOpen.Type, project: JiraProjectKey | null) =>
  JiraImportOpen.make({
    ...panel,
    filter: {
      ...panel.filter,
      project,
      status: project === panel.filter.project ? panel.filter.status : JiraNotDone.make({}),
    },
    // Only synced projects are searched: with none, there's nothing to search.
    results: Predicate.isNull(project) ? JiraResultsIdle.make({}) : JiraResultsSearching.make({}),
    note: null,
  });

/** Listed items this project has no task for yet: the ones worth picking. */
export const freshJiraKeys = (
  panel: typeof JiraImportOpen.Type,
  workTasks: ReadonlyArray<WorkTask>,
): ReadonlyArray<JiraKey> => {
  if (panel.results._tag !== "Listed") return [];
  const imported = importedJiraKeys(workTasks, panel.projectId);
  return panel.results.result.issues.map((i) => i.key).filter((key) => !imported.has(key));
};

/**
 * Searches start once the links are known, in a synced project. A project
 * that stopped being synced (unlinked) gives way to another synced one.
 */
const settleJiraProject = (panel: typeof JiraImportOpen.Type, remembered: JiraFilter | null) => {
  const linked = linkedJiraProjects(panel);
  if (panel.results._tag === "Idle") {
    const project = startingJiraProject(panel, remembered);
    if (Predicate.isUndefined(project)) return { next: panel, search: false };
    const shown = showJiraProject(panel, project);
    // Back in the project you used last: so are the statuses you picked there.
    const next =
      Predicate.isNotNull(remembered) && project === remembered.project
        ? JiraImportOpen.make({ ...shown, filter: { ...shown.filter, status: remembered.status } })
        : shown;
    return { next, search: Predicate.isNotNull(project) };
  }
  const shown = panel.filter.project;
  if (panel.links._tag !== "Loaded" || (Predicate.isNotNull(shown) && linked.includes(shown))) {
    return { next: panel, search: false };
  }
  const next = showJiraProject(panel, linked[0] ?? null);
  return { next, search: Predicate.isNotNull(next.filter.project) };
};

/**
 * What follows a change to the dialog: the search, if one is due, and loading
 * the statuses of a Jira project the dialog hasn't loaded them for.
 */
const jiraFollowUps = (panel: typeof JiraImportOpen.Type, search: boolean) => {
  const current = panel.statuses;
  const toLoad = Option.filter(
    Option.fromNullishOr(panel.filter.project),
    (project) => current._tag === "None" || current.jiraProject !== project,
  );
  const statuses: JiraStatusesState = Predicate.isNull(panel.filter.project)
    ? JiraStatusesNone.make({})
    : Option.match(toLoad, {
        onNone: () => current,
        onSome: (jiraProject) => JiraStatusesLoading.make({ jiraProject }),
      });
  return {
    panel: JiraImportOpen.make({ ...panel, statuses }),
    commands: [
      ...(search
        ? Option.toArray(jiraSearchFilter(panel.filter)).map((filter) =>
            SearchJira.make({ filter }),
          )
        : []),
      ...Option.toArray(
        Option.map(toLoad, (jiraProject) => LoadJiraStatuses.make({ jiraProject })),
      ),
    ],
  };
};

/**
 * A filter change: search right away, unless the dialog still waits to know
 * which project to start in; it searches with this filter once it does.
 */
const refilter = (panel: typeof JiraImportOpen.Type, filter: JiraFilterDraft) => {
  const waiting = panel.results._tag === "Idle";
  const next = JiraImportOpen.make({
    ...panel,
    filter,
    results: waiting ? panel.results : JiraResultsSearching.make({}),
    note: null,
  });
  return { next, search: !waiting };
};

/** Jira keys a project already has tasks for. */
export const importedJiraKeys = (
  workTasks: ReadonlyArray<WorkTask>,
  projectId: ProjectId,
): ReadonlySet<string> =>
  new Set(
    workTasks.flatMap((task) =>
      task.projectId === projectId &&
      task.source._tag === "External" &&
      task.source.provider === "jira"
        ? [task.source.externalKey]
        : [],
    ),
  );

const defaultTargetForHarness = (harness: HarnessId): HarnessTarget =>
  Match.value(harness).pipe(
    Match.when("claude", () => ClaudeTarget.make({ model: ClaudeModel.literals[0] })),
    Match.when("gemini", () => GeminiTarget.make({ model: GeminiModel.literals[0] })),
    Match.exhaustive,
  );

const closedDrawer = (): DrawerState => DrawerClosed.make({});
const closedJiraImport = (): JiraImportState => JiraImportClosed.make({});
const closedNewProjectForm = (): NewProjectFormState => NewProjectFormClosed.make({});
const openNewProjectForm = (): NewProjectFormState =>
  NewProjectFormOpen.make({ name: "", cwd: "", browser: FolderBrowserHidden.make({}) });

/** The last segment of a path, for naming a project after its folder. */
export const folderName = (path: string): string =>
  path
    .split(/[\\/]/)
    .filter((part) => part.length > 0)
    .at(-1) ?? "";
const closedNewBotForm = (): NewBotFormState => NewBotFormClosed.make({});
const openNewBotForm = (projectId: ProjectId, botCount: number): NewBotFormState =>
  NewBotFormOpen.make({
    projectId,
    name: "",
    target: defaultTargetForHarness("claude"),
    mode: "default",
    systemPrompt: "",
    avatarSeed: null,
    // Bots are never removed, so the count only grows and each form gets fresh faces.
    avatarNonce: NonBlankString.make(`${projectId}.${botCount}`),
    avatarRound: 0,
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

/** The id a new bot gets from its name; empty while the name has no usable characters. */
export const newBotId = (projectId: ProjectId, name: string): string => {
  const slug = slugifyId(name);
  return slug.length > 0 ? `${projectId}-${slug}` : "";
};

/**
 * Candidate faces in a picker batch, from the form's nonce and a round counter so
 * `update` stays pure. Ids never contain ".", so a picked face can't equal another
 * bot's automatic (id-seeded) one.
 */
export const avatarCandidates = (form: typeof NewBotFormOpen.Type): ReadonlyArray<NonBlankString> =>
  Array.from({ length: 5 }, (_, i) =>
    NonBlankString.make(`face.${form.avatarNonce}.${form.avatarRound}.${i}`),
  );

/** The face the new bot will get: the picked one, else the automatic one from its id. */
export const newBotAvatarSeed = (form: typeof NewBotFormOpen.Type): string =>
  form.avatarSeed ?? (newBotId(form.projectId, form.name) || `${form.projectId}-new-bot`);

export const ControlPlaneMessage = UiSchema.TaggedEnum({
  SelectedTab: { tab: SidebarTab },
  SelectedBot: { botId: BotId },
  OpenedTask: { taskId: TaskId },
  OpenedWorkTask: { workTaskId: WorkTaskId },
  ClosedDrawer: {},
  SelectedProject: { projectId: ProjectId },
  ToggledNewProjectForm: {},
  OpenedFolderBrowser: {},
  BrowsedFolder: { path: Schema.NullOr(Schema.String) },
  LoadedFolder: { listing: DirectoryListing },
  FolderBrowseFailed: { path: Schema.String, message: Schema.String },
  ChoseFolder: { path: Schema.String },
  ClosedFolderBrowser: {},
  ChangedNewProjectField: { field: NewProjectField, value: Schema.String },
  SubmittedNewProject: {},
  ProjectRegistered: { project: ProjectConfig },
  OpenedNewBotForm: { projectId: ProjectId },
  ClosedNewBotForm: {},
  AppliedBotRolePreset: { presetId: BotRolePresetId },
  ChangedNewBotField: { field: NewBotField, value: Schema.String },
  PickedAvatar: { seed: Schema.NullOr(NonBlankString) },
  ShuffledAvatars: {},
  SubmittedNewBot: {},
  BotRegistered: { bot: BotConfig },
  OpenedNewWorkTaskForm: { projectId: ProjectId },
  ClosedNewWorkTaskForm: {},
  ChangedNewWorkTaskField: { field: NewWorkTaskField, value: Schema.String },
  SubmittedNewWorkTask: {},
  WorkTaskCreated: { workTask: WorkTask, delegateTo: Schema.NullOr(BotId) },
  OpenedJiraImport: { projectId: ProjectId },
  /** An outside press is ignored while something is picked, so a stray click loses nothing. */
  ClosedJiraImport: { outsidePress: Schema.Boolean },
  PickedJiraProject: { project: JiraProjectKey },
  PickedJiraAssignee: { assignee: JiraAssigneeFilter },
  PickedJiraStatus: { status: JiraStatusFilter },
  ToggledJiraStatus: { name: Schema.String },
  LoadedJiraStatuses: { jiraProject: JiraProjectKey, statuses: Schema.Array(JiraStatus) },
  JiraStatusesLoadFailed: { jiraProject: JiraProjectKey, message: Schema.String },
  ChangedJiraText: { text: Schema.String },
  SearchedJira: {},
  LoadedJiraProjects: { list: JiraProjectList },
  LoadedJiraLinks: { overview: JiraLinkOverview },
  JiraProjectLinked: { overview: JiraLinkOverview, jiraProject: JiraProjectKey },
  JiraProjectUnlinked: { overview: JiraLinkOverview },
  JiraLinkChangeFailed: { message: Schema.String },
  RetriedJiraLinks: {},
  JiraLinksLoadFailed: { projectId: ProjectId, message: Schema.String },
  LinkedJiraProject: { jiraProject: JiraProjectKey },
  UnlinkedJiraProject: { jiraProject: JiraProjectKey },
  RefreshedJiraCopies: {},
  /** A local copy finished syncing on the server. */
  ChangedJiraCopy: { jiraProject: JiraProjectKey },
  JiraProjectsLoadFailed: { message: Schema.String },
  PreviewedJiraIssue: { key: JiraKey },
  LoadedJiraPreview: { issue: JiraIssueDetail },
  JiraPreviewLoadFailed: { key: JiraKey, message: Schema.String },
  LoadedJiraIssues: { result: JiraSearchResult, filter: JiraFilter },
  JiraSearchFailed: { message: Schema.String },
  ToggledJiraIssue: { key: JiraKey },
  ToggledAllJiraIssues: {},
  SubmittedJiraImport: {},
  JiraIssuesImported: { projectId: ProjectId, result: JiraImportResult },
  JiraImportFailed: { projectId: ProjectId, message: Schema.String },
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

export class BrowseDirectory extends Command.Service<BrowseDirectory>()(
  "clankerscode/ui/BrowseDirectory",
  {
    args: { path: Schema.NullOr(Schema.String) },
    success: ControlPlaneMessage,
    // Clicking through folders quickly: only the latest listing may land.
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      // Failures stay inside the browser panel rather than the global error banner.
      return ({ path }) =>
        client.browseDirectory(path).pipe(
          Effect.match({
            onSuccess: (listing) => ControlPlaneMessage.LoadedFolder({ listing }),
            onFailure: (err) =>
              ControlPlaneMessage.FolderBrowseFailed({ path: path ?? "~", message: err.message }),
          }),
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

export class SearchJira extends Command.Service<SearchJira>()("clankerscode/ui/SearchJira", {
  args: { filter: JiraFilter },
  success: ControlPlaneMessage,
  // A newer search replaces one still running.
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      // Failures stay in the Jira panel rather than the global error banner.
      return ({ filter }) =>
        client.searchJira(filter).pipe(
          Effect.match({
            onSuccess: (result) => ControlPlaneMessage.LoadedJiraIssues({ result, filter }),
            onFailure: (err) => ControlPlaneMessage.JiraSearchFailed({ message: err.message }),
          }),
        );
    }),
  );
}

export class LoadJiraProjects extends Command.Service<LoadJiraProjects>()(
  "clankerscode/ui/LoadJiraProjects",
  { args: {}, success: ControlPlaneMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return () =>
        client.listJiraProjects().pipe(
          Effect.match({
            onSuccess: (list) => ControlPlaneMessage.LoadedJiraProjects({ list }),
            onFailure: (err) =>
              ControlPlaneMessage.JiraProjectsLoadFailed({ message: err.message }),
          }),
        );
    }),
  );
}

export class LoadJiraStatuses extends Command.Service<LoadJiraStatuses>()(
  "clankerscode/ui/LoadJiraStatuses",
  { args: { jiraProject: JiraProjectKey }, success: ControlPlaneMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ jiraProject }) =>
        client.jiraStatuses(jiraProject).pipe(
          Effect.match({
            onSuccess: (statuses) =>
              ControlPlaneMessage.LoadedJiraStatuses({ jiraProject, statuses }),
            onFailure: (err) =>
              ControlPlaneMessage.JiraStatusesLoadFailed({ jiraProject, message: err.message }),
          }),
        );
    }),
  );
}

const jiraLinksReply = (projectId: ProjectId) =>
  Effect.match({
    onSuccess: (overview: JiraLinkOverview) => ControlPlaneMessage.LoadedJiraLinks({ overview }),
    onFailure: (err: ClientError) =>
      ControlPlaneMessage.JiraLinksLoadFailed({ projectId, message: err.message }),
  });

export class LoadJiraLinks extends Command.Service<LoadJiraLinks>()(
  "clankerscode/ui/LoadJiraLinks",
  { args: { projectId: ProjectId }, success: ControlPlaneMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ projectId }) => client.jiraLinks(projectId).pipe(jiraLinksReply(projectId));
    }),
  );
}

export class LinkJiraProject extends Command.Service<LinkJiraProject>()(
  "clankerscode/ui/LinkJiraProject",
  { args: { input: JiraLinkInput }, success: ControlPlaneMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      // Replies name the project linked, so the dialog can switch to it.
      return ({ input }) =>
        client.linkJiraProject(input).pipe(
          Effect.match({
            onSuccess: (overview) =>
              ControlPlaneMessage.JiraProjectLinked({ overview, jiraProject: input.jiraProject }),
            onFailure: (err) => ControlPlaneMessage.JiraLinkChangeFailed({ message: err.message }),
          }),
        );
    }),
  );
}

export class UnlinkJiraProject extends Command.Service<UnlinkJiraProject>()(
  "clankerscode/ui/UnlinkJiraProject",
  { args: { input: JiraLinkInput }, success: ControlPlaneMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ input }) =>
        client.unlinkJiraProject(input).pipe(
          Effect.match({
            onSuccess: (overview) => ControlPlaneMessage.JiraProjectUnlinked({ overview }),
            onFailure: (err) => ControlPlaneMessage.JiraLinkChangeFailed({ message: err.message }),
          }),
        );
    }),
  );
}

/** Syncs the project's Jira copies now; finished syncs re-run the search via `ChangedJiraCopy`. */
export class SyncJiraCopies extends Command.Service<SyncJiraCopies>()(
  "clankerscode/ui/SyncJiraCopies",
  { args: { projectId: ProjectId }, success: ControlPlaneMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ projectId }) => client.syncJira(projectId).pipe(jiraLinksReply(projectId));
    }),
  );
}

export class PreviewJiraIssue extends Command.Service<PreviewJiraIssue>()(
  "clankerscode/ui/PreviewJiraIssue",
  // Clicking down the list: only the last item clicked may land.
  { args: { key: JiraKey }, success: ControlPlaneMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ key }) =>
        client.getJiraIssue(key).pipe(
          Effect.match({
            onSuccess: (issue) => ControlPlaneMessage.LoadedJiraPreview({ issue }),
            onFailure: (err) =>
              ControlPlaneMessage.JiraPreviewLoadFailed({ key, message: err.message }),
          }),
        );
    }),
  );
}

export class ImportJiraIssues extends Command.Service<ImportJiraIssues>()(
  "clankerscode/ui/ImportJiraIssues",
  {
    args: { input: ImportJiraIssuesInput },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      // Replies name their project: the panel may be showing another one by then.
      return ({ input }) =>
        client.importJiraIssues(input).pipe(
          Effect.match({
            onSuccess: (result) =>
              ControlPlaneMessage.JiraIssuesImported({ projectId: input.projectId, result }),
            onFailure: (err) =>
              ControlPlaneMessage.JiraImportFailed({
                projectId: input.projectId,
                message: err.message,
              }),
          }),
        );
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
  BrowseDirectory.layer,
  SearchJira.layer,
  LoadJiraProjects.layer,
  LoadJiraLinks.layer,
  LoadJiraStatuses.layer,
  LinkJiraProject.layer,
  UnlinkJiraProject.layer,
  SyncJiraCopies.layer,
  PreviewJiraIssue.layer,
  ImportJiraIssues.layer,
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
  /** Everything on screen is scoped to this project. */
  selectedProjectId: Schema.NullOr(ProjectId),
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
  jiraImport: JiraImportState,
  /** The last filter searched, so reopening picks up where you were; null until first use. */
  jiraFilter: Schema.NullOr(JiraFilter),
  jiraProjects: JiraProjectsState,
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

/**
 * Switching project: keep the selected bot if it lives there, else take the
 * project's first bot, and drop anything that belonged to the old project.
 */
const switchProject = (model: ControlPlaneModel, projectId: ProjectId) => {
  const selectedBot = model.bots.find((b) => b.id === model.selectedBotId);
  const keepBot = Predicate.isNotUndefined(selectedBot) && selectedBot.projectId === projectId;
  const firstBot = model.bots.find((b) => b.projectId === projectId);
  return {
    selectedProjectId: projectId,
    selectedBotId: keepBot ? model.selectedBotId : (firstBot?.id ?? null),
    drawer: model.selectedProjectId === projectId ? model.drawer : closedDrawer(),
    newBotForm: closedNewBotForm(),
    newWorkTaskForm: closedNewWorkTaskForm(),
    jiraImport: closedJiraImport(),
    delegateDraft: emptyDelegateDraft(),
  };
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

const jiraCopiesSub = Subscription.make(
  "jira-copies",
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return client.jiraCopyChanged.pipe(
        Stream.map(({ jiraProject }) => ControlPlaneMessage.ChangedJiraCopy({ jiraProject })),
        // Copies still work without the live feed; it only saves a click on Refresh.
        Stream.catch(() => Stream.empty),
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
      selectedProjectId: null,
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
      jiraImport: closedJiraImport(),
      jiraFilter: null,
      jiraProjects: JiraProjectsNotLoaded.make({}),
      delegateDraft: emptyDelegateDraft(),
      error: null,
    }).run(LoadSnapshot.make({})),
  subscriptions: () => [eventSub, jiraCopiesSub],
  update: {
    SelectedTab: ($, { tab }) => $.evolve({ sidebarTab: tab }),
    SelectedProject: ($, { projectId }) =>
      $.evolve({ ...switchProject($.model, projectId), newProjectForm: closedNewProjectForm() }),
    SelectedBot: ($, { botId }) => {
      const bot = $.model.bots.find((b) => b.id === botId);
      if (Predicate.isUndefined(bot)) return $.model;
      return $.evolve({
        ...switchProject($.model, bot.projectId),
        selectedBotId: botId,
        error: null,
      });
    },
    OpenedTask: ($, { taskId }) => {
      const task = $.model.tasks.find((t) => t.id === taskId);
      // Runs live in a bot's session, so opening one (e.g. from a task's activity) goes there.
      const bot = Predicate.isNotUndefined(task)
        ? $.model.bots.find((b) => b.id === task.state.assignedBotId)
        : undefined;
      // A run opened from a task's activity may not have reported its first update yet.
      if (Predicate.isUndefined(bot)) {
        return $.evolve({
          sidebarTab: "sessions",
          drawer: DrawerRunDetail.make({ taskId }),
          error: null,
        });
      }
      return $.evolve({
        ...switchProject($.model, bot.projectId),
        sidebarTab: "sessions",
        drawer: DrawerRunDetail.make({ taskId }),
        selectedBotId: bot.id,
        error: null,
      });
    },
    OpenedWorkTask: ($, { workTaskId }) => {
      const workTask = $.model.workTasks.find((w) => w.id === workTaskId);
      if (Predicate.isUndefined(workTask)) return $.model;
      return $.evolve({
        ...switchProject($.model, workTask.projectId),
        sidebarTab: "tasks",
        drawer: DrawerWorkTaskDetail.make({ workTaskId }),
        delegateDraft: emptyDelegateDraft(),
        error: null,
      });
    },
    ClosedDrawer: ($) => $.evolve({ drawer: closedDrawer() }),
    ToggledNewProjectForm: ($) =>
      $.evolve({
        newProjectForm:
          $.model.newProjectForm._tag === "Open" ? closedNewProjectForm() : openNewProjectForm(),
        error: null,
      }),
    OpenedFolderBrowser: ($) => {
      const form = $.model.newProjectForm;
      if (form._tag !== "Open") return $.model;
      const path = form.cwd.trim().length > 0 ? form.cwd.trim() : null;
      return $.evolve({
        newProjectForm: NewProjectFormOpen.make({
          ...form,
          browser: FolderBrowserLoading.make({ path }),
        }),
      }).run(BrowseDirectory.make({ path }));
    },
    BrowsedFolder: ($, { path }) => {
      const form = $.model.newProjectForm;
      if (form._tag !== "Open") return $.model;
      return $.evolve({
        newProjectForm: NewProjectFormOpen.make({
          ...form,
          browser: FolderBrowserLoading.make({ path }),
        }),
      }).run(BrowseDirectory.make({ path }));
    },
    LoadedFolder: ($, { listing }) => {
      const form = $.model.newProjectForm;
      // Only the request the browser is waiting on may land; it may have closed meanwhile.
      if (form._tag !== "Open" || form.browser._tag !== "Loading") return $.model;
      return $.evolve({
        newProjectForm: NewProjectFormOpen.make({
          ...form,
          browser: FolderBrowserShowing.make({ listing }),
        }),
      });
    },
    FolderBrowseFailed: ($, { path, message }) => {
      const form = $.model.newProjectForm;
      if (form._tag !== "Open" || form.browser._tag !== "Loading") return $.model;
      return $.evolve({
        newProjectForm: NewProjectFormOpen.make({
          ...form,
          browser: FolderBrowserFailed.make({ path, message }),
        }),
      });
    },
    ChoseFolder: ($, { path }) => {
      const form = $.model.newProjectForm;
      if (form._tag !== "Open") return $.model;
      return $.evolve({
        newProjectForm: NewProjectFormOpen.make({
          name: form.name.trim().length > 0 ? form.name : folderName(path),
          cwd: path,
          browser: FolderBrowserHidden.make({}),
        }),
        error: null,
      });
    },
    ClosedFolderBrowser: ($) => {
      const form = $.model.newProjectForm;
      if (form._tag !== "Open") return $.model;
      return $.evolve({
        newProjectForm: NewProjectFormOpen.make({ ...form, browser: FolderBrowserHidden.make({}) }),
      });
    },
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
        selectedProjectId: project.id,
        selectedBotId: null,
        drawer: closedDrawer(),
        newProjectForm: closedNewProjectForm(),
        newBotForm: openNewBotForm(project.id, $.model.bots.length),
        error: null,
      }),
    OpenedNewBotForm: ($, { projectId }) =>
      $.evolve({
        newBotForm:
          $.model.newBotForm._tag === "Open" && $.model.newBotForm.projectId === projectId
            ? closedNewBotForm()
            : openNewBotForm(projectId, $.model.bots.length),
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
    PickedAvatar: ($, { seed }) => {
      const form = $.model.newBotForm;
      if (form._tag !== "Open") return $.model;
      return $.evolve({ newBotForm: NewBotFormOpen.make({ ...form, avatarSeed: seed }) });
    },
    ShuffledAvatars: ($) => {
      const form = $.model.newBotForm;
      if (form._tag !== "Open") return $.model;
      // A picked face from the old batch would vanish from view, so fall back to automatic.
      return $.evolve({
        newBotForm: NewBotFormOpen.make({
          ...form,
          avatarRound: form.avatarRound + 1,
          avatarSeed: null,
        }),
      });
    },
    SubmittedNewBot: ($) => {
      const form = $.model.newBotForm;
      if (form._tag !== "Open") return $.model;
      const rawId = newBotId(form.projectId, form.name);
      const avatarSeed = newBotAvatarSeed(form);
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
              avatarSeed,
            }
          : {
              id: rawId,
              projectId: form.projectId,
              name: form.name.trim(),
              target: form.target,
              mode: form.mode,
              avatarSeed,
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
        selectedProjectId: bot.projectId,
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
        jiraImport: closedJiraImport(),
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
    OpenedJiraImport: ($, { projectId }) => {
      const current = $.model.jiraImport;
      if (current._tag === "Open" && current.projectId === projectId) return $.model;
      const projects = $.model.jiraProjects;
      const needsProjects = projects._tag === "NotLoaded" || projects._tag === "Failed";
      // The search waits until the links say which Jira project to start in.
      const panel = JiraImportOpen.make({
        projectId,
        filter: $.model.jiraFilter ?? blankJiraFilter,
        results: JiraResultsIdle.make({}),
        preview: JiraPreviewNone.make({}),
        selected: [],
        note: null,
        links: JiraLinksLoading.make({}),
        statuses: JiraStatusesNone.make({}),
      });
      const opened = $.evolve({
        jiraImport: panel,
        jiraProjects: needsProjects ? JiraProjectsLoading.make({}) : projects,
        newWorkTaskForm: closedNewWorkTaskForm(),
        sidebarTab: "tasks",
        error: null,
      }).run(LoadJiraLinks.make({ projectId }));
      return needsProjects ? opened.run(LoadJiraProjects.make({})) : opened;
    },
    ClosedJiraImport: ($, { outsidePress }) => {
      const panel = $.model.jiraImport;
      if (panel._tag === "Open" && outsidePress && panel.selected.length > 0) return $.model;
      return $.evolve({ jiraImport: closedJiraImport() });
    },
    // The project list names projects and offers more to sync; searches don't wait for it.
    LoadedJiraProjects: ($, { list }) =>
      $.evolve({ jiraProjects: JiraProjectsLoaded.make({ list }) }),
    JiraProjectsLoadFailed: ($, { message }) =>
      $.evolve({ jiraProjects: JiraProjectsFailed.make({ message }) }),
    LoadedJiraLinks: ($, { overview }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open" || panel.projectId !== overview.projectId) return $.model;
      const withLinks = JiraImportOpen.make({
        ...panel,
        links: JiraLinksLoaded.make({ overview }),
      });
      const { next, search } = settleJiraProject(withLinks, $.model.jiraFilter);
      const step = jiraFollowUps(next, search);
      return $.evolve({ jiraImport: step.panel }).run(...step.commands);
    },
    JiraLinksLoadFailed: ($, { projectId, message }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open" || panel.projectId !== projectId) return $.model;
      // A refresh that failed keeps the links already shown.
      if (panel.links._tag === "Loaded") {
        return $.evolve({ error: `Couldn't refresh Jira links: ${message}` });
      }
      const withFailure = JiraImportOpen.make({
        ...panel,
        links: JiraLinksFailed.make({ message }),
      });
      // Without links nothing is known to be synced: say so rather than search.
      const { next, search } = settleJiraProject(withFailure, $.model.jiraFilter);
      const step = jiraFollowUps(next, search);
      return $.evolve({ jiraImport: step.panel }).run(...step.commands);
    },
    JiraProjectLinked: ($, { overview, jiraProject }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open" || panel.projectId !== overview.projectId) return $.model;
      // You just chose to sync it: show it.
      const next = showJiraProject(
        JiraImportOpen.make({ ...panel, links: JiraLinksLoaded.make({ overview }) }),
        jiraProject,
      );
      const step = jiraFollowUps(next, true);
      // Asking again replaces any links request still out, whose older answer would
      // otherwise land after this one and move the dialog off the new project.
      return $.evolve({
        jiraImport: step.panel,
        jiraFilter: rememberJiraFilter(next.filter, $.model.jiraFilter),
      }).run(...step.commands, LoadJiraLinks.make({ projectId: panel.projectId }));
    },
    JiraLinkChangeFailed: ($, { message }) =>
      $.evolve({ error: `Couldn't change Jira links: ${message}` }),
    JiraProjectUnlinked: ($, { overview }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open" || panel.projectId !== overview.projectId) return $.model;
      const { next, search } = settleJiraProject(
        JiraImportOpen.make({ ...panel, links: JiraLinksLoaded.make({ overview }) }),
        $.model.jiraFilter,
      );
      const step = jiraFollowUps(next, search);
      // As after linking: an older links answer must not bring the project back.
      return $.evolve({ jiraImport: step.panel }).run(
        ...step.commands,
        LoadJiraLinks.make({ projectId: panel.projectId }),
      );
    },
    RetriedJiraLinks: ($) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open" || panel.links._tag !== "Failed") return $.model;
      return $.evolve({
        jiraImport: JiraImportOpen.make({ ...panel, links: JiraLinksLoading.make({}) }),
      }).run(LoadJiraLinks.make({ projectId: panel.projectId }));
    },
    LinkedJiraProject: ($, { jiraProject }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open") return $.model;
      return $.run(LinkJiraProject.make({ input: { projectId: panel.projectId, jiraProject } }));
    },
    UnlinkedJiraProject: ($, { jiraProject }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open") return $.model;
      return $.run(UnlinkJiraProject.make({ input: { projectId: panel.projectId, jiraProject } }));
    },
    RefreshedJiraCopies: ($) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open") return $.model;
      return $.run(SyncJiraCopies.make({ projectId: panel.projectId }));
    },
    ChangedJiraCopy: ($, { jiraProject }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open" || !linkedJiraProjects(panel).includes(jiraProject)) {
        return $.model;
      }
      // Showing that project: refresh its statuses, and quietly repeat the search
      // that's listed, keeping picks and preview.
      const shown = panel.filter.project === jiraProject;
      const listed = panel.results;
      const searchAgain =
        listed._tag === "Listed" && listed.filter.project === jiraProject
          ? [SearchJira.make({ filter: listed.filter })]
          : [];
      return $.run(
        LoadJiraLinks.make({ projectId: panel.projectId }),
        ...(shown ? [LoadJiraStatuses.make({ jiraProject })] : []),
        ...searchAgain,
      );
    },
    PickedJiraProject: ($, { project }) => {
      const panel = $.model.jiraImport;
      // Only synced projects are offered, and searched.
      if (panel._tag !== "Open" || !linkedJiraProjects(panel).includes(project)) return $.model;
      const next = showJiraProject(panel, project);
      const step = jiraFollowUps(next, true);
      return $.evolve({
        jiraImport: step.panel,
        jiraFilter: rememberJiraFilter(next.filter, $.model.jiraFilter),
      }).run(...step.commands);
    },
    PickedJiraAssignee: ($, { assignee }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open") return $.model;
      const { next, search } = refilter(panel, { ...panel.filter, assignee });
      const step = jiraFollowUps(next, search);
      return $.evolve({
        jiraImport: step.panel,
        jiraFilter: search
          ? rememberJiraFilter(next.filter, $.model.jiraFilter)
          : $.model.jiraFilter,
      }).run(...step.commands);
    },
    PickedJiraStatus: ($, { status }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open") return $.model;
      const { next, search } = refilter(panel, { ...panel.filter, status });
      const step = jiraFollowUps(next, search);
      return $.evolve({
        jiraImport: step.panel,
        jiraFilter: search
          ? rememberJiraFilter(next.filter, $.model.jiraFilter)
          : $.model.jiraFilter,
      }).run(...step.commands);
    },
    ToggledJiraStatus: ($, { name }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open" || panel.statuses._tag !== "Loaded") return $.model;
      const status = toggleStatus(panel.filter.status, panel.statuses.statuses, name);
      const { next, search } = refilter(panel, { ...panel.filter, status });
      const step = jiraFollowUps(next, search);
      return $.evolve({
        jiraImport: step.panel,
        jiraFilter: search
          ? rememberJiraFilter(next.filter, $.model.jiraFilter)
          : $.model.jiraFilter,
      }).run(...step.commands);
    },
    LoadedJiraStatuses: ($, { jiraProject, statuses }) => {
      const panel = $.model.jiraImport;
      if (
        panel._tag !== "Open" ||
        panel.statuses._tag === "None" ||
        panel.statuses.jiraProject !== jiraProject
      ) {
        return $.model;
      }
      return $.evolve({
        jiraImport: JiraImportOpen.make({
          ...panel,
          statuses: JiraStatusesLoaded.make({ jiraProject, statuses }),
        }),
      });
    },
    JiraStatusesLoadFailed: ($, { jiraProject, message }) => {
      const panel = $.model.jiraImport;
      if (
        panel._tag !== "Open" ||
        panel.statuses._tag === "None" ||
        panel.statuses.jiraProject !== jiraProject
      ) {
        return $.model;
      }
      return $.evolve({
        jiraImport: JiraImportOpen.make({
          ...panel,
          statuses: JiraStatusesFailed.make({ jiraProject, message }),
        }),
      });
    },
    ChangedJiraText: ($, { text }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open") return $.model;
      return $.evolve({
        jiraImport: JiraImportOpen.make({
          ...panel,
          filter: { ...panel.filter, text },
        }),
      });
    },
    SearchedJira: ($) => {
      const panel = $.model.jiraImport;
      // Nothing synced (or not known yet): nothing to search.
      if (panel._tag !== "Open" || panel.results._tag === "Idle") return $.model;
      return Option.match(jiraSearchFilter(panel.filter), {
        onNone: () => $.model,
        onSome: (filter) =>
          $.evolve({
            jiraImport: JiraImportOpen.make({
              ...panel,
              results: JiraResultsSearching.make({}),
              note: null,
            }),
            jiraFilter: filter,
          }).run(SearchJira.make({ filter })),
      });
    },
    LoadedJiraIssues: ($, { result, filter }) => {
      const panel = $.model.jiraImport;
      // The dialog may have closed meanwhile. A listing may be refreshed quietly after a
      // sync; searches replace each other, so whatever lands is the latest.
      if (panel._tag !== "Open" || panel.results._tag === "Idle") return $.model;
      return $.evolve({
        jiraImport: JiraImportOpen.make({
          ...panel,
          results: JiraResultsListed.make({ result, filter }),
        }),
      });
    },
    JiraSearchFailed: ($, { message }) => {
      const panel = $.model.jiraImport;
      // A quiet refresh that failed keeps what's listed.
      if (panel._tag !== "Open" || panel.results._tag !== "Searching") return $.model;
      return $.evolve({
        jiraImport: JiraImportOpen.make({ ...panel, results: JiraResultsFailed.make({ message }) }),
      });
    },
    PreviewedJiraIssue: ($, { key }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open") return $.model;
      const shown = panel.preview;
      if (shown._tag === "Showing" && shown.issue.key === key) return $.model;
      return $.evolve({
        jiraImport: JiraImportOpen.make({ ...panel, preview: JiraPreviewLoading.make({ key }) }),
      }).run(PreviewJiraIssue.make({ key }));
    },
    LoadedJiraPreview: ($, { issue }) => {
      const panel = $.model.jiraImport;
      if (
        panel._tag !== "Open" ||
        panel.preview._tag !== "Loading" ||
        panel.preview.key !== issue.key
      ) {
        return $.model;
      }
      return $.evolve({
        jiraImport: JiraImportOpen.make({ ...panel, preview: JiraPreviewShowing.make({ issue }) }),
      });
    },
    JiraPreviewLoadFailed: ($, { key, message }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open" || panel.preview._tag !== "Loading" || panel.preview.key !== key) {
        return $.model;
      }
      return $.evolve({
        jiraImport: JiraImportOpen.make({
          ...panel,
          preview: JiraPreviewFailed.make({ key, message }),
        }),
      });
    },
    ToggledJiraIssue: ($, { key }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open" || importedJiraKeys($.model.workTasks, panel.projectId).has(key)) {
        return $.model;
      }
      const selected = panel.selected.includes(key)
        ? panel.selected.filter((k) => k !== key)
        : [...panel.selected, key];
      return $.evolve({
        jiraImport: JiraImportOpen.make({ ...panel, selected, note: null }),
      });
    },
    ToggledAllJiraIssues: ($) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open" || panel.results._tag !== "Listed") return $.model;
      const fresh = freshJiraKeys(panel, $.model.workTasks);
      const allPicked = fresh.length > 0 && fresh.every((key) => panel.selected.includes(key));
      // Picks from earlier searches stay; this only adds or removes the ones listed now.
      const selected = allPicked
        ? panel.selected.filter((key) => !fresh.includes(key))
        : [...panel.selected, ...fresh.filter((key) => !panel.selected.includes(key))];
      return $.evolve({ jiraImport: JiraImportOpen.make({ ...panel, selected, note: null }) });
    },
    SubmittedJiraImport: ($) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open") return $.model;
      const [first, ...rest] = panel.selected;
      if (Predicate.isUndefined(first)) return $.model;
      return $.evolve({
        jiraImport: JiraImportOpen.make({ ...panel, note: null }),
      }).run(
        ImportJiraIssues.make({
          input: { projectId: panel.projectId, keys: [first, ...rest] },
        }),
      );
    },
    JiraIssuesImported: ($, { projectId, result }) => {
      const workTasks = result.imported.reduce(upsertWorkTask, [...$.model.workTasks]);
      const panel = $.model.jiraImport;
      // Moved on to another project meanwhile: record the tasks, leave the view alone.
      if (panel._tag !== "Open" || panel.projectId !== projectId) return $.evolve({ workTasks });
      const [only, ...others] = result.imported;
      if (Predicate.isUndefined(only)) {
        // Everything picked was already here (added from elsewhere meanwhile): say so.
        return $.evolve({
          workTasks,
          jiraImport: JiraImportOpen.make({
            ...panel,
            selected: [],
            note: JiraImportSkippedNote.make({ keys: result.alreadyImported }),
          }),
        });
      }
      return $.evolve({
        workTasks,
        jiraImport: closedJiraImport(),
        sidebarTab: "tasks",
        // A single import is probably what you want to look at next.
        drawer:
          others.length === 0 ? DrawerWorkTaskDetail.make({ workTaskId: only.id }) : $.model.drawer,
        error: null,
      });
    },
    JiraImportFailed: ($, { projectId, message }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open" || panel.projectId !== projectId) {
        return $.evolve({ error: `Jira import failed: ${message}` });
      }
      return $.evolve({
        jiraImport: JiraImportOpen.make({
          ...panel,
          note: JiraImportFailedNote.make({ message }),
        }),
      });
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
    LoadedSnapshot: ($, { projects, bots, workTasks, tasks }) => {
      // Keep the current project if it still exists, else follow the selected bot, else the first.
      const selectedBot = bots.find((b) => b.id === $.model.selectedBotId);
      const projectId =
        projects.find((p) => p.id === $.model.selectedProjectId)?.id ??
        selectedBot?.projectId ??
        projects[0]?.id ??
        null;
      const botInProject =
        Predicate.isNotUndefined(selectedBot) && selectedBot.projectId === projectId;
      return $.evolve({
        projects: [...projects],
        bots: [...bots],
        workTasks: [...workTasks],
        tasks: [...tasks],
        selectedProjectId: projectId,
        selectedBotId: botInProject
          ? $.model.selectedBotId
          : (bots.find((b) => b.projectId === projectId)?.id ?? null),
      });
    },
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
