import { Effect, Layer, Match, Option, Predicate, Schema, Stream, Record } from "effect";
import { Command, Component, Head, Router, Subscription, UiSchema } from "effect/ui";
import {
  HarnessCatalog,
  HarnessUsageSnapshot,
  HarnessUsageUnavailable,
  fallbackCatalog,
  mergeUsageWindow,
} from "../harness/controlsSchema.ts";
import { HarnessTarget, NonBlankString, Subagent, ToolCallId } from "../harness/schema.ts";
import { UserResponse, trimmedText } from "../harness/userRequests.ts";
import {
  ApprovalId,
  BotConfig,
  BotId,
  ChatSession,
  ChatSessionId,
  CreateWorkTaskInput,
  OrchestratorEvent,
  ProjectConfig,
  ProjectId,
  Role,
  RoleId,
  DispatchWorkTaskInput,
  type PendingRequest,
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
  WorkTask,
  type WorkTaskActor,
} from "../orchestrator/schema.ts";
import { RoutineId } from "../routines/schema.ts";
import { AppRoute, ProjectRoute, type SidebarTab } from "./routes.ts";
import { ImportJiraIssuesInput, JiraImportResult, JiraKey } from "../rpc/jira.ts";
import { JiraFilter } from "../rpc/jiraFilter.ts";
import {
  callServer,
  toCompletion,
  type ClientFailure,
  describeClientFailure,
  liveFeed,
  OrchestratorClient,
} from "./OrchestratorClient.ts";

export const SidebarGroup = Schema.Literals(["bots", "one_off"]);
export type SidebarGroup = typeof SidebarGroup.Type;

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

const isWorking = ({ state }: TaskRecord): boolean =>
  state._tag === "Running" || state._tag === "WaitingApproval";

export const chatTitle = (chat: ChatSession): string =>
  chat.owner._tag === "OneOff" ? chat.owner.title : chat.id;

/** The turns of a bot or a one-off chat. */
export const turnsOf = (
  tasks: ReadonlyArray<TaskRecord>,
  { id }: BotConfig | ChatSession,
): ReadonlyArray<TaskRecord> =>
  tasks.filter(({ owner }) => (owner._tag === "Bot" ? owner.botId : owner.chatSessionId) === id);

export interface BotStatus {
  readonly mood: "waiting" | "working" | "broken" | "idle";
  readonly pending: ReadonlyArray<PendingRequest>;
}

/** What a bot or chat is up to, by its turns; the ones a fork copied don't count. */
export const statusOf = (turns: ReadonlyArray<TaskRecord>): BotStatus => {
  const states = turns.filter((t) => Predicate.isUndefined(t.inheritedFrom)).map((t) => t.state);
  const pending = states.flatMap((s) => (s._tag === "WaitingApproval" ? s.approvals : []));
  if (pending.length > 0) return { mood: "waiting", pending };
  if (states.some((s) => s._tag === "Running")) return { mood: "working", pending };
  return { mood: states.at(-1)?._tag === "Failed" ? "broken" : "idle", pending };
};

/** Why a conversation can't be forked now; undefined when it can. */
export const forkBlocker = (
  conversation: ChatSession | undefined,
  target: HarnessTarget,
  turns: ReadonlyArray<TaskRecord>,
  forking: boolean,
): string | undefined => {
  if (forking) return "Forking conversation…";
  if (turns.some(isWorking)) return "Wait for the current turn to finish before forking.";
  return Predicate.isUndefined(conversation?.target.sessionId) ||
    conversation.target._tag !== target._tag
    ? "Send a message first to start a session before forking."
    : undefined;
};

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

/** What came of the last import, shown in the panel while it stays open. */
export const JiraImportFailedNote = Schema.TaggedStruct("Failed", { message: Schema.String });
export const JiraImportSkippedNote = Schema.TaggedStruct("Skipped", {
  keys: Schema.Array(JiraKey),
});
export const JiraImportNote = Schema.Union([JiraImportFailedNote, JiraImportSkippedNote]);
export type JiraImportNote = typeof JiraImportNote.Type;

/** The "Find Jira work" dialog, opened from a project's Tasks tab. */
export const JiraImportClosed = Schema.TaggedStruct("Closed", {});
export const JiraImportOpen = Schema.TaggedStruct("Open", {
  projectId: ProjectId,
  /** Picked keys, in the order they were picked. */
  picked: Schema.Array(JiraKey),
  /** Why the last import added nothing; the panel stays open so you can act on it. */
  note: Schema.NullOr(JiraImportNote),
});
export const JiraImportState = Schema.Union([JiraImportClosed, JiraImportOpen]);
export type JiraImportState = typeof JiraImportState.Type;

/** Jira keys a project already has tasks for. */
export const importedJiraKeys = (
  workTasks: ReadonlyArray<WorkTask>,
  projectId: ProjectId,
): ReadonlyArray<string> =>
  workTasks.flatMap((task) =>
    task.projectId === projectId &&
    task.source._tag === "External" &&
    task.source.provider === "jira"
      ? [task.source.externalKey]
      : [],
  );

const closedJiraImport = (): JiraImportState => JiraImportClosed.make({});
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

/** Keeps the newest copy: RPC replies can arrive after a newer SSE update. */
const upsertNewest = <T extends { readonly id: string; readonly updatedAt: number }>(
  items: ReadonlyArray<T>,
  item: T,
): ReadonlyArray<T> =>
  items.some((x) => x.id === item.id && x.updatedAt > item.updatedAt)
    ? items
    : upsertById(items, item);

export const slugifyId = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");

/**
 * Bot ids taken: by bots now, and by any bot a task's history names. A renamed
 * bot keeps its id, and a deleted one's stays in that history, so a new bot
 * with the same name gets a numbered id instead.
 */
export const botIdsInUse = (model: {
  readonly bots: ReadonlyArray<BotConfig>;
  readonly workTasks: ReadonlyArray<WorkTask>;
}): ReadonlyArray<string> => [
  ...new Set([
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
  ]),
];

export const ControlPlaneMessage = UiSchema.TaggedEnum({
  /** Asked to go somewhere; `ChangedRoute` follows, as it does for back and forward. */
  Went: { route: AppRoute },
  ChangedRoute: { route: AppRoute },
  ToggledSidebarGroup: { group: SidebarGroup },
  SubmittedNewProject: { project: ProjectConfig },
  ProjectRegistered: { project: ProjectConfig },
  OpenedCreateDialog: { projectId: ProjectId },
  ClosedCreateDialog: {},
  OpenedRoles: {},
  ClosedRoles: {},
  RoleSaved: { role: Role },
  RoleDeleted: { roleId: RoleId },
  BotRegistered: { bot: BotConfig },
  ChatSessionCreated: { session: ChatSession },
  RequestedForkSession: { chatSessionId: ChatSessionId },
  ChatSessionForked: { session: ChatSession, copiedTasks: Schema.Array(TaskRecord) },
  RequestedArchiveSession: { chatSessionId: ChatSessionId },
  ChatSessionArchived: { session: ChatSession },
  RequestedResetBotSession: { botId: BotId },
  /** Started, changed or dropped an edit or a delete question. */
  ChangedItemEdit: { edit: ItemEdit },
  SubmittedEdit: {},
  BotUpdated: { bot: BotConfig },
  ChatSessionEdited: { session: ChatSession },
  ConfirmedDelete: {},
  BotRemoved: { botId: BotId },
  ChatSessionDeleted: { chatSessionId: ChatSessionId },
  ToggledNewWorkTaskForm: { projectId: ProjectId },
  SubmittedNewWorkTask: { input: CreateWorkTaskInput, delegateTo: Schema.NullOr(BotId) },
  WorkTaskCreated: { workTask: WorkTask, delegateTo: Schema.NullOr(BotId) },
  OpenedJiraImport: { projectId: ProjectId },
  /** An outside press is ignored while something is picked, so a stray click loses nothing. */
  ClosedJiraImport: { outsidePress: Schema.Boolean },
  /** Filters worth reopening the dialog with: the ones searched last. */
  SearchedJira: { filter: JiraFilter },
  PickedJiraIssues: { keys: Schema.Array(JiraKey) },
  SubmittedJiraImport: {},
  JiraIssuesImported: { projectId: ProjectId, result: JiraImportResult },
  JiraImportFailed: { projectId: ProjectId, message: Schema.String },
  WorkTaskSaved: { workTask: WorkTask },
  ToggledRunTrace: { taskId: TaskId },
  LoadedTaskTrace: { taskId: TaskId, traces: Schema.Array(ToolCallTrace) },
  TaskTraceLoadFailed: { taskId: TaskId, message: Schema.String },
  ToggledToolCall: { taskId: TaskId, toolCallId: ToolCallId },
  ChangedPrompt: { prompt: Schema.String },
  RequestedRefreshModels: {},
  LoadedHarnessModels: { catalog: HarnessCatalog },
  RequestedRefreshUsage: {},
  LoadedHarnessUsage: { usage: HarnessUsageSnapshot },
  HarnessUsageLoadFailed: { message: Schema.String },
  SubmittedPrompt: {},
  RequestedCancel: { taskId: TaskId },
  RequestedApproval: { approvalId: ApprovalId, response: UserResponse },
  /** Typed into a request's card; it's kept while you look elsewhere. */
  DraftedRequest: { approvalId: ApprovalId, draft: RequestDraft },
  LoadedSnapshot: {
    projects: Schema.Array(ProjectConfig),
    roles: Schema.Array(Role),
    bots: Schema.Array(BotConfig),
    chatSessions: Schema.Array(ChatSession),
    workTasks: Schema.Array(WorkTask),
    tasks: Schema.Array(TaskRecord),
  },
  ReceivedEvent: { event: OrchestratorEvent },
  CommandSucceeded: {},
  CommandFailed: { message: Schema.String },
});
export type ControlPlaneMessage = typeof ControlPlaneMessage.Type;

/** A page's own error goes to the banner they share; null clears it. */
export const reported = ({ error }: { readonly error: string | null }) =>
  Predicate.isNull(error)
    ? ControlPlaneMessage.CommandSucceeded()
    : ControlPlaneMessage.CommandFailed({ message: error });

/** Runs a call and turns its outcome into a message; failures go to the error banner unless placed elsewhere. */
const reply = <A>(
  call: Effect.Effect<A, ClientFailure>,
  onSuccess: (value: A) => ControlPlaneMessage,
  onFailure: (message: string) => ControlPlaneMessage = (message) =>
    ControlPlaneMessage.CommandFailed({ message }),
): Effect.Effect<ControlPlaneMessage> =>
  Effect.match(call, { onSuccess, onFailure: (error) => onFailure(describeClientFailure(error)) });

const commandSucceeded = () => ControlPlaneMessage.CommandSucceeded();

/** A Command body that talks to the server. */
const viaServer = <Args>(
  run: (client: OrchestratorClient["Service"], args: Args) => Effect.Effect<ControlPlaneMessage>,
) => Effect.map(OrchestratorClient, (client) => (args: Args) => run(client, args));

export class LoadSnapshot extends Command.Service<LoadSnapshot>()("clankerscode/ui/LoadSnapshot", {
  args: {},
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    viaServer((client) =>
      reply(
        Effect.all({
          projects: client.ListProjects(),
          roles: client.ListRoles(),
          bots: client.ListBots(),
          chatSessions: client.ListChatSessions(),
          workTasks: client.ListWorkTasks(),
          tasks: client.ListTasks(),
        }),
        ControlPlaneMessage.LoadedSnapshot,
      ),
    ),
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
    viaServer((client, { project }) =>
      reply(client.RegisterProject(project), () =>
        ControlPlaneMessage.ProjectRegistered({ project }),
      ),
    ),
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
    viaServer((client, { chatSessionId }) =>
      reply(client.ForkChatSession({ chatSessionId }), ({ session, copiedTasks }) =>
        ControlPlaneMessage.ChatSessionForked({ session, copiedTasks }),
      ),
    ),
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
    viaServer((client, { chatSessionId, prompt }) =>
      reply(client.SendToChatSession({ chatSessionId, prompt }), commandSucceeded),
    ),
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
    viaServer((client, { chatSessionId }) =>
      reply(client.ArchiveChatSession({ chatSessionId }), (session) =>
        ControlPlaneMessage.ChatSessionArchived({ session }),
      ),
    ),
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
    viaServer((client, { botId }) => reply(client.ResetBotSession({ botId }), commandSucceeded)),
  );
}

export class UpdateBot extends Command.Service<UpdateBot>()("clankerscode/ui/UpdateBot", {
  args: { input: UpdateBotInput },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    viaServer((client, { input }) =>
      reply(client.UpdateBot(input), (bot) => ControlPlaneMessage.BotUpdated({ bot })),
    ),
  );
}

export class RemoveBot extends Command.Service<RemoveBot>()("clankerscode/ui/RemoveBot", {
  args: { botId: BotId },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    viaServer((client, { botId }) =>
      reply(client.RemoveBot({ botId }), () => ControlPlaneMessage.BotRemoved({ botId })),
    ),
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
    viaServer((client, { input }) =>
      reply(client.UpdateChatSession(input), (session) =>
        ControlPlaneMessage.ChatSessionEdited({ session }),
      ),
    ),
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
    viaServer((client, { chatSessionId }) =>
      reply(client.DeleteChatSession({ chatSessionId }), () =>
        ControlPlaneMessage.ChatSessionDeleted({ chatSessionId }),
      ),
    ),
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
    // Replies name their project: the panel may be showing another one by then.
    viaServer((client, { input }) =>
      reply(
        client.ImportJiraIssues(input),
        (result) => ControlPlaneMessage.JiraIssuesImported({ projectId: input.projectId, result }),
        (message) =>
          ControlPlaneMessage.JiraImportFailed({
            projectId: input.projectId,
            message,
          }),
      ),
    ),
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
    viaServer((client, { input, delegateTo }) =>
      reply(client.CreateWorkTask(input), (workTask) =>
        ControlPlaneMessage.WorkTaskCreated({ workTask, delegateTo }),
      ),
    ),
  );
}

/** Starts a bot on a work task. */
export class DispatchWorkTask extends Command.Service<DispatchWorkTask>()(
  "clankerscode/ui/DispatchWorkTask",
  { args: { input: DispatchWorkTaskInput }, success: WorkTask, error: Schema.String },
) {
  static readonly layer = this.toLayer(
    callServer((client, { input }) =>
      Effect.map(toCompletion(client.DispatchWorkTask(input)), ({ workTask }) => workTask),
    ),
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
    viaServer((client, { taskId }) =>
      reply(
        client.GetTaskTrace({ taskId }),
        (traces) => ControlPlaneMessage.LoadedTaskTrace({ taskId, traces }),
        (message) => ControlPlaneMessage.TaskTraceLoadFailed({ taskId, message }),
      ),
    ),
  );
}

export class DelegateTask extends Command.Service<DelegateTask>()("clankerscode/ui/DelegateTask", {
  args: { botId: BotId, prompt: NonBlankString },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    viaServer((client, { botId, prompt }) =>
      reply(client.DelegateTask({ botId, prompt }), commandSucceeded),
    ),
  );
}

export class CancelTask extends Command.Service<CancelTask>()("clankerscode/ui/CancelTask", {
  args: { taskId: TaskId },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    viaServer((client, { taskId }) => reply(client.CancelTask({ taskId }), commandSucceeded)),
  );
}

export class ResolveApproval extends Command.Service<ResolveApproval>()(
  "clankerscode/ui/ResolveApproval",
  { args: { approvalId: ApprovalId, response: UserResponse }, success: ControlPlaneMessage },
) {
  static readonly layer = this.toLayer(
    viaServer((client, { approvalId, response }) =>
      reply(client.ResolveApproval({ approvalId, response }), commandSucceeded),
    ),
  );
}

export class LoadHarnessModels extends Command.Service<LoadHarnessModels>()(
  "clankerscode/ui/LoadHarnessModels",
  { args: { refresh: Schema.Boolean }, success: ControlPlaneMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    viaServer((client, { refresh }) =>
      reply(client.GetHarnessModels({ refresh }), (catalog) =>
        ControlPlaneMessage.LoadedHarnessModels({ catalog }),
      ),
    ),
  );
}

export class LoadHarnessUsage extends Command.Service<LoadHarnessUsage>()(
  "clankerscode/ui/LoadHarnessUsage",
  { args: { refresh: Schema.Boolean }, success: ControlPlaneMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    viaServer((client, { refresh }) =>
      reply(
        client.GetHarnessUsage({ refresh }),
        (usage) => ControlPlaneMessage.LoadedHarnessUsage({ usage }),
        (message) => ControlPlaneMessage.HarnessUsageLoadFailed({ message }),
      ),
    ),
  );
}

export const ControlPlaneCommandsLayer = Layer.mergeAll(
  LoadSnapshot.layer,
  LoadHarnessModels.layer,
  LoadHarnessUsage.layer,
  ImportJiraIssues.layer,
  RegisterProject.layer,
  ForkChatSession.layer,
  SendToChatSession.layer,
  ArchiveChatSession.layer,
  ResetBotSession.layer,
  UpdateBot.layer,
  RemoveBot.layer,
  UpdateChatSession.layer,
  DeleteChatSession.layer,
  CreateWorkTask.layer,
  DispatchWorkTask.layer,
  LoadTaskTrace.layer,
  DelegateTask.layer,
  CancelTask.layer,
  ResolveApproval.layer,
);

export const ControlPlaneModel = Schema.Struct({
  route: AppRoute,
  /** The project last on screen and what it showed, to come back to from other pages. */
  place: Schema.NullOr(ProjectRoute),
  /** The routine picked last. */
  routineId: Schema.NullOr(RoutineId),
  collapsedSidebarGroups: Schema.Array(SidebarGroup),
  /** Renaming, re-modelling or deleting the bot or chat on screen. */
  itemEdit: ItemEdit,
  projects: Schema.Array(ProjectConfig),
  /** Shared by every project. */
  roles: Schema.Array(Role),
  bots: Schema.Array(BotConfig),
  chatSessions: Schema.Array(ChatSession),
  workTasks: Schema.Array(WorkTask),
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
  harnessUsage: Schema.NullOr(HarnessUsageSnapshot),
  /** The project a bot or chat is being added to. */
  creatingIn: Schema.NullOr(ProjectId),
  /** The project whose new-task form is open. */
  addingTaskIn: Schema.NullOr(ProjectId),
  rolesOpen: Schema.Boolean,
  jiraImport: JiraImportState,
  /** The last filter searched, so reopening picks up where you were; null until first use. */
  jiraFilter: Schema.NullOr(JiraFilter),
  error: Schema.NullOr(Schema.String),
});
export type ControlPlaneModel = typeof ControlPlaneModel.Type;

const upsertById = <T extends { readonly id: string }>(
  items: ReadonlyArray<T>,
  item: T,
): ReadonlyArray<T> => {
  const idx = items.findIndex((x) => x.id === item.id);
  if (idx === -1) return [...items, item];
  return items.map((x, i) => (i === idx ? item : x));
};

type OneOffs = ReadonlyArray<ChatSession>;

export interface Shown {
  readonly project: ProjectConfig | undefined;
  /** The project's own. */
  readonly bots: ReadonlyArray<BotConfig>;
  readonly chats: OneOffs;
  readonly workTasks: ReadonlyArray<WorkTask>;
  readonly tab: SidebarTab;
  /** The conversation: at most one of these. */
  readonly bot: BotConfig | undefined;
  readonly chat: ChatSession | undefined;
  readonly workTask: WorkTask | undefined;
}

/** What the project area shows: the first project and its first bot until something is picked. */
export const shownIn = (model: ControlPlaneModel): Shown => {
  const { place } = model;
  const picked = model.projects.find((p) => p.id === place?.params.projectId);
  const project = picked ?? model.projects[0];
  const bots = model.bots.filter((b) => b.projectId === project?.id);
  const oneOffs = model.chatSessions.filter(
    (s) => s.projectId === project?.id && s.owner._tag === "OneOff",
  );
  const chats = oneOffs.filter((s) => !s.archived);
  const workTasks = model.workTasks.filter((w) => w.projectId === project?.id);
  const search = picked && place?.search;
  const chat = chats.find((s) => s.id === search?.chat);
  // Closing a chat falls back to the first bot; one that was deleted leaves nothing selected.
  const isOpen = search?.chat && !oneOffs.some((s) => s.id === search.chat && s.archived);
  const bot = isOpen ? undefined : search?.bot ? bots.find((b) => b.id === search.bot) : bots[0];
  return {
    project,
    bots,
    chats,
    workTasks,
    tab: place?.search.tab ?? "sessions",
    bot,
    chat,
    workTask: workTasks.find((w) => w.id === search?.task),
  };
};

/** A project as last seen, with `change`; another project starts afresh on the same tab. */
const routeTo = (
  { place }: ControlPlaneModel,
  projectId: ProjectId,
  change: Partial<ProjectRoute["search"]> = {},
): ProjectRoute => {
  const search =
    place?.params.projectId === projectId ? place.search : { tab: place?.search.tab ?? "sessions" };
  return AppRoute.Project({ params: { projectId }, search: { ...search, ...change } });
};

export const goTo = (...to: Parameters<typeof routeTo>): ControlPlaneMessage =>
  ControlPlaneMessage.Went({ route: routeTo(...to) });

/** `place` without a bot or chat that's gone, so it opens on the first bot. */
const withoutGone = (
  { params, search }: ProjectRoute,
  { bots, chatSessions }: Pick<ControlPlaneModel, "bots" | "chatSessions">,
): ProjectRoute =>
  AppRoute.Project({
    params,
    search: {
      ...search,
      bot: bots.find((b) => b.id === search.bot)?.id,
      chat: chatSessions.find((s) => s.id === search.chat)?.id,
    },
  });

/** A project as you left it. */
export const goToProject = (model: ControlPlaneModel, projectId: ProjectId): ControlPlaneMessage =>
  ControlPlaneMessage.Went({ route: withoutGone(routeTo(model, projectId), model) });

/** Where a run's conversation is. */
export const goToRun = (model: ControlPlaneModel, taskId: TaskId): ControlPlaneMessage => {
  const owner = model.tasks.find((t) => t.id === taskId)?.owner;
  const bot = model.bots.find((b) => owner?._tag === "Bot" && b.id === owner.botId);
  const chat = model.chatSessions.find(
    (s) => owner?._tag === "OneOff" && s.id === owner.chatSessionId && !s.archived,
  );
  const projectId = bot?.projectId ?? chat?.projectId ?? shownIn(model).project?.id;
  const change = { tab: "sessions", task: undefined } as const;
  if (Predicate.isUndefined(projectId)) return ControlPlaneMessage.Went({ route: AppRoute.Home() });
  return bot || chat
    ? goTo(model, projectId, { ...change, bot: bot?.id, chat: chat?.id })
    : goTo(model, projectId, change);
};

/** Opens something just made. From Usage or Routines you stay there, and find it when you're back. */
const reveal = ({ route }: ControlPlaneModel, to: ProjectRoute) =>
  Router.push(AppRoute, route._tag === "Usage" || route._tag === "Routines" ? route : to).pipe(
    Command.asNoop,
  );

/** The item in the header, which an edit in progress belongs to. */
const shownItem = (model: ControlPlaneModel): EditedItem | undefined => {
  const { bot, chat } = shownIn(model);
  return chat
    ? EditedChatSession.make({ chatSessionId: chat.id })
    : bot && EditedBot.make({ botId: bot.id });
};

/** What arriving at `route` changes. */
const arrivalAt = (model: ControlPlaneModel, route: AppRoute) => {
  const { creatingIn, addingTaskIn, jiraImport, itemEdit } = model;
  if (route._tag === "Usage" || route._tag === "NewProject") return { route, error: null };
  if (route._tag === "Routines") {
    return { route, routineId: route.search.routine ?? model.routineId, error: null };
  }
  // What was open belongs to its project, and an edit to its bot or chat.
  const next = { ...model, place: route._tag === "Project" ? route : null };
  const projectId = shownIn(next).project?.id;
  const isSameProject = projectId === shownIn(model).project?.id;
  const item = shownItem(next);
  return {
    route,
    place: next.place,
    itemEdit: isSameProject && item ? itemEditFor(itemEdit, item) : itemEdit,
    creatingIn: creatingIn === projectId ? creatingIn : null,
    addingTaskIn: addingTaskIn === projectId ? addingTaskIn : null,
    jiraImport:
      jiraImport._tag === "Open" && jiraImport.projectId !== projectId
        ? closedJiraImport()
        : jiraImport,
    error: null,
  };
};

/** `model` without some runs: their traces, text and requests go too. */
const withTasks = (model: ControlPlaneModel, tasks: ReadonlyArray<TaskRecord>) => {
  const kept = new Set<string>(tasks.map((t) => t.id));
  const keep = <V>(record: Readonly<Record<TaskId, V>>) =>
    Record.filter(record, (_, id) => kept.has(id));
  return {
    tasks,
    deltas: keep(model.deltas),
    toolTraces: keep(model.toolTraces),
    subagents: keep(model.subagents),
    expandedToolCalls: model.expandedToolCalls.filter((key) => kept.has(key.split(":")[0] ?? "")),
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

/** Drafts of requests still waiting for an answer. */
const pruneRequestDrafts = (
  drafts: ControlPlaneModel["requestDrafts"],
  tasks: ReadonlyArray<TaskRecord>,
) => {
  const waiting = new Set<string>(statusOf(tasks).pending.map((request) => request.id));
  return Record.filter(drafts, (_, id) => waiting.has(id));
};

const eventSub = Subscription.make(
  "orchestrator-events",
  liveFeed((client) => client.Events()).pipe(
    Stream.map((event) => ControlPlaneMessage.ReceivedEvent({ event })),
  ),
);

const harnessModelsSub = Subscription.make(
  "harness-models-init",
  Stream.unwrap(
    Effect.map(OrchestratorClient, (client) =>
      Stream.fromEffect(client.GetHarnessModels({ refresh: false })).pipe(
        Stream.map((catalog) => ControlPlaneMessage.LoadedHarnessModels({ catalog })),
        Stream.catch(() => Stream.empty),
      ),
    ),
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

/** Whether the conversation this chat was forked from is still on screen, and not being edited. */
const isStillOnForkSource = (model: ControlPlaneModel, { forkedFrom }: ChatSession): boolean => {
  const { tab } = shownIn(model);
  const item = shownItem(model);
  const isArea = model.route._tag === "Project" || model.route._tag === "Home";
  if (!forkedFrom || !item || !isArea || tab !== "sessions") return false;
  const source = Match.value(forkedFrom).pipe(
    Match.tagsExhaustive({
      Bot: ({ sourceBotId }) => EditedBot.make({ botId: sourceBotId }),
      OneOff: ({ sourceSessionId }) => EditedChatSession.make({ chatSessionId: sourceSessionId }),
    }),
  );
  return sameItem(source, item) && itemEditFor(model.itemEdit, item)._tag === "Closed";
};

/**
 * Host-agnostic Effect UI logic for the control plane.
 * Finish with `Html.component(ControlPlaneLogic)` for web or `OpenTui.component(ControlPlaneLogic)` for terminal.
 */
export const ControlPlaneLogic = Component.define({
  name: "ControlPlane",
  props: Schema.Struct({ route: AppRoute }),
  model: ControlPlaneModel,
  message: ControlPlaneMessage,
}).logic({
  init: ($) => {
    const { route } = $.props;
    const start = $.set({
      route,
      place: route._tag === "Project" ? route : null,
      routineId: (route._tag === "Routines" && route.search.routine) || null,
      collapsedSidebarGroups: [],
      itemEdit: ItemEditClosed.make({}),
      projects: [],
      roles: [],
      bots: [],
      chatSessions: [],
      workTasks: [],
      tasks: [],
      deltas: {},
      toolTraces: {},
      expandedToolCalls: [],
      subagents: {},
      requestDrafts: {},
      prompt: "",
      harnessCatalog: fallbackCatalog(),
      harnessUsage: null,
      creatingIn: null,
      addingTaskIn: null,
      rolesOpen: false,
      jiraImport: closedJiraImport(),
      jiraFilter: null,
      error: null,
    }).run(LoadSnapshot.make({}));
    return route._tag === "Usage" ? start.run(LoadHarnessUsage.make({ refresh: true })) : start;
  },
  subscriptions: ({ model }) => [
    eventSub,
    harnessModelsSub,
    model.route._tag === "Usage" && usageRefreshSub,
    Router.subscription(AppRoute, model.route, (route) =>
      ControlPlaneMessage.ChangedRoute({ route }),
    ),
  ],
  update: {
    Went: ($, { route }) => {
      const { route: from } = $.model;
      // Already there, so the router has nothing to report.
      if (AppRoute.print(route) === AppRoute.print(from)) {
        const here = $.evolve(arrivalAt($.model, route));
        return route._tag === "Usage" ? here.run(LoadHarnessUsage.make({ refresh: true })) : here;
      }
      // The first routine picks itself once listed; that's no step to go back through.
      const isAutomatic =
        route._tag === "Routines" && from._tag === "Routines" && !from.search.routine;
      return isAutomatic
        ? $.run(Router.replace(AppRoute, route).pipe(Command.asNoop))
        : $.run(Router.push(AppRoute, route).pipe(Command.asNoop));
    },
    ChangedRoute: ($, { route }) => {
      const next = $.evolve(arrivalAt($.model, route));
      return route._tag === "Usage" ? next.run(LoadHarnessUsage.make({ refresh: true })) : next;
    },
    ToggledSidebarGroup: ($, { group }) => {
      const collapsed = $.model.collapsedSidebarGroups;
      return $.evolve({
        collapsedSidebarGroups: collapsed.includes(group)
          ? collapsed.filter((g) => g !== group)
          : [...collapsed, group],
      });
    },
    SubmittedNewProject: ($, { project }) =>
      $.evolve({ error: null }).run(RegisterProject.make({ project })),
    ProjectRegistered: ($, { project }) => {
      const place = routeTo($.model, project.id, { tab: "sessions" });
      return $.evolve({
        projects: upsertById($.model.projects, project),
        place,
        creatingIn: project.id,
        error: null,
      }).run(reveal($.model, place));
    },
    OpenedCreateDialog: ($, { projectId }) => $.evolve({ creatingIn: projectId, error: null }),
    ClosedCreateDialog: ($) => $.evolve({ creatingIn: null, error: null }),
    OpenedRoles: ($) => $.evolve({ rolesOpen: true, error: null }),
    ClosedRoles: ($) => $.evolve({ rolesOpen: false }),
    RoleSaved: ($, { role }) => $.evolve({ roles: upsertById($.model.roles, role) }),
    RoleDeleted: ($, { roleId }) =>
      $.evolve({ roles: $.model.roles.filter((r) => r.id !== roleId) }),
    BotRegistered: ($, { bot }) => {
      const change = { tab: "sessions", bot: bot.id, chat: undefined } as const;
      const place = routeTo($.model, bot.projectId, change);
      return $.evolve({
        bots: upsertById($.model.bots, bot),
        place,
        collapsedSidebarGroups: $.model.collapsedSidebarGroups.filter((g) => g !== "bots"),
        creatingIn: null,
        error: null,
      }).run(reveal($.model, place));
    },
    ChatSessionCreated: ($, { session }) => {
      const change = { tab: "sessions", chat: session.id, bot: undefined } as const;
      const place = routeTo($.model, session.projectId, change);
      return $.evolve({
        chatSessions: upsertNewest($.model.chatSessions, session),
        place,
        collapsedSidebarGroups: $.model.collapsedSidebarGroups.filter((g) => g !== "one_off"),
        creatingIn: null,
        error: null,
      }).run(reveal($.model, place));
    },
    RequestedForkSession: ($, { chatSessionId }) =>
      $.evolve({ error: null }).run(ForkChatSession.make({ chatSessionId })),
    ChatSessionForked: ($, { session, copiedTasks }) => {
      const next = $.evolve({
        chatSessions: upsertNewest($.model.chatSessions, session),
        tasks: copiedTasks.reduce<ReadonlyArray<TaskRecord>>(upsertById, $.model.tasks),
        collapsedSidebarGroups: $.model.collapsedSidebarGroups.filter((g) => g !== "one_off"),
      });
      // Forking takes a while. If you moved on or started an edit, the fork just joins the sidebar.
      return isStillOnForkSource($.model, session)
        ? next.run(
            reveal(
              $.model,
              routeTo($.model, session.projectId, { chat: session.id, bot: undefined }),
            ),
          )
        : next;
    },
    RequestedArchiveSession: ($, { chatSessionId }) =>
      $.run(ArchiveChatSession.make({ chatSessionId })),
    ChatSessionArchived: ($, { session }) =>
      $.evolve({ chatSessions: upsertNewest($.model.chatSessions, session), error: null }),
    RequestedResetBotSession: ($, { botId }) => $.run(ResetBotSession.make({ botId })),
    ChangedItemEdit: ($, { edit }) => $.evolve({ itemEdit: edit, error: null }),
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
        chatSessions: upsertNewest($.model.chatSessions, session),
        itemEdit: ItemEditClosed.make({}),
        error: null,
      }),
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
      const { chatSessions, tasks } = $.model;
      const isItsSession = ({ owner }: ChatSession) =>
        owner._tag !== "OneOff" && owner.botId === botId;
      // Deleting what's open leaves nothing selected, rather than another bot to type at.
      const { bot, project } = shownIn($.model);
      const wasOpen = project && bot?.id === botId;
      const sessionIds = new Set<string>(chatSessions.filter(isItsSession).map((s) => s.id));
      return $.evolve({
        ...withTasks(
          $.model,
          tasks.filter(
            ({ owner }) =>
              !(owner._tag === "Bot" && owner.botId === botId) &&
              !sessionIds.has(owner.chatSessionId ?? ""),
          ),
        ),
        place: wasOpen
          ? routeTo($.model, project.id, { bot: botId, chat: undefined })
          : $.model.place,
        bots: $.model.bots.filter((b) => b.id !== botId),
        chatSessions: chatSessions.filter((s) => !isItsSession(s)),
        itemEdit: ItemEditClosed.make({}),
        error: null,
      });
    },
    ChatSessionDeleted: ($, { chatSessionId }) =>
      $.evolve({
        ...withTasks(
          $.model,
          $.model.tasks.filter((t) => t.owner.chatSessionId !== chatSessionId),
        ),
        chatSessions: $.model.chatSessions.filter((s) => s.id !== chatSessionId),
        itemEdit: ItemEditClosed.make({}),
        error: null,
      }),
    ToggledNewWorkTaskForm: ($, { projectId }) =>
      $.evolve({
        addingTaskIn: $.model.addingTaskIn === projectId ? null : projectId,
        jiraImport: closedJiraImport(),
        error: null,
      }),
    SubmittedNewWorkTask: ($, task) =>
      $.evolve({ error: null }).run(
        CreateWorkTask.make({ input: task.input, delegateTo: task.delegateTo }),
      ),
    WorkTaskCreated: ($, { workTask, delegateTo }) => {
      const place = routeTo($.model, workTask.projectId, { tab: "tasks", task: workTask.id });
      const next = $.evolve({
        workTasks: upsertNewest($.model.workTasks, workTask),
        place,
        addingTaskIn: null,
        error: null,
      }).run(reveal($.model, place));
      return Predicate.isNull(delegateTo)
        ? next
        : next.run(
            DispatchWorkTask.make({ input: { workTaskId: workTask.id, botId: delegateTo } }).pipe(
              Command.match({
                onSuccess: (dispatched) =>
                  ControlPlaneMessage.WorkTaskSaved({ workTask: dispatched }),
                onFailure: (message) => ControlPlaneMessage.CommandFailed({ message }),
              }),
            ),
          );
    },
    OpenedJiraImport: ($, { projectId }) => {
      const current = $.model.jiraImport;
      if (current._tag === "Open" && current.projectId === projectId) return $.model;
      return $.evolve({
        jiraImport: JiraImportOpen.make({ projectId, picked: [], note: null }),
        addingTaskIn: null,
        error: null,
      });
    },
    ClosedJiraImport: ($, { outsidePress }) => {
      const panel = $.model.jiraImport;
      if (panel._tag === "Open" && outsidePress && panel.picked.length > 0) return $.model;
      return $.evolve({ jiraImport: closedJiraImport() });
    },
    SearchedJira: ($, { filter }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open") return $.model;
      return $.evolve({
        jiraFilter: filter,
        jiraImport: JiraImportOpen.make({ ...panel, note: null }),
      });
    },
    PickedJiraIssues: ($, { keys }) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open") return $.model;
      return $.evolve({ jiraImport: JiraImportOpen.make({ ...panel, picked: keys, note: null }) });
    },
    SubmittedJiraImport: ($) => {
      const panel = $.model.jiraImport;
      if (panel._tag !== "Open") return $.model;
      const [first, ...rest] = panel.picked;
      if (Predicate.isUndefined(first)) return $.model;
      return $.evolve({ jiraImport: JiraImportOpen.make({ ...panel, note: null }) }).run(
        ImportJiraIssues.make({ input: { projectId: panel.projectId, keys: [first, ...rest] } }),
      );
    },
    JiraIssuesImported: ($, { projectId, result }) => {
      const workTasks = result.imported.reduce<ReadonlyArray<WorkTask>>(
        upsertNewest,
        $.model.workTasks,
      );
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
            picked: [],
            note: JiraImportSkippedNote.make({ keys: result.alreadyImported }),
          }),
        });
      }
      // A single import is probably what you want to look at next.
      const change = { tab: "tasks", task: only.id } as const;
      const place = routeTo($.model, projectId, others.length === 0 ? change : { tab: "tasks" });
      return $.evolve({ workTasks, place, jiraImport: closedJiraImport(), error: null }).run(
        reveal($.model, place),
      );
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
    WorkTaskSaved: ($, { workTask }) =>
      $.evolve({ workTasks: upsertNewest($.model.workTasks, workTask), error: null }),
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
    ChangedPrompt: ($, { prompt }) => $.evolve({ prompt }),
    RequestedRefreshModels: ($) => $.run(LoadHarnessModels.make({ refresh: true })),
    LoadedHarnessModels: ($, { catalog }) => $.evolve({ harnessCatalog: catalog }),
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
      const { bot, chat } = shownIn($.model);
      return Option.match(trimmedText($.model.prompt), {
        onNone: () => $.model,
        onSome: (prompt) => {
          const sent = $.evolve({ prompt: "", error: null });
          if (chat) return sent.run(SendToChatSession.make({ chatSessionId: chat.id, prompt }));
          return bot ? sent.run(DelegateTask.make({ botId: bot.id, prompt })) : $.model;
        },
      });
    },
    RequestedCancel: ($, { taskId }) => $.run(CancelTask.make({ taskId })),
    RequestedApproval: ($, { approvalId, response }) =>
      $.run(ResolveApproval.make({ approvalId, response })),
    DraftedRequest: ($, { approvalId, draft }) =>
      $.evolve({ requestDrafts: { ...$.model.requestDrafts, [approvalId]: draft } }),
    LoadedSnapshot: ($, { projects, roles, bots, chatSessions, workTasks, tasks }) => {
      const { place, route } = $.model;
      const isKnown = projects.some((p) => p.id === place?.params.projectId);
      const next = $.evolve({
        projects,
        roles,
        bots,
        chatSessions,
        workTasks,
        tasks,
        place: place && isKnown ? withoutGone(place, { bots, chatSessions }) : null,
        requestDrafts: pruneRequestDrafts($.model.requestDrafts, tasks),
      });
      // A link to a project that's gone
      return route._tag === "Project" && !isKnown
        ? next.run(Router.replace(AppRoute, AppRoute.Home()).pipe(Command.asNoop))
        : next;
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
            $.evolve({ workTasks: upsertNewest($.model.workTasks, workTask) }),
          ChatSessionUpdated: ({ session }) =>
            $.evolve({ chatSessions: upsertNewest($.model.chatSessions, session) }),
          BotSaved: ({ bot }) => $.evolve({ bots: upsertById($.model.bots, bot) }),
          RoleSaved: ({ role }) => $.evolve({ roles: upsertById($.model.roles, role) }),
          RoleRemoved: ({ roleId }) =>
            $.evolve({ roles: $.model.roles.filter((r) => r.id !== roleId) }),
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
    CommandSucceeded: ($) => $.evolve({ error: null }),
    CommandFailed: ($, { message }) => $.evolve({ error: message }),
  },
  head: () => [Head.title("clankerscode")],
});
