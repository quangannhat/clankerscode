import {
  Array as Arr,
  Context,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Schema,
  Stream,
  Struct,
} from "effect";
import { Command, Component, Head, Subscription, UiSchema } from "effect/ui";
import {
  DEFAULT_CLAUDE_MODEL,
  GEMINI_THINKING_LEVELS,
  HarnessCatalog,
  HarnessCommandList,
  HarnessCommandsUnavailable,
  HarnessUsageSnapshot,
  HarnessUsageUnavailable,
  clampThinkingLevel,
  fallbackCatalog,
  filterSlashCommands,
  harnessIdOfTarget,
  mergeUsageWindow,
  slashQueryOf,
  supportedThinkingForTarget,
  type SlashCommandOption,
} from "../harness/controlsSchema.ts";
import {
  ClaudeModel,
  ClaudeTarget,
  DEFAULT_THINKING_LEVEL,
  GeminiTarget,
  OpenCodeTarget,
  HarnessId,
  HarnessTarget,
  NonBlankString,
  PermissionMode,
  SessionSetup,
  Subagent,
  ThinkingLevel,
  ToolCallId,
} from "../harness/schema.ts";
import {
  ApprovalDeny,
  PlanKeepPlanning,
  QuestionAnswer,
  QuestionAnswered,
  UserResponse,
  trimmedText,
  type QuestionItem,
} from "../harness/userRequests.ts";
import {
  ApprovalId,
  BotConfig,
  BotId,
  BotOwnRole,
  BotSharedRole,
  ChatSession,
  ChatSessionId,
  CreateChatSessionInput,
  CreateWorkTaskInput,
  DispatchWorkTaskInput,
  OrchestratorEvent,
  ProjectConfig,
  ProjectId,
  Role,
  RoleGear,
  RoleId,
  RoleInput,
  SessionChoice,
  TaskId,
  TaskRecord,
  ToolCallFinishedOutcome,
  ToolCallInterrupted,
  ToolCallRunning,
  ToolCallTrace,
  type ToolCallOutcome,
  BotNotesEdit,
  UpdateBotInput,
  UpdateChatSessionInput,
  UpdateWorkTaskInput,
  WorkTask,
  WorkTaskDispatchedActivity,
  WorkTaskId,
  WorkTaskStatus,
  type WorkTaskActor,
} from "../orchestrator/schema.ts";
import {
  RoutineId,
  RoutineListResult,
  RoutineLoadError,
  RoutineRun,
  RoutineRunId,
  RoutineSummary,
} from "../routines/schema.ts";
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

export const SidebarGroup = Schema.Literals(["bots", "one_off"]);
export type SidebarGroup = typeof SidebarGroup.Type;

export const WorkspaceArea = Schema.Literals(["projects", "routines", "usage"]);
export type WorkspaceArea = typeof WorkspaceArea.Type;

export const SlashCommandsLoading = Schema.TaggedStruct("Loading", {});
export const SlashCommandsLoaded = Schema.TaggedStruct("Loaded", { list: HarnessCommandList });
export const SlashCommandsCacheEntry = Schema.Union([SlashCommandsLoading, SlashCommandsLoaded]);
export type SlashCommandsCacheEntry = typeof SlashCommandsCacheEntry.Type;

export const slashCommandsKey = (harness: HarnessId, cwd: string): string => `${harness}:${cwd}`;

export const RoutineOutputTab = Schema.Literals(["output", "raw"]);
export type RoutineOutputTab = typeof RoutineOutputTab.Type;

export const TraceLoadStatus = Schema.Literals(["idle", "loading", "loaded"]);
export type TraceLoadStatus = typeof TraceLoadStatus.Type;

export const QuestionDraftAnswer = Schema.Struct({
  selectedLabels: Schema.Array(NonBlankString),
  freeText: Schema.String,
});
export type QuestionDraftAnswer = typeof QuestionDraftAnswer.Type;

export const ApprovalRequestDraft = Schema.TaggedStruct("ApprovalDraft", {
  denyReason: Schema.String,
});
export const QuestionRequestDraft = Schema.TaggedStruct("QuestionDraft", {
  answers: Schema.Record(Schema.String, QuestionDraftAnswer),
});
export const PlanRequestDraft = Schema.TaggedStruct("PlanDraft", {
  feedback: Schema.String,
});
export const RequestDraft = Schema.Union([
  ApprovalRequestDraft,
  QuestionRequestDraft,
  PlanRequestDraft,
]);
export type RequestDraft = typeof RequestDraft.Type;

export const emptyQuestionDraftAnswer = (): QuestionDraftAnswer => ({
  selectedLabels: [],
  freeText: "",
});

/** True once every required question has an answer, and at least one question does. */
export const isQuestionDraftReady = (
  questions: ReadonlyArray<QuestionItem>,
  draft: RequestDraft | undefined,
): boolean => {
  if (Predicate.isUndefined(draft) || draft._tag !== "QuestionDraft") return false;
  const isAnswered = ({ id }: QuestionItem) => {
    const entry = draft.answers[id];
    return (
      Predicate.isNotUndefined(entry) &&
      (entry.selectedLabels.length > 0 || entry.freeText.trim().length > 0)
    );
  };
  return questions.some(isAnswered) && questions.every((q) => !q.required || isAnswered(q));
};

export const RunTraceState = Schema.Struct({
  entries: Schema.Array(ToolCallTrace),
  pendingFinishes: Schema.Record(ToolCallId, ToolCallFinishedOutcome),
  loadStatus: TraceLoadStatus,
  /** Whether the run's tool calls are open in the chat view. */
  open: Schema.Boolean,
});
export type RunTraceState = typeof RunTraceState.Type;

export const toolCallKey = (taskId: TaskId, toolCallId: ToolCallId): string =>
  `${taskId}:${toolCallId}`;

/** The active run currently working on `workTask`, if its latest dispatch hasn't finished yet. */
export const activeRunForWorkTask = (
  workTask: WorkTask,
  tasks: ReadonlyArray<TaskRecord>,
): TaskRecord | undefined => {
  const latest = Arr.findLast(
    workTask.activity,
    (entry): entry is typeof WorkTaskDispatchedActivity.Type => entry._tag === "Dispatched",
  );
  if (Option.isNone(latest)) return undefined;
  const run = tasks.find((t) => t.id === latest.value.runId);
  return Predicate.isNotUndefined(run) &&
    (run.state._tag === "Running" || run.state._tag === "WaitingApproval")
    ? run
    : undefined;
};

export const ForkReady = Schema.TaggedStruct("Ready", { chatSessionId: ChatSessionId });
export const ForkUnavailable = Schema.TaggedStruct("Unavailable", { reason: Schema.String });
export const ForkAvailability = Schema.Union([ForkReady, ForkUnavailable]);
export type ForkAvailability = typeof ForkAvailability.Type;

const isActiveTask = (task: TaskRecord): boolean =>
  task.state._tag === "Running" || task.state._tag === "WaitingApproval";

export const oneOffForkAvailability = (
  session: ChatSession,
  tasks: ReadonlyArray<TaskRecord>,
  forking: boolean,
): ForkAvailability => {
  if (forking) return ForkUnavailable.make({ reason: "Forking conversation…" });
  if (tasks.some((t) => t.owner.chatSessionId === session.id && isActiveTask(t))) {
    return ForkUnavailable.make({
      reason: "Wait for the current turn to finish before forking.",
    });
  }
  if (Predicate.isUndefined(session.target.sessionId)) {
    return ForkUnavailable.make({
      reason: "Send a message first to start a session before forking.",
    });
  }
  return ForkReady.make({ chatSessionId: session.id });
};

export const botForkAvailability = (
  bot: BotConfig,
  botConversation: ChatSession | undefined,
  tasks: ReadonlyArray<TaskRecord>,
  forking: boolean,
): ForkAvailability => {
  if (forking) return ForkUnavailable.make({ reason: "Forking conversation…" });
  if (tasks.some((t) => t.owner._tag === "Bot" && t.owner.botId === bot.id && isActiveTask(t))) {
    return ForkUnavailable.make({
      reason: "Wait for the current turn to finish before forking.",
    });
  }
  if (
    Predicate.isUndefined(botConversation) ||
    Predicate.isUndefined(botConversation.target.sessionId) ||
    botConversation.target._tag !== bot.target._tag
  ) {
    return ForkUnavailable.make({
      reason: "Send a message first to start a session before forking.",
    });
  }
  return ForkReady.make({ chatSessionId: botConversation.id });
};

export const DrawerClosed = Schema.TaggedStruct("Closed", {});
export const DrawerWorkTaskDetail = Schema.TaggedStruct("WorkTaskDetail", {
  workTaskId: WorkTaskId,
});
export const DrawerState = Schema.Union([DrawerClosed, DrawerWorkTaskDetail]);
export type DrawerState = typeof DrawerState.Type;

export const SelectionNone = Schema.TaggedStruct("None", {});
export const SelectionBot = Schema.TaggedStruct("Bot", { botId: BotId });
export const SelectionChatSession = Schema.TaggedStruct("ChatSession", {
  chatSessionId: ChatSessionId,
});
export const ActiveSelection = Schema.Union([SelectionNone, SelectionBot, SelectionChatSession]);
export type ActiveSelection = typeof ActiveSelection.Type;

/** What the header edits: the bot or the one-off chat on screen. */
export const EditedBot = Schema.TaggedStruct("Bot", { botId: BotId });
export const EditedChatSession = Schema.TaggedStruct("ChatSession", {
  chatSessionId: ChatSessionId,
});
export const EditedItem = Schema.Union([EditedBot, EditedChatSession]);
export type EditedItem = typeof EditedItem.Type;

export const ItemEditClosed = Schema.TaggedStruct("Closed", {});
/** Renaming and picking the model; `name` is the bot's name or the chat's title. */
export const ItemEditing = Schema.TaggedStruct("Editing", {
  item: EditedItem,
  name: Schema.String,
  target: HarnessTarget,
  /** The bot's notes, before and after; null for a chat, which has none. */
  notes: Schema.NullOr(Schema.Struct({ ...BotNotesEdit.fields, after: Schema.String })),
});
/** Asked to delete, waiting for a yes. */
export const ItemConfirmingDelete = Schema.TaggedStruct("ConfirmingDelete", { item: EditedItem });
export const ItemEdit = Schema.Union([ItemEditClosed, ItemEditing, ItemConfirmingDelete]);
export type ItemEdit = typeof ItemEdit.Type;

const sameItem = (a: EditedItem, b: EditedItem): boolean =>
  Match.value(a).pipe(
    Match.tagsExhaustive({
      Bot: ({ botId }) => b._tag === "Bot" && b.botId === botId,
      ChatSession: ({ chatSessionId }) =>
        b._tag === "ChatSession" && b.chatSessionId === chatSessionId,
    }),
  );

/** The edit in progress for `item`, if that's what the header is editing. */
export const itemEditFor = (edit: ItemEdit, item: EditedItem): ItemEdit =>
  edit._tag !== "Closed" && sameItem(edit.item, item) ? edit : ItemEditClosed.make({});

/** A model select's value, e.g. "Claude/claude-sonnet-5-6". */
export const targetChoice = (target: HarnessTarget): string => `${target._tag}/${target.model}`;
const decodeTarget = Schema.decodeUnknownOption(HarnessTarget);
const decodeThinkingLevel = Schema.decodeUnknownOption(ThinkingLevel);

/** `target` with another thinking level, or none; the harness's nearest level if it lacks that one. */
const targetWithThinking = (
  target: HarnessTarget,
  thinkingLevel: ThinkingLevel | undefined,
): HarnessTarget =>
  Match.type<HarnessTarget>().pipe(
    Match.tagsExhaustive({
      Claude: (t) => {
        const base = Struct.omit(t, ["thinkingLevel"]);
        return Predicate.isUndefined(thinkingLevel)
          ? ClaudeTarget.make(base)
          : ClaudeTarget.make({ ...base, thinkingLevel });
      },
      Gemini: (t) => {
        const base = Struct.omit(t, ["thinkingLevel"]);
        const level = Predicate.isUndefined(thinkingLevel)
          ? undefined
          : clampThinkingLevel(thinkingLevel, GEMINI_THINKING_LEVELS);
        return Predicate.isUndefined(level)
          ? GeminiTarget.make(base)
          : GeminiTarget.make({ ...base, thinkingLevel: level });
      },
      OpenCode: (t) => {
        const base = Struct.omit(t, ["thinkingLevel"]);
        return Predicate.isUndefined(thinkingLevel)
          ? OpenCodeTarget.make(base)
          : OpenCodeTarget.make({ ...base, thinkingLevel });
      },
    }),
  )(target);

/** The target a model select's value names, keeping `previous`'s thinking level where it fits. */
const targetOfChoice = (
  value: string,
  catalog: HarnessCatalog,
  previous: HarnessTarget,
): Option.Option<HarnessTarget> => {
  const slash = value.indexOf("/");
  const picked =
    slash < 0
      ? Option.none<HarnessTarget>()
      : decodeTarget({ _tag: value.slice(0, slash), model: value.slice(slash + 1) });
  return Option.map(picked, (next) => {
    const requested = previous.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
    const effective = clampThinkingLevel(requested, supportedThinkingForTarget(catalog, next));
    return Predicate.isUndefined(previous.thinkingLevel) && effective === DEFAULT_THINKING_LEVEL
      ? next
      : targetWithThinking(next, effective);
  });
};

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

export const NewBotField = Schema.Literals([
  "name",
  "model",
  "thinkingLevel",
  "mode",
  "workerSetup",
  "systemPrompt",
]);
export type NewBotField = typeof NewBotField.Type;

/** The new bot's role: a shared one, or settings for it alone. */
export const NewBotSharedRole = Schema.TaggedStruct("Shared", { roleId: RoleId });
export const NewBotOwnRole = Schema.TaggedStruct("Own", {
  mode: PermissionMode,
  workerSetup: SessionSetup,
  systemPrompt: Schema.String,
});
export const NewBotRole = Schema.Union([NewBotSharedRole, NewBotOwnRole]);
export type NewBotRole = typeof NewBotRole.Type;

export const NewBotForm = Schema.Struct({
  projectId: ProjectId,
  name: Schema.String,
  target: HarnessTarget,
  role: NewBotRole,
  /** The face picked in the form; null keeps the automatic one, seeded by the bot id. */
  avatarSeed: Schema.NullOr(NonBlankString),
  /** Unique to this opening of the form, so no two forms offer the same faces. */
  avatarNonce: NonBlankString,
  /** Which batch of candidate faces the picker shows; Shuffle moves to the next. */
  avatarRound: Schema.Int,
});
export type NewBotForm = typeof NewBotForm.Type;

/** What a role editor field changes; the gear parts take the part's value. */
export const RoleField = Schema.Literals([
  "name",
  "shortName",
  "botName",
  "systemPrompt",
  "mode",
  "workerSetup",
  "hat",
  "face",
  "prop",
  "back",
]);
export type RoleField = typeof RoleField.Type;

/** A role as typed in the editor; it becomes a `RoleInput` once saved. */
export const RoleDraft = Schema.Struct({
  name: Schema.String,
  shortName: Schema.String,
  botName: Schema.String,
  systemPrompt: Schema.String,
  mode: PermissionMode,
  workerSetup: SessionSetup,
  gear: RoleGear,
});
export type RoleDraft = typeof RoleDraft.Type;

export const RoleEditingNew = Schema.TaggedStruct("New", {});
export const RoleEditingExisting = Schema.TaggedStruct("Existing", { roleId: RoleId });
export const RoleEditing = Schema.Union([RoleEditingNew, RoleEditingExisting]);
export type RoleEditing = typeof RoleEditing.Type;

/** The roles dialog: every role, shared by all projects, and the one being edited. */
export const RolesDialogClosed = Schema.TaggedStruct("Closed", {});
export const RolesDialogOpen = Schema.TaggedStruct("Open", {
  editing: RoleEditing,
  draft: RoleDraft,
});
export const RolesDialogState = Schema.Union([RolesDialogClosed, RolesDialogOpen]);
export type RolesDialogState = typeof RolesDialogState.Type;

export const NewSessionField = Schema.Literals(["title", "model", "thinkingLevel", "mode"]);
export type NewSessionField = typeof NewSessionField.Type;

export const NewSessionForm = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  target: HarnessTarget,
  mode: PermissionMode,
});
export type NewSessionForm = typeof NewSessionForm.Type;

/** What step 1 of the create dialog offers. */
export const CreateKind = Schema.Literals(["bot", "one_off"]);
export type CreateKind = typeof CreateKind.Type;

export const CreateDialogClosed = Schema.TaggedStruct("Closed", {});
export const CreateDialogChooseType = Schema.TaggedStruct("ChooseType", {
  projectId: ProjectId,
});
export const CreateDialogBot = Schema.TaggedStruct("Bot", {
  form: NewBotForm,
});
export const CreateDialogOneOff = Schema.TaggedStruct("OneOff", {
  form: NewSessionForm,
});
export const CreateDialogState = Schema.Union([
  CreateDialogClosed,
  CreateDialogChooseType,
  CreateDialogBot,
  CreateDialogOneOff,
]);
export type CreateDialogState = typeof CreateDialogState.Type;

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

type StartingJiraProject =
  | { readonly _tag: "Waiting" }
  | { readonly _tag: "None" }
  | { readonly _tag: "Picked"; readonly project: JiraProjectKey };

/**
 * The synced Jira project a fresh dialog starts in: the one you used last if
 * it's synced here, else the first.
 */
const startingJiraProject = (
  panel: typeof JiraImportOpen.Type,
  remembered: JiraFilter | null,
): StartingJiraProject => {
  if (panel.links._tag === "Loading") return { _tag: "Waiting" };
  const linked = linkedJiraProjects(panel);
  const last = remembered?.project ?? null;
  const project = Predicate.isNotNull(last) && linked.includes(last) ? last : (linked[0] ?? null);
  return Predicate.isNull(project) ? { _tag: "None" } : { _tag: "Picked", project };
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
    return Match.value(startingJiraProject(panel, remembered)).pipe(
      Match.tagsExhaustive({
        Waiting: () => ({ next: panel, search: false }),
        None: () => ({ next: showJiraProject(panel, null), search: false }),
        Picked: ({ project }) => {
          const shown = showJiraProject(panel, project);
          // Back in the project you used last: so are the statuses you picked there.
          const next =
            Predicate.isNotNull(remembered) && project === remembered.project
              ? JiraImportOpen.make({
                  ...shown,
                  filter: { ...shown.filter, status: remembered.status },
                })
              : shown;
          return { next, search: true };
        },
      }),
    );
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

/** What a new bot or chat starts on: our usual Claude model while it's offered, else the first. */
const defaultTarget = (catalog: HarnessCatalog): HarnessTarget => {
  const { models } = catalog.claude;
  const id = models.some((m) => m.id === DEFAULT_CLAUDE_MODEL) ? undefined : models[0]?.id;
  return ClaudeTarget.make({
    model: Predicate.isUndefined(id) ? DEFAULT_CLAUDE_MODEL : ClaudeModel.make(id),
  });
};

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
const closedCreateDialog = (): CreateDialogState => CreateDialogClosed.make({});
const ownBotRole = (): NewBotRole =>
  NewBotOwnRole.make({ mode: "default", workerSetup: "slim", systemPrompt: "" });
/** A new bot starts in the first role, named as that role suggests. */
const openNewBotForm = (
  projectId: ProjectId,
  botCount: number,
  roles: ReadonlyArray<Role>,
  catalog: HarnessCatalog,
): NewBotForm => {
  const defaultRole = roles[0];
  return NewBotForm.make({
    projectId,
    name: defaultRole?.botName ?? "",
    target: defaultTarget(catalog),
    role: Predicate.isUndefined(defaultRole)
      ? ownBotRole()
      : NewBotSharedRole.make({ roleId: defaultRole.id }),
    avatarSeed: null,
    // Bots are never removed, so the count only grows and each form gets fresh faces.
    avatarNonce: NonBlankString.make(`${projectId}.${botCount}`),
    avatarRound: 0,
  });
};

const draftOfRole = (role: Role): RoleDraft => ({
  name: role.name,
  shortName: role.shortName,
  botName: role.botName,
  systemPrompt: role.systemPrompt,
  mode: role.mode,
  workerSetup: role.workerSetup,
  gear: role.gear,
});

const blankRoleDraft: RoleDraft = {
  name: "",
  shortName: "",
  botName: "",
  systemPrompt: "",
  mode: "default",
  workerSetup: "slim",
  gear: { hat: "none", face: "none", prop: "none", back: "none" },
};

/** The roles dialog showing `roleId`, else the first role, else a new one. */
const rolesDialogAt = (
  roles: ReadonlyArray<Role>,
  roleId: RoleId | null,
): typeof RolesDialogOpen.Type => {
  const role = roles.find((r) => r.id === roleId) ?? roles[0];
  return Predicate.isUndefined(role)
    ? RolesDialogOpen.make({ editing: RoleEditingNew.make({}), draft: blankRoleDraft })
    : RolesDialogOpen.make({
        editing: RoleEditingExisting.make({ roleId: role.id }),
        draft: draftOfRole(role),
      });
};

const decodeRoleInput = Schema.decodeUnknownOption(RoleInput);

/** The draft as a role to save, once its text is filled in. */
export const roleInputOf = (draft: RoleDraft): Option.Option<RoleInput> =>
  decodeRoleInput({
    ...draft,
    name: draft.name.trim(),
    shortName: draft.shortName.trim(),
    botName: draft.botName.trim(),
    systemPrompt: draft.systemPrompt.trim(),
  });

/**
 * The roles changed: whatever pointed at a role that's gone moves on. The roles
 * dialog goes to the first role; the new-bot form keeps what the lost role said,
 * as the bot's own settings, so it never quietly becomes another role.
 */
const withRoles = (model: ControlPlaneModel, roles: ReadonlyArray<Role>) => {
  const exists = (roleId: RoleId) => roles.some((r) => r.id === roleId);
  const ownFrom = (roleId: RoleId): NewBotRole =>
    Option.match(Option.fromUndefinedOr(model.roles.find((r) => r.id === roleId)), {
      onNone: ownBotRole,
      onSome: (lost) =>
        NewBotOwnRole.make({
          mode: lost.mode,
          workerSetup: lost.workerSetup,
          systemPrompt: lost.systemPrompt,
        }),
    });
  const dialog = model.rolesDialog;
  const create = model.createDialog;
  return {
    roles,
    rolesDialog:
      dialog._tag === "Open" && dialog.editing._tag === "Existing" && !exists(dialog.editing.roleId)
        ? rolesDialogAt(roles, null)
        : dialog,
    createDialog:
      create._tag === "Bot" &&
      create.form.role._tag === "Shared" &&
      !exists(create.form.role.roleId)
        ? CreateDialogBot.make({
            form: NewBotForm.make({ ...create.form, role: ownFrom(create.form.role.roleId) }),
          })
        : create,
  };
};
const openNewSessionForm = (projectId: ProjectId, catalog: HarnessCatalog): NewSessionForm =>
  NewSessionForm.make({
    projectId,
    title: "",
    target: defaultTarget(catalog),
    mode: "default",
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
export const DelegateDraftField = Schema.Literals(["botId", "note", "session"]);
export type DelegateDraftField = typeof DelegateDraftField.Type;
export const DelegateDraft = Schema.Struct({
  botId: Schema.String,
  note: Schema.String,
  session: SessionChoice,
});
export type DelegateDraft = typeof DelegateDraft.Type;
const emptyDelegateDraft = (): DelegateDraft => ({
  botId: "",
  note: "",
  session: "resume",
});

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

/** Keeps the newest copy: RPC replies can arrive after a newer SSE update. */
const upsertChatSession = (
  items: ReadonlyArray<ChatSession>,
  item: ChatSession,
): Array<ChatSession> => {
  const existing = items.find((x) => x.id === item.id);
  return Predicate.isNotUndefined(existing) && existing.updatedAt > item.updatedAt
    ? [...items]
    : upsertById(items, item);
};

/** Upserts a chat session and falls back to the project's first bot if the active one was archived. */
const applyChatSessionUpdate = (model: ControlPlaneModel, session: ChatSession) => {
  const chatSessions = upsertChatSession(model.chatSessions, session);
  if (
    session.archived &&
    model.selection._tag === "ChatSession" &&
    model.selection.chatSessionId === session.id
  ) {
    const fallbackBot = model.bots.find((b) => b.projectId === model.selectedProjectId);
    return {
      chatSessions,
      selection: Predicate.isNotUndefined(fallbackBot)
        ? SelectionBot.make({ botId: fallbackBot.id })
        : SelectionNone.make({}),
    };
  }
  return { chatSessions };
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
 * Bot ids taken: by bots now, and by any bot a task's history names. A renamed
 * bot keeps its id, and a deleted one's stays in that history, so a new bot
 * with the same name gets a numbered id instead.
 */
const botIdsInUse = (model: {
  readonly bots: ReadonlyArray<BotConfig>;
  readonly workTasks: ReadonlyArray<WorkTask>;
}): ReadonlySet<string> =>
  new Set([
    ...model.bots.map((b) => b.id),
    ...model.workTasks.flatMap((w) =>
      [
        w.assignedBotId,
        ...w.activity.flatMap((a) => [
          a.actor._tag === "Bot" ? a.actor.botId : undefined,
          a._tag === "Dispatched" ? a.botId : undefined,
        ]),
      ].filter(Predicate.isNotUndefined),
    ),
  ]);

const unusedBotId = (base: string, taken: ReadonlySet<string>): string => {
  if (base.length === 0 || !taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
};

/**
 * Candidate faces in a picker batch, from the form's nonce and a round counter so
 * `update` stays pure. Ids never contain ".", so a picked face can't equal another
 * bot's automatic (id-seeded) one.
 */
export const avatarCandidates = (form: NewBotForm): ReadonlyArray<NonBlankString> =>
  Array.from({ length: 5 }, (_, i) =>
    NonBlankString.make(`face.${form.avatarNonce}.${form.avatarRound}.${i}`),
  );

/** The face the new bot will get: the picked one, else the automatic one from its id. */
export const newBotAvatarSeed = (form: NewBotForm): string =>
  form.avatarSeed ?? (newBotId(form.projectId, form.name) || `${form.projectId}-new-bot`);

export const ControlPlaneMessage = UiSchema.TaggedEnum({
  SelectedTab: { tab: SidebarTab },
  ToggledSidebarGroup: { group: SidebarGroup },
  SelectedBot: { botId: BotId },
  SelectedChatSession: { chatSessionId: ChatSessionId },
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
  OpenedCreateDialog: { projectId: ProjectId },
  PickedCreateKind: { kind: CreateKind },
  ReturnedToCreateType: {},
  ClosedCreateDialog: {},
  PickedBotRole: { roleId: Schema.NullOr(RoleId) },
  OpenedRoles: {},
  ClosedRoles: {},
  PickedRoleToEdit: { roleId: RoleId },
  StartedNewRole: {},
  ChangedRoleField: { field: RoleField, value: Schema.String },
  SubmittedRole: {},
  RoleCreated: { role: Role },
  RoleUpdated: { role: Role },
  RequestedRoleRemoval: { roleId: RoleId },
  RoleDeleted: { roleId: RoleId },
  ChangedNewBotField: { field: NewBotField, value: Schema.String },
  PickedAvatar: { seed: Schema.NullOr(NonBlankString) },
  ShuffledAvatars: {},
  SubmittedNewBot: {},
  BotRegistered: { bot: BotConfig },
  ChangedNewSessionField: { field: NewSessionField, value: Schema.String },
  SubmittedNewSession: {},
  ChatSessionCreated: { session: ChatSession },
  RequestedForkSession: { chatSessionId: ChatSessionId },
  ChatSessionForked: { session: ChatSession, copiedTasks: Schema.Array(TaskRecord) },
  RequestedArchiveSession: { chatSessionId: ChatSessionId },
  ChatSessionArchived: { session: ChatSession },
  RequestedResetBotSession: { botId: BotId },
  StartedEditing: { item: EditedItem },
  ChangedEditName: { value: Schema.String },
  ChangedEditNotes: { value: Schema.String },
  PickedEditModel: { value: Schema.String },
  PickedEditThinking: { value: Schema.String },
  CancelledEdit: {},
  SubmittedEdit: {},
  BotUpdated: { bot: BotConfig },
  ChatSessionEdited: { session: ChatSession },
  RequestedDelete: { item: EditedItem },
  ConfirmedDelete: {},
  BotRemoved: { botId: BotId },
  ChatSessionDeleted: { chatSessionId: ChatSessionId },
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
  RequestedWorkTaskStatus: { workTaskId: WorkTaskId, status: WorkTaskStatus },
  WorkTaskSaved: { workTask: WorkTask },
  ChangedSendBackComment: { value: Schema.String },
  SubmittedSendBack: { workTaskId: WorkTaskId },
  ToggledRunTrace: { taskId: TaskId },
  LoadedTaskTrace: { taskId: TaskId, traces: Schema.Array(ToolCallTrace) },
  TaskTraceLoadFailed: { taskId: TaskId, message: Schema.String },
  ToggledToolCall: { taskId: TaskId, toolCallId: ToolCallId },
  ChangedPrompt: { prompt: Schema.String },
  MovedSlashSelection: { delta: Schema.Int },
  AcceptedSlashCommand: {},
  PickedSlashCommand: { name: NonBlankString },
  DismissedSlashMenu: {},
  RequestedRefreshModels: {},
  LoadedHarnessModels: { catalog: HarnessCatalog },
  LoadedSlashCommands: { harness: HarnessId, cwd: NonBlankString, list: HarnessCommandList },
  SlashCommandsLoadFailed: { harness: HarnessId, cwd: NonBlankString, message: Schema.String },
  SelectedUsageView: {},
  RequestedRefreshUsage: {},
  LoadedHarnessUsage: { usage: HarnessUsageSnapshot },
  HarnessUsageLoadFailed: { message: Schema.String },
  SubmittedPrompt: {},
  RequestedCancel: { taskId: TaskId },
  RequestedApproval: { approvalId: ApprovalId, response: UserResponse },
  ChangedApprovalDenyReason: { approvalId: ApprovalId, reason: Schema.String },
  SubmittedApprovalDeny: { approvalId: ApprovalId },
  ToggledQuestionOption: {
    approvalId: ApprovalId,
    questionId: NonBlankString,
    label: NonBlankString,
    multiSelect: Schema.Boolean,
  },
  ChangedQuestionFreeText: {
    approvalId: ApprovalId,
    questionId: NonBlankString,
    text: Schema.String,
    clearSelection: Schema.Boolean,
  },
  SubmittedQuestionAnswers: { approvalId: ApprovalId },
  ChangedPlanFeedback: { approvalId: ApprovalId, feedback: Schema.String },
  SubmittedPlanKeepPlanning: { approvalId: ApprovalId },
  LoadedSnapshot: {
    projects: Schema.Array(ProjectConfig),
    roles: Schema.Array(Role),
    bots: Schema.Array(BotConfig),
    chatSessions: Schema.Array(ChatSession),
    workTasks: Schema.Array(WorkTask),
    tasks: Schema.Array(TaskRecord),
  },
  ReceivedEvent: { event: OrchestratorEvent },
  SelectedRoutinesView: {},
  SelectedRoutine: { routineId: RoutineId },
  SelectedRoutineRun: { runId: RoutineRunId },
  SelectedRoutineOutputTab: { tab: RoutineOutputTab },
  RequestedRefreshRoutines: {},
  RequestedRunRoutine: { routineId: RoutineId },
  RequestedToggleRoutinePaused: { routineId: RoutineId, paused: Schema.Boolean },
  RequestedCopyRoutineOutput: { runId: RoutineRunId, text: Schema.String },
  RoutineOutputCopied: { runId: RoutineRunId },
  LoadedRoutines: { result: RoutineListResult },
  LoadedRoutineRuns: { routineId: RoutineId, runs: Schema.Array(RoutineRun) },
  RoutineRan: { run: RoutineRun },
  RoutinesChanged: {},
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
            client.listRoles(),
            client.listBots(),
            client.listChatSessions(),
            client.listWorkTasks(),
            client.listTasks(),
          ]),
          ([projects, roles, bots, chatSessions, workTasks, tasks]) =>
            ControlPlaneMessage.LoadedSnapshot({
              projects,
              roles,
              bots,
              chatSessions,
              workTasks,
              tasks,
            }),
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

export class CreateRole extends Command.Service<CreateRole>()("clankerscode/ui/CreateRole", {
  args: { input: RoleInput },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ input }) =>
        mapCommand(client.createRole(input), (role) => ControlPlaneMessage.RoleCreated({ role }));
    }),
  );
}

export class UpdateRole extends Command.Service<UpdateRole>()("clankerscode/ui/UpdateRole", {
  args: { role: Role },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ role }) =>
        mapCommand(client.updateRole(role), () => ControlPlaneMessage.RoleUpdated({ role }));
    }),
  );
}

export class RemoveRole extends Command.Service<RemoveRole>()("clankerscode/ui/RemoveRole", {
  args: { roleId: RoleId },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ roleId }) =>
        mapCommand(client.removeRole(roleId), () => ControlPlaneMessage.RoleDeleted({ roleId }));
    }),
  );
}

export class CreateChatSession extends Command.Service<CreateChatSession>()(
  "clankerscode/ui/CreateChatSession",
  {
    args: { input: CreateChatSessionInput },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ input }) =>
        mapCommand(client.createChatSession(input), (session) =>
          ControlPlaneMessage.ChatSessionCreated({ session }),
        );
    }),
  );
}

export class ForkChatSession extends Command.Service<ForkChatSession>()(
  "clankerscode/ui/ForkChatSession",
  {
    args: { chatSessionId: ChatSessionId },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ chatSessionId }) =>
        mapCommand(client.forkChatSession({ chatSessionId }), ({ session, copiedTasks }) =>
          ControlPlaneMessage.ChatSessionForked({ session, copiedTasks }),
        );
    }),
  );
}

export class SendToChatSession extends Command.Service<SendToChatSession>()(
  "clankerscode/ui/SendToChatSession",
  {
    args: { chatSessionId: ChatSessionId, prompt: NonBlankString },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ chatSessionId, prompt }) =>
        mapUnitCommand(client.sendToChatSession({ chatSessionId, prompt }));
    }),
  );
}

export class ArchiveChatSession extends Command.Service<ArchiveChatSession>()(
  "clankerscode/ui/ArchiveChatSession",
  {
    args: { chatSessionId: ChatSessionId },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ chatSessionId }) =>
        mapCommand(client.archiveChatSession(chatSessionId), (session) =>
          ControlPlaneMessage.ChatSessionArchived({ session }),
        );
    }),
  );
}

export class ResetBotSession extends Command.Service<ResetBotSession>()(
  "clankerscode/ui/ResetBotSession",
  {
    args: { botId: BotId },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ botId }) => mapUnitCommand(client.resetBotSession(botId));
    }),
  );
}

export class UpdateBot extends Command.Service<UpdateBot>()("clankerscode/ui/UpdateBot", {
  args: { input: UpdateBotInput },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ input }) =>
        mapCommand(client.updateBot(input), (bot) => ControlPlaneMessage.BotUpdated({ bot }));
    }),
  );
}

export class RemoveBot extends Command.Service<RemoveBot>()("clankerscode/ui/RemoveBot", {
  args: { botId: BotId },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ botId }) =>
        mapCommand(client.removeBot(botId), () => ControlPlaneMessage.BotRemoved({ botId }));
    }),
  );
}

export class UpdateChatSession extends Command.Service<UpdateChatSession>()(
  "clankerscode/ui/UpdateChatSession",
  {
    args: { input: UpdateChatSessionInput },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ input }) =>
        mapCommand(client.updateChatSession(input), (session) =>
          ControlPlaneMessage.ChatSessionEdited({ session }),
        );
    }),
  );
}

export class DeleteChatSession extends Command.Service<DeleteChatSession>()(
  "clankerscode/ui/DeleteChatSession",
  {
    args: { chatSessionId: ChatSessionId },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ chatSessionId }) =>
        mapCommand(client.deleteChatSession(chatSessionId), () =>
          ControlPlaneMessage.ChatSessionDeleted({ chatSessionId }),
        );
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

export class UpdateWorkTask extends Command.Service<UpdateWorkTask>()(
  "clankerscode/ui/UpdateWorkTask",
  {
    args: { input: UpdateWorkTaskInput },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ input }) =>
        mapCommand(client.updateWorkTask(input), (workTask) =>
          ControlPlaneMessage.WorkTaskSaved({ workTask }),
        );
    }),
  );
}

export class LoadTaskTrace extends Command.Service<LoadTaskTrace>()(
  "clankerscode/ui/LoadTaskTrace",
  {
    args: { taskId: TaskId },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ taskId }) =>
        client.getTaskTrace(taskId).pipe(
          Effect.match({
            onSuccess: (traces) => ControlPlaneMessage.LoadedTaskTrace({ taskId, traces }),
            onFailure: (err) =>
              ControlPlaneMessage.TaskTraceLoadFailed({ taskId, message: err.message }),
          }),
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
  { args: { approvalId: ApprovalId, response: UserResponse }, success: ControlPlaneMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ approvalId, response }) =>
        mapUnitCommand(client.resolveApproval(approvalId, response));
    }),
  );
}

export class LoadRoutines extends Command.Service<LoadRoutines>()("clankerscode/ui/LoadRoutines", {
  args: {},
  success: ControlPlaneMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return () =>
        mapCommand(client.listRoutines(), (result) =>
          ControlPlaneMessage.LoadedRoutines({ result }),
        );
    }),
  );
}

export class LoadRoutineRuns extends Command.Service<LoadRoutineRuns>()(
  "clankerscode/ui/LoadRoutineRuns",
  { args: { routineId: RoutineId }, success: ControlPlaneMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ routineId }) =>
        mapCommand(client.listRoutineRuns(routineId), (runs) =>
          ControlPlaneMessage.LoadedRoutineRuns({ routineId, runs }),
        );
    }),
  );
}

export class RunRoutine extends Command.Service<RunRoutine>()("clankerscode/ui/RunRoutine", {
  args: { routineId: RoutineId },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ routineId }) =>
        mapCommand(client.runRoutine(routineId), (run) => ControlPlaneMessage.RoutineRan({ run }));
    }),
  );
}

export class SetRoutinePaused extends Command.Service<SetRoutinePaused>()(
  "clankerscode/ui/SetRoutinePaused",
  { args: { routineId: RoutineId, paused: Schema.Boolean }, success: ControlPlaneMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ routineId, paused }) => mapUnitCommand(client.setRoutinePaused(routineId, paused));
    }),
  );
}

export class ClipboardError extends Schema.TaggedError<ClipboardError>()("ClipboardError", {
  message: Schema.String,
}) {}

/** Host-provided clipboard seam (browser provides `navigator.clipboard`, tests/TUI provide their own). */
export class Clipboard extends Context.Service<
  Clipboard,
  { readonly writeText: (text: string) => Effect.Effect<void, ClipboardError> }
>()("clankerscode/ui/Clipboard") {}

export class CopyRoutineOutput extends Command.Service<CopyRoutineOutput>()(
  "clankerscode/ui/CopyRoutineOutput",
  { args: { runId: RoutineRunId, text: Schema.String }, success: ControlPlaneMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const clipboard = yield* Clipboard;
      return ({ runId, text }) =>
        clipboard.writeText(text).pipe(
          Effect.match({
            onSuccess: () => ControlPlaneMessage.RoutineOutputCopied({ runId }),
            onFailure: (err) => ControlPlaneMessage.CommandFailed({ message: err.message }),
          }),
        );
    }),
  );
}

export class LoadHarnessModels extends Command.Service<LoadHarnessModels>()(
  "clankerscode/ui/LoadHarnessModels",
  { args: { refresh: Schema.Boolean }, success: ControlPlaneMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ refresh }) =>
        mapCommand(client.getHarnessModels({ refresh }), (catalog) =>
          ControlPlaneMessage.LoadedHarnessModels({ catalog }),
        );
    }),
  );
}

export class LoadSlashCommands extends Command.Service<LoadSlashCommands>()(
  "clankerscode/ui/LoadSlashCommands",
  {
    args: { harness: HarnessId, cwd: NonBlankString, refresh: Schema.Boolean },
    success: ControlPlaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ harness, cwd, refresh }) =>
        client.getSlashCommands({ harness, cwd, refresh }).pipe(
          Effect.match({
            onSuccess: (list) => ControlPlaneMessage.LoadedSlashCommands({ harness, cwd, list }),
            onFailure: (err) =>
              ControlPlaneMessage.SlashCommandsLoadFailed({ harness, cwd, message: err.message }),
          }),
        );
    }),
  );
}

export class LoadHarnessUsage extends Command.Service<LoadHarnessUsage>()(
  "clankerscode/ui/LoadHarnessUsage",
  { args: { refresh: Schema.Boolean }, success: ControlPlaneMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ refresh }) =>
        client.getHarnessUsage({ refresh }).pipe(
          Effect.match({
            onSuccess: (usage) => ControlPlaneMessage.LoadedHarnessUsage({ usage }),
            onFailure: (err) =>
              ControlPlaneMessage.HarnessUsageLoadFailed({ message: err.message }),
          }),
        );
    }),
  );
}

export const ControlPlaneCommandsLayer = Layer.mergeAll(
  LoadSnapshot.layer,
  LoadHarnessModels.layer,
  LoadSlashCommands.layer,
  LoadHarnessUsage.layer,
  LoadRoutines.layer,
  LoadRoutineRuns.layer,
  RunRoutine.layer,
  SetRoutinePaused.layer,
  CopyRoutineOutput.layer,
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
  CreateRole.layer,
  UpdateRole.layer,
  RemoveRole.layer,
  CreateChatSession.layer,
  ForkChatSession.layer,
  SendToChatSession.layer,
  ArchiveChatSession.layer,
  ResetBotSession.layer,
  UpdateBot.layer,
  RemoveBot.layer,
  UpdateChatSession.layer,
  DeleteChatSession.layer,
  CreateWorkTask.layer,
  UpdateWorkTask.layer,
  DispatchWorkTask.layer,
  LoadTaskTrace.layer,
  DelegateTask.layer,
  CancelTask.layer,
  ResolveApproval.layer,
);

export const ControlPlaneModel = Schema.Struct({
  workspaceArea: WorkspaceArea,
  sidebarTab: SidebarTab,
  collapsedSidebarGroups: Schema.Array(SidebarGroup),
  /** Renaming, re-modelling or deleting the bot or chat on screen. */
  itemEdit: ItemEdit,
  /** Everything on screen is scoped to this project. */
  selectedProjectId: Schema.NullOr(ProjectId),
  projects: Schema.Array(ProjectConfig),
  /** Shared by every project. */
  roles: Schema.Array(Role),
  bots: Schema.Array(BotConfig),
  chatSessions: Schema.Array(ChatSession),
  workTasks: Schema.Array(WorkTask),
  selection: ActiveSelection,
  drawer: DrawerState,
  tasks: Schema.Array(TaskRecord),
  deltas: Schema.Record(TaskId, Schema.String),
  toolTraces: Schema.Record(TaskId, RunTraceState),
  expandedToolCalls: Schema.Array(Schema.String),
  /** Helpers a harness ran natively inside a run; live only. */
  subagents: Schema.Record(TaskId, Schema.Array(Subagent)),
  /** In-progress form state for pending approval/question/plan cards, keyed by request id. */
  requestDrafts: Schema.Record(ApprovalId, RequestDraft),
  prompt: Schema.String,
  harnessCatalog: HarnessCatalog,
  slashCommandsByKey: Schema.Record(Schema.String, SlashCommandsCacheEntry),
  slashMenuIndex: Schema.Int,
  slashMenuDismissed: Schema.Boolean,
  harnessUsage: Schema.NullOr(HarnessUsageSnapshot),
  newProjectForm: NewProjectFormState,
  createDialog: CreateDialogState,
  rolesDialog: RolesDialogState,
  newWorkTaskForm: NewWorkTaskFormState,
  jiraImport: JiraImportState,
  /** The last filter searched, so reopening picks up where you were; null until first use. */
  jiraFilter: Schema.NullOr(JiraFilter),
  jiraProjects: JiraProjectsState,
  delegateDraft: DelegateDraft,
  sendBackComment: Schema.String,
  routinesDir: Schema.String,
  routines: Schema.Array(RoutineSummary),
  routineLoadErrors: Schema.Array(RoutineLoadError),
  selectedRoutineId: Schema.NullOr(RoutineId),
  routineRuns: Schema.Array(RoutineRun),
  selectedRoutineRunId: Schema.NullOr(RoutineRunId),
  routineOutputTab: RoutineOutputTab,
  copiedRoutineRunId: Schema.NullOr(RoutineRunId),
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
 * Switching project: keep the selected bot or one-off chat if it lives there,
 * else take the project's first bot, and drop anything that belonged to the old project.
 */
const switchProject = (model: ControlPlaneModel, projectId: ProjectId) => {
  const firstBot = model.bots.find((b) => b.projectId === projectId);
  const fallback: ActiveSelection = Predicate.isNotUndefined(firstBot)
    ? SelectionBot.make({ botId: firstBot.id })
    : SelectionNone.make({});
  const nextSelection: ActiveSelection = Match.type<ActiveSelection>().pipe(
    Match.tagsExhaustive({
      None: () => fallback,
      Bot: ({ botId }) => {
        const bot = model.bots.find((b) => b.id === botId);
        return Predicate.isNotUndefined(bot) && bot.projectId === projectId
          ? model.selection
          : fallback;
      },
      ChatSession: ({ chatSessionId }) => {
        const session = model.chatSessions.find(
          (s) => s.id === chatSessionId && !s.archived && s.owner._tag === "OneOff",
        );
        return Predicate.isNotUndefined(session) && session.projectId === projectId
          ? model.selection
          : fallback;
      },
    }),
  )(model.selection);
  return {
    selectedProjectId: projectId,
    selection: nextSelection,
    drawer: model.selectedProjectId === projectId ? model.drawer : closedDrawer(),
    createDialog: closedCreateDialog(),
    newWorkTaskForm: closedNewWorkTaskForm(),
    jiraImport: closedJiraImport(),
    delegateDraft: emptyDelegateDraft(),
    sendBackComment: "",
  };
};

const outcomeRank = (outcome: ToolCallOutcome): number =>
  Match.type<ToolCallOutcome>().pipe(
    Match.tagsExhaustive({
      Running: () => 0,
      Interrupted: () => 1,
      Succeeded: () => 2,
      Failed: () => 2,
    }),
  )(outcome);

const pickNewerOutcome = (base: ToolCallOutcome, incoming: ToolCallOutcome): ToolCallOutcome =>
  outcomeRank(incoming) >= outcomeRank(base) ? incoming : base;

const emptyRunTrace = (open: boolean, loadStatus: TraceLoadStatus = "idle"): RunTraceState => ({
  entries: [],
  pendingFinishes: {},
  loadStatus,
  open,
});

const applyToolStarted = (
  current: RunTraceState | undefined,
  toolCallId: ToolCallId,
  name: ToolCallTrace["name"],
  input: ToolCallTrace["input"],
): RunTraceState => {
  const state = current ?? emptyRunTrace(true);
  const pending = state.pendingFinishes[toolCallId];
  const nextPending = { ...state.pendingFinishes };
  delete nextPending[toolCallId];
  const existingIdx = state.entries.findIndex((e) => e.toolCallId === toolCallId);
  const existing = existingIdx !== -1 ? state.entries[existingIdx] : undefined;
  if (Predicate.isNotUndefined(existing)) {
    const outcome = Predicate.isNotUndefined(pending)
      ? pickNewerOutcome(existing.outcome, pending)
      : existing.outcome;
    return {
      ...state,
      entries: state.entries.map((e, i) =>
        i === existingIdx ? ToolCallTrace.make({ toolCallId, name, input, outcome }) : e,
      ),
      pendingFinishes: nextPending,
    };
  }
  const outcome: ToolCallOutcome = Predicate.isNotUndefined(pending)
    ? pending
    : ToolCallRunning.make({});
  return {
    ...state,
    entries: [...state.entries, ToolCallTrace.make({ toolCallId, name, input, outcome })],
    pendingFinishes: nextPending,
  };
};

const applyToolFinished = (
  current: RunTraceState | undefined,
  toolCallId: ToolCallId,
  outcome: ToolCallFinishedOutcome,
): RunTraceState => {
  const state = current ?? emptyRunTrace(false);
  const existingIdx = state.entries.findIndex((e) => e.toolCallId === toolCallId);
  if (existingIdx === -1) {
    const existingPending = state.pendingFinishes[toolCallId];
    return {
      ...state,
      pendingFinishes: {
        ...state.pendingFinishes,
        [toolCallId]: Predicate.isNotUndefined(existingPending)
          ? outcomeRank(outcome) >= outcomeRank(existingPending)
            ? outcome
            : existingPending
          : outcome,
      },
    };
  }
  return {
    ...state,
    entries: state.entries.map((e, i) =>
      i === existingIdx
        ? ToolCallTrace.make({ ...e, outcome: pickNewerOutcome(e.outcome, outcome) })
        : e,
    ),
  };
};

const mergeLoadedTrace = (
  current: RunTraceState | undefined,
  loaded: ReadonlyArray<ToolCallTrace>,
): RunTraceState => {
  const state = current ?? emptyRunTrace(true, "loaded");
  const liveById = new Map<ToolCallId, ToolCallTrace>(state.entries.map((e) => [e.toolCallId, e]));
  const seen = new Set<ToolCallId>();
  const nextPending = { ...state.pendingFinishes };
  const merged: Array<ToolCallTrace> = loaded.map((entry) => {
    seen.add(entry.toolCallId);
    let outcome: ToolCallOutcome = entry.outcome;
    const live = liveById.get(entry.toolCallId);
    if (Predicate.isNotUndefined(live)) {
      outcome = pickNewerOutcome(outcome, live.outcome);
    }
    const pending = nextPending[entry.toolCallId];
    if (Predicate.isNotUndefined(pending)) {
      outcome = pickNewerOutcome(outcome, pending);
      delete nextPending[entry.toolCallId];
    }
    return ToolCallTrace.make({ ...entry, outcome });
  });
  for (const liveEntry of state.entries) {
    if (!seen.has(liveEntry.toolCallId)) {
      merged.push(liveEntry);
    }
  }
  return {
    entries: merged,
    pendingFinishes: nextPending,
    loadStatus: "loaded",
    open: state.open,
  };
};

const interruptRunningEntries = (state: RunTraceState): RunTraceState => {
  const hasRunning = state.entries.some((e) => e.outcome._tag === "Running");
  if (!hasRunning) return state;
  return {
    ...state,
    entries: state.entries.map((e) =>
      e.outcome._tag === "Running"
        ? ToolCallTrace.make({ ...e, outcome: ToolCallInterrupted.make({}) })
        : e,
    ),
  };
};

const pruneRequestDrafts = (
  drafts: Readonly<Record<ApprovalId, RequestDraft>>,
  tasks: ReadonlyArray<TaskRecord>,
): Record<ApprovalId, RequestDraft> => {
  const keys = Object.keys(drafts);
  if (keys.length === 0) return { ...drafts };
  const activeIds = new Set<string>(
    tasks.flatMap((t) =>
      t.state._tag === "WaitingApproval" ? t.state.approvals.map((a) => a.id) : [],
    ),
  );
  const next: Record<ApprovalId, RequestDraft> = {};
  for (const [id, draft] of Object.entries(drafts)) {
    if (activeIds.has(id)) {
      next[ApprovalId.make(id)] = draft;
    }
  }
  return next;
};

const keepByTaskIds = <V>(
  record: Readonly<Record<TaskId, V>>,
  kept: ReadonlyArray<TaskRecord>,
): Record<TaskId, V> => {
  const next: Record<TaskId, V> = {};
  for (const task of kept) {
    const value = record[task.id];
    if (Predicate.isNotUndefined(value)) {
      next[task.id] = value;
    }
  }
  return next;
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

const routinesSub = Subscription.make(
  "routines-changed",
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return client.routinesChanged.pipe(
        Stream.map(() => ControlPlaneMessage.RoutinesChanged()),
        Stream.catch(() => Stream.empty),
      );
    }),
  ),
);

const harnessModelsSub = Subscription.make(
  "harness-models-init",
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return Stream.fromEffect(client.getHarnessModels({ refresh: false })).pipe(
        Stream.map((catalog) => ControlPlaneMessage.LoadedHarnessModels({ catalog })),
        Stream.catch(() => Stream.empty),
      );
    }),
  ),
);

/** Refreshes usage at most every 3 minutes, ONLY while the Usage view is open. */
const usageRefreshSub = Subscription.make(
  "usage-view-refresh",
  Stream.tick("3 minutes").pipe(
    Stream.drop(1),
    Stream.map(() => ControlPlaneMessage.RequestedRefreshUsage()),
  ),
);

export const activeComposerContext = (
  model: ControlPlaneModel,
): Option.Option<{ readonly harness: HarnessId; readonly cwd: NonBlankString }> => {
  const sel = model.selection;
  if (sel._tag === "Bot") {
    const bot = model.bots.find((b) => b.id === sel.botId);
    if (Predicate.isUndefined(bot)) return Option.none();
    const project = model.projects.find((p) => p.id === bot.projectId);
    const cwd = bot.cwd ?? project?.cwd;
    if (Predicate.isUndefined(cwd)) return Option.none();
    return Option.some({ harness: harnessIdOfTarget(bot.target), cwd });
  }
  if (sel._tag === "ChatSession") {
    const session = model.chatSessions.find(
      (s) => s.id === sel.chatSessionId && !s.archived && s.owner._tag === "OneOff",
    );
    if (Predicate.isUndefined(session)) return Option.none();
    return Option.some({ harness: harnessIdOfTarget(session.target), cwd: session.cwd });
  }
  return Option.none();
};

export interface ActiveSlashMenuState {
  readonly open: boolean;
  readonly query: string;
  readonly loading: boolean;
  readonly unavailableReason: string | undefined;
  readonly matches: ReadonlyArray<SlashCommandOption>;
  readonly activeIndex: number;
}

/** Pure view-model of the composer slash-command menu. */
export const activeSlashMenu = (model: ControlPlaneModel): ActiveSlashMenuState => {
  const closed: ActiveSlashMenuState = {
    open: false,
    query: "",
    loading: false,
    unavailableReason: undefined,
    matches: [],
    activeIndex: 0,
  };
  if (model.slashMenuDismissed) return closed;
  const queryOpt = slashQueryOf(model.prompt);
  if (Option.isNone(queryOpt)) return closed;
  const ctxOpt = activeComposerContext(model);
  if (Option.isNone(ctxOpt)) return closed;
  const key = slashCommandsKey(ctxOpt.value.harness, ctxOpt.value.cwd);
  const entry = model.slashCommandsByKey[key];
  if (Predicate.isUndefined(entry) || entry._tag === "Loading") {
    return {
      open: true,
      query: queryOpt.value,
      loading: true,
      unavailableReason: undefined,
      matches: [],
      activeIndex: 0,
    };
  }
  if (entry.list._tag === "Unavailable") {
    return {
      open: true,
      query: queryOpt.value,
      loading: false,
      unavailableReason: entry.list.reason,
      matches: [],
      activeIndex: 0,
    };
  }
  const matches = filterSlashCommands(entry.list.commands, queryOpt.value);
  const activeIndex =
    matches.length === 0
      ? 0
      : ((model.slashMenuIndex % matches.length) + matches.length) % matches.length;
  return {
    open: true,
    query: queryOpt.value,
    loading: false,
    unavailableReason: undefined,
    matches,
    activeIndex,
  };
};

const decodePermissionMode = Schema.decodeUnknownOption(PermissionMode);
const decodeSessionChoice = Schema.decodeUnknownOption(SessionChoice);
const decodeSessionSetup = Schema.decodeUnknownOption(SessionSetup);
const decodeProjectConfig = Schema.decodeUnknownOption(ProjectConfig);
const decodeBotConfig = Schema.decodeUnknownOption(BotConfig);
const decodeRoleGear = Schema.decodeUnknownOption(RoleGear);
const decodeCreateChatSessionInput = Schema.decodeUnknownOption(CreateChatSessionInput);
const decodeCreateWorkTaskInput = Schema.decodeUnknownOption(CreateWorkTaskInput);
const decodeDispatchWorkTaskInput = Schema.decodeUnknownOption(DispatchWorkTaskInput);
const decodeBotId = Schema.decodeUnknownOption(BotId);

/** Whether the conversation this chat was forked from is still on screen, and not being edited. */
const isStillOnForkSource = (model: ControlPlaneModel, fork: ChatSession): boolean => {
  const { selection } = model;
  const origin = fork.forkedFrom;
  if (
    Predicate.isUndefined(origin) ||
    model.workspaceArea !== "projects" ||
    model.sidebarTab !== "sessions"
  ) {
    return false;
  }
  // An edit of something else isn't on screen, so it doesn't count.
  const isEditing = (item: EditedItem) => itemEditFor(model.itemEdit, item)._tag !== "Closed";
  return Match.value(origin).pipe(
    Match.tagsExhaustive({
      Bot: ({ sourceBotId: botId }) =>
        selection._tag === "Bot" &&
        selection.botId === botId &&
        !isEditing(EditedBot.make({ botId })),
      OneOff: ({ sourceSessionId: chatSessionId }) =>
        selection._tag === "ChatSession" &&
        selection.chatSessionId === chatSessionId &&
        !isEditing(EditedChatSession.make({ chatSessionId })),
    }),
  );
};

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
      workspaceArea: "projects",
      sidebarTab: "sessions",
      collapsedSidebarGroups: [],
      itemEdit: ItemEditClosed.make({}),
      selectedProjectId: null,
      projects: [],
      roles: [],
      bots: [],
      chatSessions: [],
      workTasks: [],
      selection: SelectionNone.make({}),
      drawer: closedDrawer(),
      tasks: [],
      deltas: {},
      toolTraces: {},
      expandedToolCalls: [],
      subagents: {},
      requestDrafts: {},
      prompt: "",
      harnessCatalog: fallbackCatalog(),
      slashCommandsByKey: {},
      slashMenuIndex: 0,
      slashMenuDismissed: false,
      harnessUsage: null,
      newProjectForm: closedNewProjectForm(),
      createDialog: closedCreateDialog(),
      rolesDialog: RolesDialogClosed.make({}),
      newWorkTaskForm: closedNewWorkTaskForm(),
      jiraImport: closedJiraImport(),
      jiraFilter: null,
      jiraProjects: JiraProjectsNotLoaded.make({}),
      delegateDraft: emptyDelegateDraft(),
      sendBackComment: "",
      routinesDir: "",
      routines: [],
      routineLoadErrors: [],
      selectedRoutineId: null,
      routineRuns: [],
      selectedRoutineRunId: null,
      routineOutputTab: "output",
      copiedRoutineRunId: null,
      error: null,
    }).run(LoadSnapshot.make({})),
  subscriptions: ({ model }) => [
    eventSub,
    jiraCopiesSub,
    routinesSub,
    harnessModelsSub,
    ...(model.workspaceArea === "usage" ? [usageRefreshSub] : []),
  ],
  update: {
    SelectedTab: ($, { tab }) => $.evolve({ sidebarTab: tab }),
    ToggledSidebarGroup: ($, { group }) => {
      const collapsed = $.model.collapsedSidebarGroups;
      return $.evolve({
        collapsedSidebarGroups: collapsed.includes(group)
          ? collapsed.filter((g) => g !== group)
          : [...collapsed, group],
      });
    },
    SelectedProject: ($, { projectId }) =>
      $.evolve({
        ...switchProject($.model, projectId),
        workspaceArea: "projects",
        newProjectForm: closedNewProjectForm(),
        slashMenuIndex: 0,
        slashMenuDismissed: $.model.prompt.startsWith("/"),
      }),
    SelectedBot: ($, { botId }) => {
      const bot = $.model.bots.find((b) => b.id === botId);
      if (Predicate.isUndefined(bot)) return $.model;
      return $.evolve({
        ...switchProject($.model, bot.projectId),
        selection: SelectionBot.make({ botId }),
        itemEdit: itemEditFor($.model.itemEdit, EditedBot.make({ botId })),
        slashMenuIndex: 0,
        slashMenuDismissed: $.model.prompt.startsWith("/"),
        error: null,
      });
    },
    SelectedChatSession: ($, { chatSessionId }) => {
      const session = $.model.chatSessions.find(
        (s) => s.id === chatSessionId && !s.archived && s.owner._tag === "OneOff",
      );
      if (Predicate.isUndefined(session)) return $.model;
      return $.evolve({
        ...switchProject($.model, session.projectId),
        selection: SelectionChatSession.make({ chatSessionId }),
        sidebarTab: "sessions",
        itemEdit: itemEditFor($.model.itemEdit, EditedChatSession.make({ chatSessionId })),
        slashMenuIndex: 0,
        slashMenuDismissed: $.model.prompt.startsWith("/"),
        error: null,
      });
    },
    OpenedTask: ($, { taskId }) => {
      const task = $.model.tasks.find((t) => t.id === taskId);
      const fallback = () =>
        $.evolve({
          workspaceArea: "projects",
          sidebarTab: "sessions",
          drawer: closedDrawer(),
          error: null,
        });
      if (Predicate.isUndefined(task)) return fallback();
      return Match.value(task.owner).pipe(
        Match.tagsExhaustive({
          Bot: ({ botId }) => {
            const bot = $.model.bots.find((b) => b.id === botId);
            return Predicate.isNotUndefined(bot)
              ? $.evolve({
                  ...switchProject($.model, bot.projectId),
                  workspaceArea: "projects",
                  sidebarTab: "sessions",
                  drawer: closedDrawer(),
                  selection: SelectionBot.make({ botId: bot.id }),
                  error: null,
                })
              : fallback();
          },
          OneOff: ({ chatSessionId }) => {
            const oneOff = $.model.chatSessions.find(
              (s) => s.id === chatSessionId && !s.archived && s.owner._tag === "OneOff",
            );
            return Predicate.isNotUndefined(oneOff)
              ? $.evolve({
                  ...switchProject($.model, oneOff.projectId),
                  workspaceArea: "projects",
                  sidebarTab: "sessions",
                  drawer: closedDrawer(),
                  selection: SelectionChatSession.make({ chatSessionId: oneOff.id }),
                  error: null,
                })
              : fallback();
          },
        }),
      );
    },
    OpenedWorkTask: ($, { workTaskId }) => {
      const workTask = $.model.workTasks.find((w) => w.id === workTaskId);
      if (Predicate.isUndefined(workTask)) return $.model;
      return $.evolve({
        ...switchProject($.model, workTask.projectId),
        sidebarTab: "tasks",
        drawer: DrawerWorkTaskDetail.make({ workTaskId }),
        delegateDraft: emptyDelegateDraft(),
        sendBackComment: "",
        error: null,
      });
    },
    ClosedDrawer: ($) => $.evolve({ drawer: closedDrawer() }),
    ToggledNewProjectForm: ($) =>
      $.evolve({
        workspaceArea: "projects",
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
        selection: SelectionNone.make({}),
        drawer: closedDrawer(),
        newProjectForm: closedNewProjectForm(),
        createDialog: CreateDialogChooseType.make({ projectId: project.id }),
        error: null,
      }),
    OpenedCreateDialog: ($, { projectId }) =>
      $.evolve({
        createDialog: CreateDialogChooseType.make({ projectId }),
        error: null,
      }),
    PickedCreateKind: ($, { kind }) => {
      const dialog = $.model.createDialog;
      if (dialog._tag !== "ChooseType") return $.model;
      const next: CreateDialogState = Match.value(kind).pipe(
        Match.when("bot", () =>
          CreateDialogBot.make({
            form: openNewBotForm(
              dialog.projectId,
              $.model.bots.length,
              $.model.roles,
              $.model.harnessCatalog,
            ),
          }),
        ),
        Match.when("one_off", () =>
          CreateDialogOneOff.make({
            form: openNewSessionForm(dialog.projectId, $.model.harnessCatalog),
          }),
        ),
        Match.exhaustive,
      );
      return $.evolve({ createDialog: next, error: null });
    },
    ReturnedToCreateType: ($) => {
      const dialog = $.model.createDialog;
      if (dialog._tag === "Bot" || dialog._tag === "OneOff") {
        return $.evolve({
          createDialog: CreateDialogChooseType.make({ projectId: dialog.form.projectId }),
          error: null,
        });
      }
      return $.model;
    },
    ClosedCreateDialog: ($) => $.evolve({ createDialog: closedCreateDialog(), error: null }),
    PickedBotRole: ($, { roleId }) => {
      const dialog = $.model.createDialog;
      if (dialog._tag !== "Bot") return $.model;
      const form = dialog.form;
      const roles = $.model.roles;
      const current = form.role;
      const currentRole =
        current._tag === "Shared" ? roles.find((r) => r.id === current.roleId) : undefined;
      if (Predicate.isNull(roleId)) {
        if (current._tag === "Own") return $.model;
        // Its own settings start from the role it had, to tweak from there.
        const own = Predicate.isUndefined(currentRole)
          ? ownBotRole()
          : NewBotOwnRole.make({
              mode: currentRole.mode,
              workerSetup: currentRole.workerSetup,
              systemPrompt: currentRole.systemPrompt,
            });
        return $.evolve({
          createDialog: CreateDialogBot.make({
            form: NewBotForm.make({ ...form, role: own }),
          }),
          error: null,
        });
      }
      const role = roles.find((r) => r.id === roleId);
      if (Predicate.isUndefined(role)) return $.model;
      // A name you typed stays; one a role suggested follows the new role.
      const name = form.name.trim();
      const suggested = name.length === 0 || roles.some((r) => r.botName === name);
      return $.evolve({
        createDialog: CreateDialogBot.make({
          form: NewBotForm.make({
            ...form,
            name: suggested ? role.botName : form.name,
            role: NewBotSharedRole.make({ roleId: role.id }),
          }),
        }),
        error: null,
      });
    },
    OpenedRoles: ($) =>
      $.evolve({
        rolesDialog:
          $.model.rolesDialog._tag === "Open"
            ? $.model.rolesDialog
            : rolesDialogAt($.model.roles, null),
        error: null,
      }),
    ClosedRoles: ($) => $.evolve({ rolesDialog: RolesDialogClosed.make({}) }),
    PickedRoleToEdit: ($, { roleId }) => {
      if ($.model.rolesDialog._tag !== "Open") return $.model;
      return $.evolve({ rolesDialog: rolesDialogAt($.model.roles, roleId), error: null });
    },
    StartedNewRole: ($) => {
      if ($.model.rolesDialog._tag !== "Open") return $.model;
      return $.evolve({
        rolesDialog: RolesDialogOpen.make({
          editing: RoleEditingNew.make({}),
          draft: blankRoleDraft,
        }),
        error: null,
      });
    },
    ChangedRoleField: ($, { field, value }) => {
      const dialog = $.model.rolesDialog;
      if (dialog._tag !== "Open") return $.model;
      const draft = dialog.draft;
      const gear = (next: Option.Option<RoleGear>) => Option.getOrElse(next, () => draft.gear);
      const nextDraft: RoleDraft = Match.value(field).pipe(
        Match.when("name", () => ({ ...draft, name: value })),
        Match.when("shortName", () => ({ ...draft, shortName: value })),
        Match.when("botName", () => ({ ...draft, botName: value })),
        Match.when("systemPrompt", () => ({ ...draft, systemPrompt: value })),
        Match.when("mode", () => ({
          ...draft,
          mode: Option.getOrElse(decodePermissionMode(value), () => draft.mode),
        })),
        Match.when("workerSetup", () => ({
          ...draft,
          workerSetup: Option.getOrElse(decodeSessionSetup(value), () => draft.workerSetup),
        })),
        Match.when("hat", () => ({
          ...draft,
          gear: gear(decodeRoleGear({ ...draft.gear, hat: value })),
        })),
        Match.when("face", () => ({
          ...draft,
          gear: gear(decodeRoleGear({ ...draft.gear, face: value })),
        })),
        Match.when("prop", () => ({
          ...draft,
          gear: gear(decodeRoleGear({ ...draft.gear, prop: value })),
        })),
        Match.when("back", () => ({
          ...draft,
          gear: gear(decodeRoleGear({ ...draft.gear, back: value })),
        })),
        Match.exhaustive,
      );
      return $.evolve({ rolesDialog: RolesDialogOpen.make({ ...dialog, draft: nextDraft }) });
    },
    SubmittedRole: ($) => {
      const dialog = $.model.rolesDialog;
      if (dialog._tag !== "Open") return $.model;
      const input = roleInputOf(dialog.draft);
      if (Option.isNone(input)) {
        return $.evolve({
          error: "A role needs a name, a short name, a bot name and a prompt.",
        });
      }
      return Match.value(dialog.editing).pipe(
        Match.tagsExhaustive({
          New: () => $.evolve({ error: null }).run(CreateRole.make({ input: input.value })),
          Existing: ({ roleId }) =>
            $.evolve({ error: null }).run(
              UpdateRole.make({ role: Role.make({ ...input.value, id: roleId }) }),
            ),
        }),
      );
    },
    RoleCreated: ($, { role }) => {
      const roles = upsertById($.model.roles, role);
      return $.evolve({
        ...withRoles($.model, roles),
        // Still on the new draft: it now edits the role it made (keeping what was
        // typed meanwhile), so saving again updates it rather than making another.
        rolesDialog:
          $.model.rolesDialog._tag === "Open" && $.model.rolesDialog.editing._tag === "New"
            ? RolesDialogOpen.make({
                ...$.model.rolesDialog,
                editing: RoleEditingExisting.make({ roleId: role.id }),
              })
            : $.model.rolesDialog,
      });
    },
    RoleUpdated: ($, { role }) => $.evolve(withRoles($.model, upsertById($.model.roles, role))),
    RequestedRoleRemoval: ($, { roleId }) => $.run(RemoveRole.make({ roleId })),
    RoleDeleted: ($, { roleId }) =>
      $.evolve(
        withRoles(
          $.model,
          $.model.roles.filter((r) => r.id !== roleId),
        ),
      ),
    ChangedNewBotField: ($, { field, value }) => {
      const dialog = $.model.createDialog;
      if (dialog._tag !== "Bot") return $.model;
      const form = dialog.form;
      const nextForm: NewBotForm = Match.value(field).pipe(
        Match.when("name", () => NewBotForm.make({ ...form, name: value })),
        Match.when("systemPrompt", () =>
          form.role._tag === "Own"
            ? NewBotForm.make({ ...form, role: { ...form.role, systemPrompt: value } })
            : form,
        ),
        Match.when("model", () =>
          Option.match(targetOfChoice(value, $.model.harnessCatalog, form.target), {
            onNone: () => form,
            onSome: (target) => NewBotForm.make({ ...form, target }),
          }),
        ),
        Match.when("thinkingLevel", () =>
          Option.match(decodeThinkingLevel(value), {
            onNone: () => form,
            onSome: (level) =>
              NewBotForm.make({ ...form, target: targetWithThinking(form.target, level) }),
          }),
        ),
        // Mode, worker setup and prompt are a shared role's to set; only a bot's own settings change here.
        Match.when("mode", () => {
          const parsed = decodePermissionMode(value);
          return Option.isSome(parsed) && form.role._tag === "Own"
            ? NewBotForm.make({ ...form, role: { ...form.role, mode: parsed.value } })
            : form;
        }),
        Match.when("workerSetup", () => {
          const parsed = decodeSessionSetup(value);
          return Option.isSome(parsed) && form.role._tag === "Own"
            ? NewBotForm.make({ ...form, role: { ...form.role, workerSetup: parsed.value } })
            : form;
        }),
        Match.exhaustive,
      );
      return $.evolve({
        createDialog: CreateDialogBot.make({ form: nextForm }),
        error: null,
      });
    },
    PickedAvatar: ($, { seed }) => {
      const dialog = $.model.createDialog;
      if (dialog._tag !== "Bot") return $.model;
      return $.evolve({
        createDialog: CreateDialogBot.make({
          form: NewBotForm.make({ ...dialog.form, avatarSeed: seed }),
        }),
      });
    },
    ShuffledAvatars: ($) => {
      const dialog = $.model.createDialog;
      if (dialog._tag !== "Bot") return $.model;
      // A picked face from the old batch would vanish from view, so fall back to automatic.
      return $.evolve({
        createDialog: CreateDialogBot.make({
          form: NewBotForm.make({
            ...dialog.form,
            avatarRound: dialog.form.avatarRound + 1,
            avatarSeed: null,
          }),
        }),
      });
    },
    SubmittedNewBot: ($) => {
      const dialog = $.model.createDialog;
      if (dialog._tag !== "Bot") return $.model;
      const form = dialog.form;
      const rawId = unusedBotId(newBotId(form.projectId, form.name), botIdsInUse($.model));
      const avatarSeed = newBotAvatarSeed(form);
      const role = Match.value(form.role).pipe(
        Match.tagsExhaustive({
          Shared: ({ roleId }) => BotSharedRole.make({ roleId }),
          Own: ({ mode, workerSetup, systemPrompt }) => {
            const prompt = systemPrompt.trim();
            // A blank prompt means none; the harness's own default applies.
            return prompt.length > 0
              ? BotOwnRole.make({ mode, workerSetup, systemPrompt: prompt })
              : BotOwnRole.make({ mode, workerSetup });
          },
        }),
      );
      const rawBot = {
        id: rawId,
        projectId: form.projectId,
        name: form.name.trim(),
        target: form.target,
        role,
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
        selection: SelectionBot.make({ botId: bot.id }),
        sidebarTab: "sessions",
        collapsedSidebarGroups: $.model.collapsedSidebarGroups.filter((g) => g !== "bots"),
        createDialog: closedCreateDialog(),
        error: null,
      }),
    ChangedNewSessionField: ($, { field, value }) => {
      const dialog = $.model.createDialog;
      if (dialog._tag !== "OneOff") return $.model;
      const form = dialog.form;
      const nextForm: NewSessionForm = Match.value(field).pipe(
        Match.when("title", () => NewSessionForm.make({ ...form, title: value })),
        Match.when("model", () =>
          Option.match(targetOfChoice(value, $.model.harnessCatalog, form.target), {
            onNone: () => form,
            onSome: (target) => NewSessionForm.make({ ...form, target }),
          }),
        ),
        Match.when("thinkingLevel", () =>
          Option.match(decodeThinkingLevel(value), {
            onNone: () => form,
            onSome: (level) =>
              NewSessionForm.make({ ...form, target: targetWithThinking(form.target, level) }),
          }),
        ),
        Match.when("mode", () => {
          const parsed = decodePermissionMode(value);
          return Option.isSome(parsed)
            ? NewSessionForm.make({ ...form, mode: parsed.value })
            : form;
        }),
        Match.exhaustive,
      );
      return $.evolve({ createDialog: CreateDialogOneOff.make({ form: nextForm }), error: null });
    },
    SubmittedNewSession: ($) => {
      const dialog = $.model.createDialog;
      if (dialog._tag !== "OneOff") return $.model;
      const form = dialog.form;
      const title = form.title.trim() || "Quick chat";
      const inputOpt = decodeCreateChatSessionInput({
        projectId: form.projectId,
        title,
        target: form.target,
        mode: form.mode,
      });
      if (Option.isNone(inputOpt)) {
        return $.evolve({ error: "Invalid session configuration." });
      }
      return $.evolve({ error: null }).run(CreateChatSession.make({ input: inputOpt.value }));
    },
    ChatSessionCreated: ($, { session }) =>
      $.evolve({
        chatSessions: upsertChatSession($.model.chatSessions, session),
        selectedProjectId: session.projectId,
        selection: SelectionChatSession.make({ chatSessionId: session.id }),
        sidebarTab: "sessions",
        collapsedSidebarGroups:
          session.owner._tag === "OneOff"
            ? $.model.collapsedSidebarGroups.filter((g) => g !== "one_off")
            : $.model.collapsedSidebarGroups,
        createDialog: closedCreateDialog(),
        error: null,
      }),
    RequestedForkSession: ($, { chatSessionId }) =>
      $.evolve({ error: null }).run(ForkChatSession.make({ chatSessionId })),
    ChatSessionForked: ($, { session, copiedTasks }) => {
      const added = {
        chatSessions: upsertChatSession($.model.chatSessions, session),
        tasks: copiedTasks.reduce(upsertById, [...$.model.tasks]),
        collapsedSidebarGroups: $.model.collapsedSidebarGroups.filter((g) => g !== "one_off"),
      };
      // Forking takes a while. If you moved on or started an edit, the fork just joins the sidebar.
      if (!isStillOnForkSource($.model, session)) return $.evolve(added);
      return $.evolve({
        ...added,
        selectedProjectId: session.projectId,
        selection: SelectionChatSession.make({ chatSessionId: session.id }),
        sidebarTab: "sessions",
        error: null,
      });
    },
    RequestedArchiveSession: ($, { chatSessionId }) =>
      $.run(ArchiveChatSession.make({ chatSessionId })),
    ChatSessionArchived: ($, { session }) =>
      $.evolve({ ...applyChatSessionUpdate($.model, session), error: null }),
    RequestedResetBotSession: ($, { botId }) => $.run(ResetBotSession.make({ botId })),
    StartedEditing: ($, { item }) => {
      const current = Match.value(item).pipe(
        Match.tagsExhaustive({
          Bot: ({ botId }) =>
            Option.map(Option.fromUndefinedOr($.model.bots.find((b) => b.id === botId)), (bot) => ({
              name: bot.name,
              target: bot.target,
              notes: { before: bot.notes, after: bot.notes },
            })),
          ChatSession: ({ chatSessionId }) =>
            Option.flatMap(
              Option.fromUndefinedOr($.model.chatSessions.find((cs) => cs.id === chatSessionId)),
              (session) =>
                session.owner._tag === "OneOff"
                  ? Option.some({ name: session.owner.title, target: session.target, notes: null })
                  : Option.none(),
            ),
        }),
      );
      return Option.match(current, {
        onNone: () => $.model,
        onSome: ({ name, target, notes }) =>
          $.evolve({ itemEdit: ItemEditing.make({ item, name, target, notes }), error: null }),
      });
    },
    ChangedEditName: ($, { value }) => {
      const edit = $.model.itemEdit;
      if (edit._tag !== "Editing") return $.model;
      return $.evolve({ itemEdit: ItemEditing.make({ ...edit, name: value }) });
    },
    ChangedEditNotes: ($, { value }) => {
      const edit = $.model.itemEdit;
      if (edit._tag !== "Editing" || Predicate.isNull(edit.notes)) return $.model;
      const notes = { before: edit.notes.before, after: value };
      return $.evolve({ itemEdit: ItemEditing.make({ ...edit, notes }) });
    },
    PickedEditModel: ($, { value }) => {
      const edit = $.model.itemEdit;
      if (edit._tag !== "Editing") return $.model;
      return Option.match(targetOfChoice(value, $.model.harnessCatalog, edit.target), {
        onNone: () => $.model,
        onSome: (target) => $.evolve({ itemEdit: ItemEditing.make({ ...edit, target }) }),
      });
    },
    PickedEditThinking: ($, { value }) => {
      const edit = $.model.itemEdit;
      if (edit._tag !== "Editing") return $.model;
      return Option.match(decodeThinkingLevel(value), {
        onNone: () => $.model,
        onSome: (level) =>
          $.evolve({
            itemEdit: ItemEditing.make({
              ...edit,
              target: targetWithThinking(edit.target, level),
            }),
          }),
      });
    },
    CancelledEdit: ($) => $.evolve({ itemEdit: ItemEditClosed.make({}), error: null }),
    SubmittedEdit: ($) => {
      const edit = $.model.itemEdit;
      if (edit._tag !== "Editing") return $.model;
      return Option.match(trimmedText(edit.name), {
        onNone: () => $.evolve({ error: "Give it a name." }),
        onSome: (name) =>
          Match.value(edit.item).pipe(
            Match.tagsExhaustive({
              Bot: ({ botId }) =>
                $.evolve({ error: null }).run(
                  UpdateBot.make({
                    input:
                      Predicate.isNull(edit.notes) || edit.notes.after === edit.notes.before
                        ? UpdateBotInput.make({ botId, name, target: edit.target })
                        : UpdateBotInput.make({
                            botId,
                            name,
                            target: edit.target,
                            notes: edit.notes,
                          }),
                  }),
                ),
              ChatSession: ({ chatSessionId }) =>
                $.evolve({ error: null }).run(
                  UpdateChatSession.make({
                    input: UpdateChatSessionInput.make({
                      chatSessionId,
                      title: name,
                      target: edit.target,
                    }),
                  }),
                ),
            }),
          ),
      });
    },
    BotUpdated: ($, { bot }) =>
      $.evolve({
        bots: upsertById($.model.bots, bot),
        itemEdit: ItemEditClosed.make({}),
        error: null,
      }),
    ChatSessionEdited: ($, { session }) =>
      $.evolve({
        ...applyChatSessionUpdate($.model, session),
        itemEdit: ItemEditClosed.make({}),
        error: null,
      }),
    RequestedDelete: ($, { item }) =>
      $.evolve({ itemEdit: ItemConfirmingDelete.make({ item }), error: null }),
    ConfirmedDelete: ($) => {
      const edit = $.model.itemEdit;
      if (edit._tag !== "ConfirmingDelete") return $.model;
      return Match.value(edit.item).pipe(
        Match.tagsExhaustive({
          Bot: ({ botId }) => $.evolve({ error: null }).run(RemoveBot.make({ botId })),
          ChatSession: ({ chatSessionId }) =>
            $.evolve({ error: null }).run(DeleteChatSession.make({ chatSessionId })),
        }),
      );
    },
    BotRemoved: ($, { botId }) => {
      const sessionIds = new Set(
        $.model.chatSessions
          .filter((cs) =>
            Match.value(cs.owner).pipe(
              Match.tagsExhaustive({
                OneOff: () => false,
                Bot: (owner) => owner.botId === botId,
                WorkTask: (owner) => owner.botId === botId,
              }),
            ),
          )
          .map((cs) => cs.id),
      );
      const keptTasks = $.model.tasks.filter(
        (t) =>
          !(t.owner._tag === "Bot" && t.owner.botId === botId) &&
          !(
            Predicate.isNotUndefined(t.owner.chatSessionId) && sessionIds.has(t.owner.chatSessionId)
          ),
      );
      const keptTaskIds = new Set<string>(keptTasks.map((t) => t.id));
      return $.evolve({
        bots: $.model.bots.filter((b) => b.id !== botId),
        chatSessions: $.model.chatSessions.filter((cs) => !sessionIds.has(cs.id)),
        tasks: keptTasks,
        deltas: keepByTaskIds($.model.deltas, keptTasks),
        toolTraces: keepByTaskIds($.model.toolTraces, keptTasks),
        subagents: keepByTaskIds($.model.subagents, keptTasks),
        expandedToolCalls: $.model.expandedToolCalls.filter((key) => {
          const colon = key.indexOf(":");
          return colon !== -1 && keptTaskIds.has(key.slice(0, colon));
        }),
        selection:
          $.model.selection._tag === "Bot" && $.model.selection.botId === botId
            ? SelectionNone.make({})
            : $.model.selection,
        itemEdit: ItemEditClosed.make({}),
        error: null,
      });
    },
    ChatSessionDeleted: ($, { chatSessionId }) => {
      const keptTasks = $.model.tasks.filter((t) => t.owner.chatSessionId !== chatSessionId);
      const keptTaskIds = new Set<string>(keptTasks.map((t) => t.id));
      return $.evolve({
        chatSessions: $.model.chatSessions.filter((cs) => cs.id !== chatSessionId),
        tasks: keptTasks,
        deltas: keepByTaskIds($.model.deltas, keptTasks),
        toolTraces: keepByTaskIds($.model.toolTraces, keptTasks),
        subagents: keepByTaskIds($.model.subagents, keptTasks),
        expandedToolCalls: $.model.expandedToolCalls.filter((key) => {
          const colon = key.indexOf(":");
          return colon !== -1 && keptTaskIds.has(key.slice(0, colon));
        }),
        selection:
          $.model.selection._tag === "ChatSession" &&
          $.model.selection.chatSessionId === chatSessionId
            ? SelectionNone.make({})
            : $.model.selection,
        itemEdit: ItemEditClosed.make({}),
        error: null,
      });
    },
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
        sendBackComment: "",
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
          Match.when("session", () => ({
            ...$.model.delegateDraft,
            session: Option.getOrElse(
              decodeSessionChoice(value),
              () => $.model.delegateDraft.session,
            ),
          })),
          Match.exhaustive,
        ),
        error: null,
      }),
    SubmittedDelegate: ($, { workTaskId }) => {
      const { botId, note, session } = $.model.delegateDraft;
      const trimmedNote = note.trim();
      const inputOpt = decodeDispatchWorkTaskInput(
        trimmedNote.length > 0
          ? { workTaskId, botId, session, note: trimmedNote }
          : { workTaskId, botId, session },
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
        sendBackComment: "",
        error: null,
      }),
    RequestedWorkTaskStatus: ($, { workTaskId, status }) => {
      const workTask = $.model.workTasks.find((w) => w.id === workTaskId);
      if (
        Predicate.isUndefined(workTask) ||
        workTask.status === status ||
        Predicate.isNotUndefined(activeRunForWorkTask(workTask, $.model.tasks))
      ) {
        return $.model;
      }
      return $.evolve({ error: null }).run(
        UpdateWorkTask.make({ input: { id: workTaskId, status } }),
      );
    },
    WorkTaskSaved: ($, { workTask }) =>
      $.evolve({
        workTasks: upsertWorkTask($.model.workTasks, workTask),
        error: null,
      }),
    ChangedSendBackComment: ($, { value }) => $.evolve({ sendBackComment: value, error: null }),
    SubmittedSendBack: ($, { workTaskId }) => {
      const workTask = $.model.workTasks.find((w) => w.id === workTaskId);
      if (
        Predicate.isUndefined(workTask) ||
        Predicate.isUndefined(workTask.assignedBotId) ||
        Predicate.isNotUndefined(activeRunForWorkTask(workTask, $.model.tasks))
      ) {
        return $.model;
      }
      const commentOpt = trimmedText($.model.sendBackComment);
      if (Option.isNone(commentOpt)) {
        return $.evolve({ error: "Add a comment before sending this task back." });
      }
      return $.evolve({ error: null }).run(
        DispatchWorkTask.make({
          input: {
            workTaskId,
            botId: workTask.assignedBotId,
            session: "resume",
            note: commentOpt.value,
          },
        }),
      );
    },
    ToggledRunTrace: ($, { taskId }) => {
      const current = $.model.toolTraces[taskId];
      if (Predicate.isUndefined(current) || current.loadStatus === "idle") {
        const next: RunTraceState = {
          ...(current ?? emptyRunTrace(true)),
          loadStatus: "loading",
          open: true,
        };
        return $.evolve({
          toolTraces: { ...$.model.toolTraces, [taskId]: next },
        }).run(LoadTaskTrace.make({ taskId }));
      }
      return $.evolve({
        toolTraces: {
          ...$.model.toolTraces,
          [taskId]: { ...current, open: !current.open },
        },
      });
    },
    LoadedTaskTrace: ($, { taskId, traces }) =>
      $.evolve({
        toolTraces: {
          ...$.model.toolTraces,
          [taskId]: mergeLoadedTrace($.model.toolTraces[taskId], traces),
        },
      }),
    TaskTraceLoadFailed: ($, { taskId, message }) => {
      const current = $.model.toolTraces[taskId];
      return $.evolve({
        toolTraces: Predicate.isNotUndefined(current)
          ? {
              ...$.model.toolTraces,
              [taskId]: {
                ...current,
                loadStatus: "idle",
                open: current.entries.length > 0 ? current.open : false,
              },
            }
          : $.model.toolTraces,
        error: message,
      });
    },
    ToggledToolCall: ($, { taskId, toolCallId }) => {
      const key = toolCallKey(taskId, toolCallId);
      const expanded = $.model.expandedToolCalls;
      return $.evolve({
        expandedToolCalls: expanded.includes(key)
          ? expanded.filter((k) => k !== key)
          : [...expanded, key],
      });
    },
    ChangedPrompt: ($, { prompt }) => {
      const base = $.evolve({ prompt, slashMenuIndex: 0, slashMenuDismissed: false });
      const queryOpt = slashQueryOf(prompt);
      if (Option.isNone(queryOpt)) return base;
      const ctxOpt = activeComposerContext($.model);
      if (Option.isNone(ctxOpt)) return base;
      const key = slashCommandsKey(ctxOpt.value.harness, ctxOpt.value.cwd);
      const existing = $.model.slashCommandsByKey[key];
      const shouldRetryUnavailable =
        Predicate.isNotUndefined(existing) &&
        existing._tag === "Loaded" &&
        existing.list._tag === "Unavailable" &&
        prompt === "/";
      if (Predicate.isNotUndefined(existing) && !shouldRetryUnavailable) return base;
      return $.evolve({
        prompt,
        slashMenuIndex: 0,
        slashMenuDismissed: false,
        slashCommandsByKey: {
          ...$.model.slashCommandsByKey,
          [key]: SlashCommandsLoading.make({}),
        },
      }).run(
        LoadSlashCommands.make({
          harness: ctxOpt.value.harness,
          cwd: ctxOpt.value.cwd,
          refresh: shouldRetryUnavailable,
        }),
      );
    },
    MovedSlashSelection: ($, { delta }) => {
      const menu = activeSlashMenu($.model);
      if (!menu.open || menu.matches.length === 0) return $.model;
      const next =
        (((menu.activeIndex + delta) % menu.matches.length) + menu.matches.length) %
        menu.matches.length;
      return $.evolve({ slashMenuIndex: next });
    },
    AcceptedSlashCommand: ($) => {
      const menu = activeSlashMenu($.model);
      const chosen = menu.matches[menu.activeIndex];
      if (!menu.open || Predicate.isUndefined(chosen)) return $.model;
      return $.evolve({
        prompt: `/${chosen.name} `,
        slashMenuIndex: 0,
        slashMenuDismissed: false,
      });
    },
    PickedSlashCommand: ($, { name }) =>
      $.evolve({
        prompt: `/${name} `,
        slashMenuIndex: 0,
        slashMenuDismissed: false,
      }),
    DismissedSlashMenu: ($) => $.evolve({ slashMenuDismissed: true }),
    RequestedRefreshModels: ($) => $.run(LoadHarnessModels.make({ refresh: true })),
    LoadedHarnessModels: ($, { catalog }) => $.evolve({ harnessCatalog: catalog }),
    LoadedSlashCommands: ($, { harness, cwd, list }) => {
      const key = slashCommandsKey(harness, cwd);
      return $.evolve({
        slashCommandsByKey: {
          ...$.model.slashCommandsByKey,
          [key]: SlashCommandsLoaded.make({ list }),
        },
      });
    },
    SlashCommandsLoadFailed: ($, { harness, cwd, message }) => {
      const key = slashCommandsKey(harness, cwd);
      const reason = Option.getOrElse(trimmedText(message), () =>
        NonBlankString.make("Failed to load slash commands."),
      );
      return $.evolve({
        slashCommandsByKey: {
          ...$.model.slashCommandsByKey,
          [key]: SlashCommandsLoaded.make({
            list: HarnessCommandsUnavailable.make({ reason, fetchedAt: 0 }),
          }),
        },
      });
    },
    SelectedUsageView: ($) =>
      $.evolve({
        workspaceArea: "usage",
        newProjectForm: closedNewProjectForm(),
        error: null,
      }).run(LoadHarnessUsage.make({ refresh: true })),
    RequestedRefreshUsage: ($) => $.run(LoadHarnessUsage.make({ refresh: true })),
    LoadedHarnessUsage: ($, { usage }) => $.evolve({ harnessUsage: usage }),
    HarnessUsageLoadFailed: ($, { message }) => {
      const reason = Option.getOrElse(trimmedText(message), () =>
        NonBlankString.make("Usage unavailable."),
      );
      return $.evolve({
        harnessUsage:
          $.model.harnessUsage ??
          HarnessUsageSnapshot.make({
            claude: HarnessUsageUnavailable.make({ reason, checkedAt: 0 }),
            gemini: HarnessUsageUnavailable.make({ reason, checkedAt: 0 }),
          }),
      });
    },
    SubmittedPrompt: ($) => {
      const promptOpt = trimmedText($.model.prompt);
      if (Option.isNone(promptOpt)) {
        return $.model;
      }
      return Match.type<ActiveSelection>().pipe(
        Match.tagsExhaustive({
          None: () => $.model,
          Bot: ({ botId }) =>
            $.evolve({
              prompt: "",
              slashMenuIndex: 0,
              slashMenuDismissed: false,
              error: null,
            }).run(DelegateTask.make({ botId, prompt: promptOpt.value })),
          ChatSession: ({ chatSessionId }) =>
            $.evolve({
              prompt: "",
              slashMenuIndex: 0,
              slashMenuDismissed: false,
              error: null,
            }).run(SendToChatSession.make({ chatSessionId, prompt: promptOpt.value })),
        }),
      )($.model.selection);
    },
    RequestedCancel: ($, { taskId }) => $.run(CancelTask.make({ taskId })),
    RequestedApproval: ($, { approvalId, response }) =>
      $.run(ResolveApproval.make({ approvalId, response })),
    ChangedApprovalDenyReason: ($, { approvalId, reason }) =>
      $.evolve({
        requestDrafts: {
          ...$.model.requestDrafts,
          [approvalId]: ApprovalRequestDraft.make({ denyReason: reason }),
        },
      }),
    SubmittedApprovalDeny: ($, { approvalId }) => {
      const draft = $.model.requestDrafts[approvalId];
      const reason =
        Predicate.isNotUndefined(draft) && draft._tag === "ApprovalDraft"
          ? Option.getOrUndefined(trimmedText(draft.denyReason))
          : undefined;
      const response = Predicate.isNotUndefined(reason)
        ? ApprovalDeny.make({ reason })
        : ApprovalDeny.make({});
      return $.run(ResolveApproval.make({ approvalId, response }));
    },
    ToggledQuestionOption: ($, { approvalId, questionId, label, multiSelect }) => {
      const existing = $.model.requestDrafts[approvalId];
      const answers =
        Predicate.isNotUndefined(existing) && existing._tag === "QuestionDraft"
          ? existing.answers
          : {};
      const entry = answers[questionId] ?? emptyQuestionDraftAnswer();
      const nextEntry: QuestionDraftAnswer = multiSelect
        ? {
            selectedLabels: entry.selectedLabels.includes(label)
              ? entry.selectedLabels.filter((l) => l !== label)
              : [...entry.selectedLabels, label],
            freeText: entry.freeText,
          }
        : {
            selectedLabels: [label],
            freeText: "",
          };
      return $.evolve({
        requestDrafts: {
          ...$.model.requestDrafts,
          [approvalId]: QuestionRequestDraft.make({
            answers: { ...answers, [questionId]: nextEntry },
          }),
        },
      });
    },
    ChangedQuestionFreeText: ($, { approvalId, questionId, text, clearSelection }) => {
      const existing = $.model.requestDrafts[approvalId];
      const answers =
        Predicate.isNotUndefined(existing) && existing._tag === "QuestionDraft"
          ? existing.answers
          : {};
      const entry = answers[questionId] ?? emptyQuestionDraftAnswer();
      const nextEntry: QuestionDraftAnswer = {
        selectedLabels: clearSelection && text.trim().length > 0 ? [] : entry.selectedLabels,
        freeText: text,
      };
      return $.evolve({
        requestDrafts: {
          ...$.model.requestDrafts,
          [approvalId]: QuestionRequestDraft.make({
            answers: { ...answers, [questionId]: nextEntry },
          }),
        },
      });
    },
    SubmittedQuestionAnswers: ($, { approvalId }) => {
      const request = $.model.tasks
        .flatMap((t) => (t.state._tag === "WaitingApproval" ? t.state.approvals : []))
        .find((r) => r.id === approvalId);
      if (Predicate.isUndefined(request) || request._tag !== "Question") return $.model;
      const draft = $.model.requestDrafts[approvalId];
      if (!isQuestionDraftReady(request.questions, draft) || draft?._tag !== "QuestionDraft") {
        return $.model;
      }
      const answers = request.questions.map((q) => {
        const entry = draft.answers[q.id] ?? emptyQuestionDraftAnswer();
        const trimmed = entry.freeText.trim();
        return trimmed.length > 0
          ? QuestionAnswer.make({
              questionId: q.id,
              selectedLabels: [...entry.selectedLabels],
              freeText: trimmed,
            })
          : QuestionAnswer.make({
              questionId: q.id,
              selectedLabels: [...entry.selectedLabels],
            });
      });
      return $.run(
        ResolveApproval.make({ approvalId, response: QuestionAnswered.make({ answers }) }),
      );
    },
    ChangedPlanFeedback: ($, { approvalId, feedback }) =>
      $.evolve({
        requestDrafts: {
          ...$.model.requestDrafts,
          [approvalId]: PlanRequestDraft.make({ feedback }),
        },
      }),
    SubmittedPlanKeepPlanning: ($, { approvalId }) => {
      const draft = $.model.requestDrafts[approvalId];
      const feedback =
        Predicate.isNotUndefined(draft) && draft._tag === "PlanDraft"
          ? Option.getOrUndefined(trimmedText(draft.feedback))
          : undefined;
      const response = Predicate.isNotUndefined(feedback)
        ? PlanKeepPlanning.make({ feedback })
        : PlanKeepPlanning.make({});
      return $.run(ResolveApproval.make({ approvalId, response }));
    },
    LoadedSnapshot: ($, { projects, roles, bots, chatSessions, workTasks, tasks }) => {
      // Keep the current project if it still exists, else follow the selected bot/session, else the first.
      const { selectedBot, selectedSession } = Match.value($.model.selection).pipe(
        Match.tagsExhaustive({
          None: () => ({ selectedBot: undefined, selectedSession: undefined }),
          Bot: ({ botId }) => ({
            selectedBot: bots.find((b) => b.id === botId),
            selectedSession: undefined,
          }),
          ChatSession: ({ chatSessionId }) => ({
            selectedBot: undefined,
            selectedSession: chatSessions.find(
              (s) => s.id === chatSessionId && !s.archived && s.owner._tag === "OneOff",
            ),
          }),
        }),
      );
      const projectId =
        projects.find((p) => p.id === $.model.selectedProjectId)?.id ??
        selectedBot?.projectId ??
        selectedSession?.projectId ??
        projects[0]?.id ??
        null;
      const firstBot = bots.find((b) => b.projectId === projectId);
      const selection: ActiveSelection =
        Predicate.isNotUndefined(selectedSession) && selectedSession.projectId === projectId
          ? SelectionChatSession.make({ chatSessionId: selectedSession.id })
          : Predicate.isNotUndefined(selectedBot) && selectedBot.projectId === projectId
            ? SelectionBot.make({ botId: selectedBot.id })
            : Predicate.isNotUndefined(firstBot)
              ? SelectionBot.make({ botId: firstBot.id })
              : SelectionNone.make({});
      return $.evolve({
        ...withRoles($.model, roles),
        projects: [...projects],
        bots: [...bots],
        chatSessions: [...chatSessions],
        workTasks: [...workTasks],
        tasks: [...tasks],
        requestDrafts: pruneRequestDrafts($.model.requestDrafts, tasks),
        selectedProjectId: projectId,
        selection,
      });
    },
    ReceivedEvent: ($, { event }) =>
      Match.type<OrchestratorEvent>().pipe(
        Match.tagsExhaustive({
          TaskUpdated: ({ task }) => {
            const nextTasks = upsertById($.model.tasks, task);
            const currentTrace = $.model.toolTraces[task.id];
            const isTerminal =
              task.state._tag === "Done" ||
              task.state._tag === "Failed" ||
              task.state._tag === "Cancelled";
            return $.evolve({
              tasks: nextTasks,
              requestDrafts: pruneRequestDrafts($.model.requestDrafts, nextTasks),
              toolTraces:
                isTerminal && Predicate.isNotUndefined(currentTrace)
                  ? {
                      ...$.model.toolTraces,
                      [task.id]: interruptRunningEntries(currentTrace),
                    }
                  : $.model.toolTraces,
            });
          },
          WorkTaskUpdated: ({ workTask }) =>
            $.evolve({ workTasks: upsertWorkTask($.model.workTasks, workTask) }),
          ChatSessionUpdated: ({ session }) => $.evolve(applyChatSessionUpdate($.model, session)),
          BotSaved: ({ bot }) => $.evolve({ bots: upsertById($.model.bots, bot) }),
          RoleSaved: ({ role }) => $.evolve(withRoles($.model, upsertById($.model.roles, role))),
          RoleRemoved: ({ roleId }) =>
            $.evolve(
              withRoles(
                $.model,
                $.model.roles.filter((r) => r.id !== roleId),
              ),
            ),
          RateLimitObserved: ({ harness, window, observedAt }) => {
            const base =
              $.model.harnessUsage ??
              HarnessUsageSnapshot.make({
                claude: HarnessUsageUnavailable.make({
                  reason: NonBlankString.make("Not checked yet."),
                  checkedAt: 0,
                }),
                gemini: HarnessUsageUnavailable.make({
                  reason: NonBlankString.make("Not checked yet."),
                  checkedAt: 0,
                }),
              });
            return $.evolve({
              harnessUsage: HarnessUsageSnapshot.make({
                claude:
                  harness === "claude"
                    ? mergeUsageWindow(base.claude, window, observedAt)
                    : base.claude,
                gemini:
                  harness === "gemini"
                    ? mergeUsageWindow(base.gemini, window, observedAt)
                    : base.gemini,
              }),
            });
          },
          TaskTextDelta: ({ taskId, text }) =>
            $.evolve({
              deltas: {
                ...$.model.deltas,
                [taskId]: `${$.model.deltas[taskId] ?? ""}${text}`,
              },
            }),
          TaskToolStarted: ({ taskId, toolCallId, name, input }) =>
            $.evolve({
              toolTraces: {
                ...$.model.toolTraces,
                [taskId]: applyToolStarted($.model.toolTraces[taskId], toolCallId, name, input),
              },
            }),
          TaskToolFinished: ({ taskId, toolCallId, outcome }) =>
            $.evolve({
              toolTraces: {
                ...$.model.toolTraces,
                [taskId]: applyToolFinished($.model.toolTraces[taskId], toolCallId, outcome),
              },
            }),
          TaskSubagentUpdated: ({ taskId, subagent }) =>
            $.evolve({
              subagents: {
                ...$.model.subagents,
                [taskId]: upsertById($.model.subagents[taskId] ?? [], subagent),
              },
            }),
          ApprovalRequested: () => $.model,
          ApprovalResolved: ({ approvalId }) => {
            if (Predicate.isUndefined($.model.requestDrafts[approvalId])) return $.model;
            const nextDrafts = { ...$.model.requestDrafts };
            delete nextDrafts[approvalId];
            return $.evolve({ requestDrafts: nextDrafts });
          },
        }),
      )(event),
    SelectedRoutinesView: ($) =>
      $.evolve({
        workspaceArea: "routines",
        newProjectForm: closedNewProjectForm(),
        error: null,
      }).run(
        LoadRoutines.make({}),
        ...(Predicate.isNotNull($.model.selectedRoutineId)
          ? [LoadRoutineRuns.make({ routineId: $.model.selectedRoutineId })]
          : []),
      ),
    SelectedRoutine: ($, { routineId }) =>
      $.evolve({
        selectedRoutineId: routineId,
        selectedRoutineRunId: null,
        routineOutputTab: "output",
        copiedRoutineRunId: null,
        error: null,
      }).run(LoadRoutineRuns.make({ routineId })),
    SelectedRoutineRun: ($, { runId }) =>
      $.evolve({
        selectedRoutineRunId: runId,
        routineOutputTab: "output",
        copiedRoutineRunId: null,
      }),
    SelectedRoutineOutputTab: ($, { tab }) =>
      $.evolve({ routineOutputTab: tab, copiedRoutineRunId: null }),
    RequestedRefreshRoutines: ($) =>
      $.evolve({ error: null }).run(
        LoadRoutines.make({}),
        ...(Predicate.isNotNull($.model.selectedRoutineId)
          ? [LoadRoutineRuns.make({ routineId: $.model.selectedRoutineId })]
          : []),
      ),
    RequestedRunRoutine: ($, { routineId }) =>
      $.evolve({ error: null, copiedRoutineRunId: null }).run(RunRoutine.make({ routineId })),
    RequestedToggleRoutinePaused: ($, { routineId, paused }) =>
      $.evolve({ error: null }).run(SetRoutinePaused.make({ routineId, paused })),
    RequestedCopyRoutineOutput: ($, { runId, text }) =>
      $.evolve({ error: null }).run(CopyRoutineOutput.make({ runId, text })),
    RoutineOutputCopied: ($, { runId }) => $.evolve({ copiedRoutineRunId: runId, error: null }),
    LoadedRoutines: ($, { result }) => {
      const stillExists =
        Predicate.isNotNull($.model.selectedRoutineId) &&
        result.routines.some((r) => r.id === $.model.selectedRoutineId);
      const nextSelectedId = stillExists
        ? $.model.selectedRoutineId
        : (result.routines[0]?.id ?? null);
      const changedSelection = nextSelectedId !== $.model.selectedRoutineId;
      const next = $.evolve({
        routinesDir: result.routinesDir,
        routines: [...result.routines],
        routineLoadErrors: [...result.loadErrors],
        selectedRoutineId: nextSelectedId,
        routineRuns: changedSelection ? [] : $.model.routineRuns,
        selectedRoutineRunId: changedSelection ? null : $.model.selectedRoutineRunId,
      });
      return Predicate.isNotNull(nextSelectedId) && changedSelection
        ? next.run(LoadRoutineRuns.make({ routineId: nextSelectedId }))
        : next;
    },
    LoadedRoutineRuns: ($, { routineId, runs }) => {
      if ($.model.selectedRoutineId !== routineId) return $.model;
      const stillExists =
        Predicate.isNotNull($.model.selectedRoutineRunId) &&
        runs.some((r) => r.id === $.model.selectedRoutineRunId);
      return $.evolve({
        routineRuns: [...runs],
        selectedRoutineRunId: stillExists ? $.model.selectedRoutineRunId : (runs[0]?.id ?? null),
      });
    },
    RoutineRan: ($, { run }) =>
      $.evolve({
        selectedRoutineRunId: run.id,
        error: null,
      }).run(LoadRoutines.make({}), LoadRoutineRuns.make({ routineId: run.routineId })),
    RoutinesChanged: ($) =>
      $.model.workspaceArea === "routines"
        ? $.run(
            LoadRoutines.make({}),
            ...(Predicate.isNotNull($.model.selectedRoutineId)
              ? [LoadRoutineRuns.make({ routineId: $.model.selectedRoutineId })]
              : []),
          )
        : $.model,
    CommandSucceeded: ($) => $.evolve({ error: null }),
    CommandFailed: ($, { message }) => $.evolve({ error: message }),
  },
  head: () => [Head.title("clankerscode")],
});
