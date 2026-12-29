import { Context, Effect, Layer, Match, Predicate, Schedule, Schema, Stream } from "effect";
import type { HttpClient } from "effect/http";
import { RpcClient, RpcSerialization, RpcTest } from "effect/rpc";
import type {
  HarnessCatalog,
  HarnessCommandList,
  HarnessUsageSnapshot,
} from "../harness/controlsSchema.ts";
import type { HarnessId, NonBlankString } from "../harness/schema.ts";
import type { UserResponse } from "../harness/userRequests.ts";
import {
  ApprovalId,
  BotConfig,
  type BotId,
  ChatSession,
  type ChatSessionId,
  CreateChatSessionInput,
  CreateWorkTaskInput,
  DelegateTaskInput,
  DispatchWorkTaskInput,
  type ForkChatSessionInput,
  type ForkChatSessionResult,
  OrchestratorError,
  OrchestratorEvent,
  ProjectConfig,
  type Role,
  type RoleId,
  type RoleInput,
  type ProjectId,
  SendToChatSessionInput,
  type UpdateBotInput,
  type UpdateChatSessionInput,
  type UpdateWorkTaskInput,
  TaskId,
  TaskRecord,
  type ToolCallTrace,
  WorkTask,
} from "../orchestrator/schema.ts";
import type {
  RoutineId,
  RoutineListResult,
  RoutineRun,
  RoutinesChangedEvent,
} from "../routines/schema.ts";
import { RoutineError } from "../routines/schema.ts";
import type { DirectoryListing } from "../rpc/directories.ts";
import type {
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
  JiraCopyChanged,
} from "../rpc/jira.ts";
import type { JiraFilter } from "../rpc/jiraFilter.ts";
import { OrchestratorRpcs } from "../rpc/OrchestratorRpc.ts";

export class ClientError extends Schema.TaggedError<ClientError>()("ClientError", {
  message: Schema.String,
}) {}

const isOrchestratorError = Schema.is(OrchestratorError);
const isRoutineError = Schema.is(RoutineError);

const describeOrchestratorError = Match.type<OrchestratorError["reason"]>().pipe(
  Match.tagsExhaustive({
    ProjectNotFound: () => "That project no longer exists.",
    DuplicateProject: () => "This project already exists.",
    BotNotFound: () => "That bot no longer exists.",
    DuplicateBot: () => "This bot already exists.",
    RoleNotFound: () => "That role no longer exists.",
    RoleInUse: () => "Some bots still have this role. Give them another one first.",
    BotBusy: () => "This bot is working. Wait for it to finish, or stop it first.",
    BotNotesChanged: () =>
      "The bot changed its notes while you were editing. Copy your text, then cancel and edit again.",
    TaskNotFound: () => "That run no longer exists.",
    WorkTaskNotFound: () => "That task no longer exists.",
    WorkTaskBusy: () => "A bot is still working on this task. Wait for it to finish.",
    ApprovalNotFound: () => "This request was already answered, or its run ended.",
    InvalidApprovalResponse: (r) => r.message,
    ChatSessionNotFound: () => "That chat no longer exists.",
    ChatSessionBusy: () => "This chat is working. Wait for it to finish, or stop it first.",
    ChatSessionArchived: () => "This chat is archived, so it can't take new messages.",
    ChatSessionNotOneOff: () => "This chat belongs to a bot. Change the bot instead.",
    ChatSessionNotForkable: (r) =>
      r.reason === "worker_session"
        ? "Delegated worker sessions cannot be forked."
        : "Send a message first to start a session before forking.",
    ForkFailed: (r) => r.message,
    AutoTurnLimitReached: (r) =>
      `This bot took ${r.limit} automatic turns in a row. Send it a message to continue.`,
  }),
);

const toClientError = (cause: unknown): ClientError => {
  if (isOrchestratorError(cause)) {
    return new ClientError({ message: describeOrchestratorError(cause.reason) });
  }
  if (isRoutineError(cause)) {
    return new ClientError({
      message:
        cause.reason._tag === "RoutineExecutionFailed" ? cause.reason.message : cause.reason._tag,
    });
  }
  return new ClientError({
    message: Predicate.isError(cause) ? cause.message : String(cause),
  });
};

/**
 * Browser-safe transport seam for UI hosts (`effect/ui/html`, `@effect/ui-opentui`, CLI, tests).
 * Swap between `OrchestratorClient.layerRpc` (any EffectRPC protocol) and
 * `OrchestratorClient.layerHttp(baseUrl)` (EffectRPC over HTTP/NDJSON) with zero UI changes.
 */
export class OrchestratorClient extends Context.Service<
  OrchestratorClient,
  {
    readonly listProjects: () => Effect.Effect<ReadonlyArray<ProjectConfig>, ClientError>;
    readonly registerProject: (config: ProjectConfig) => Effect.Effect<void, ClientError>;
    readonly listBots: () => Effect.Effect<ReadonlyArray<BotConfig>, ClientError>;
    readonly registerBot: (config: BotConfig) => Effect.Effect<void, ClientError>;
    readonly listRoles: () => Effect.Effect<ReadonlyArray<Role>, ClientError>;
    readonly createRole: (role: RoleInput) => Effect.Effect<Role, ClientError>;
    readonly updateRole: (role: Role) => Effect.Effect<void, ClientError>;
    readonly removeRole: (roleId: RoleId) => Effect.Effect<void, ClientError>;
    readonly listChatSessions: () => Effect.Effect<ReadonlyArray<ChatSession>, ClientError>;
    readonly createChatSession: (
      input: CreateChatSessionInput,
    ) => Effect.Effect<ChatSession, ClientError>;
    readonly forkChatSession: (
      input: ForkChatSessionInput,
    ) => Effect.Effect<ForkChatSessionResult, ClientError>;
    readonly sendToChatSession: (
      input: SendToChatSessionInput,
    ) => Effect.Effect<TaskId, ClientError>;
    readonly archiveChatSession: (
      chatSessionId: ChatSessionId,
    ) => Effect.Effect<ChatSession, ClientError>;
    readonly resetBotSession: (botId: BotId) => Effect.Effect<void, ClientError>;
    readonly updateBot: (input: UpdateBotInput) => Effect.Effect<BotConfig, ClientError>;
    readonly removeBot: (botId: BotId) => Effect.Effect<void, ClientError>;
    readonly updateChatSession: (
      input: UpdateChatSessionInput,
    ) => Effect.Effect<ChatSession, ClientError>;
    readonly deleteChatSession: (chatSessionId: ChatSessionId) => Effect.Effect<void, ClientError>;
    readonly listWorkTasks: () => Effect.Effect<ReadonlyArray<WorkTask>, ClientError>;
    readonly createWorkTask: (input: CreateWorkTaskInput) => Effect.Effect<WorkTask, ClientError>;
    readonly updateWorkTask: (input: UpdateWorkTaskInput) => Effect.Effect<WorkTask, ClientError>;
    readonly dispatchWorkTask: (
      input: DispatchWorkTaskInput,
    ) => Effect.Effect<{ readonly workTask: WorkTask; readonly taskId: TaskId }, ClientError>;
    readonly listTasks: () => Effect.Effect<ReadonlyArray<TaskRecord>, ClientError>;
    readonly getTaskTrace: (
      taskId: TaskId,
    ) => Effect.Effect<ReadonlyArray<ToolCallTrace>, ClientError>;
    readonly delegateTask: (input: DelegateTaskInput) => Effect.Effect<TaskId, ClientError>;
    readonly cancelTask: (taskId: TaskId) => Effect.Effect<void, ClientError>;
    readonly resolveApproval: (
      approvalId: ApprovalId,
      response: UserResponse,
    ) => Effect.Effect<void, ClientError>;
    readonly browseDirectory: (path: string | null) => Effect.Effect<DirectoryListing, ClientError>;
    readonly searchJira: (filter: JiraFilter) => Effect.Effect<JiraSearchResult, ClientError>;
    readonly jiraStatuses: (
      jiraProject: JiraProjectKey,
    ) => Effect.Effect<ReadonlyArray<JiraStatus>, ClientError>;
    readonly jiraLinks: (projectId: ProjectId) => Effect.Effect<JiraLinkOverview, ClientError>;
    readonly linkJiraProject: (
      input: JiraLinkInput,
    ) => Effect.Effect<JiraLinkOverview, ClientError>;
    readonly unlinkJiraProject: (
      input: JiraLinkInput,
    ) => Effect.Effect<JiraLinkOverview, ClientError>;
    readonly syncJira: (projectId: ProjectId) => Effect.Effect<JiraLinkOverview, ClientError>;
    /** Each finished sync of a Jira copy; reconnects like `events`. */
    readonly jiraCopyChanged: Stream.Stream<JiraCopyChanged, ClientError>;
    readonly listJiraProjects: () => Effect.Effect<JiraProjectList, ClientError>;
    readonly getJiraIssue: (key: JiraKey) => Effect.Effect<JiraIssueDetail, ClientError>;
    readonly importJiraIssues: (
      input: ImportJiraIssuesInput,
    ) => Effect.Effect<JiraImportResult, ClientError>;
    readonly listRoutines: () => Effect.Effect<RoutineListResult, ClientError>;
    readonly listRoutineRuns: (
      routineId: RoutineId,
    ) => Effect.Effect<ReadonlyArray<RoutineRun>, ClientError>;
    readonly runRoutine: (routineId: RoutineId) => Effect.Effect<RoutineRun, ClientError>;
    readonly setRoutinePaused: (
      routineId: RoutineId,
      paused: boolean,
    ) => Effect.Effect<void, ClientError>;
    readonly routinesChanged: Stream.Stream<RoutinesChangedEvent, ClientError>;
    readonly getHarnessModels: (opts?: {
      readonly refresh?: boolean;
    }) => Effect.Effect<HarnessCatalog, ClientError>;
    readonly getSlashCommands: (input: {
      readonly harness: HarnessId;
      readonly cwd: NonBlankString;
      readonly refresh?: boolean;
    }) => Effect.Effect<HarnessCommandList, ClientError>;
    readonly getHarnessUsage: (opts?: {
      readonly refresh?: boolean;
    }) => Effect.Effect<HarnessUsageSnapshot, ClientError>;
    readonly events: Stream.Stream<OrchestratorEvent, ClientError>;
  }
>()("clankerscode/ui/OrchestratorClient") {
  static readonly fromRpcClient = <E>(
    rpc: RpcClient.FromGroup<typeof OrchestratorRpcs, E>,
  ): OrchestratorClient["Service"] =>
    OrchestratorClient.of({
      listProjects: () => rpc.ListProjects().pipe(Effect.mapError(toClientError)),
      registerProject: (config) => rpc.RegisterProject(config).pipe(Effect.mapError(toClientError)),
      listBots: () => rpc.ListBots().pipe(Effect.mapError(toClientError)),
      registerBot: (config) => rpc.RegisterBot(config).pipe(Effect.mapError(toClientError)),
      listRoles: () => rpc.ListRoles().pipe(Effect.mapError(toClientError)),
      createRole: (role) => rpc.CreateRole({ role }).pipe(Effect.mapError(toClientError)),
      updateRole: (role) => rpc.UpdateRole({ role }).pipe(Effect.mapError(toClientError)),
      removeRole: (roleId) => rpc.RemoveRole({ roleId }).pipe(Effect.mapError(toClientError)),
      listChatSessions: () => rpc.ListChatSessions().pipe(Effect.mapError(toClientError)),
      createChatSession: (input) =>
        rpc.CreateChatSession(input).pipe(Effect.mapError(toClientError)),
      forkChatSession: (input) => rpc.ForkChatSession(input).pipe(Effect.mapError(toClientError)),
      sendToChatSession: (input) =>
        rpc.SendToChatSession(input).pipe(Effect.mapError(toClientError)),
      archiveChatSession: (chatSessionId) =>
        rpc.ArchiveChatSession({ chatSessionId }).pipe(Effect.mapError(toClientError)),
      resetBotSession: (botId) =>
        rpc.ResetBotSession({ botId }).pipe(Effect.mapError(toClientError)),
      updateBot: (input) => rpc.UpdateBot(input).pipe(Effect.mapError(toClientError)),
      removeBot: (botId) => rpc.RemoveBot({ botId }).pipe(Effect.mapError(toClientError)),
      updateChatSession: (input) =>
        rpc.UpdateChatSession(input).pipe(Effect.mapError(toClientError)),
      deleteChatSession: (chatSessionId) =>
        rpc.DeleteChatSession({ chatSessionId }).pipe(Effect.mapError(toClientError)),
      listWorkTasks: () => rpc.ListWorkTasks().pipe(Effect.mapError(toClientError)),
      createWorkTask: (input) => rpc.CreateWorkTask(input).pipe(Effect.mapError(toClientError)),
      updateWorkTask: (input) => rpc.UpdateWorkTask(input).pipe(Effect.mapError(toClientError)),
      dispatchWorkTask: (input) => rpc.DispatchWorkTask(input).pipe(Effect.mapError(toClientError)),
      listTasks: () => rpc.ListTasks().pipe(Effect.mapError(toClientError)),
      getTaskTrace: (taskId) => rpc.GetTaskTrace({ taskId }).pipe(Effect.mapError(toClientError)),
      delegateTask: (input) => rpc.DelegateTask(input).pipe(Effect.mapError(toClientError)),
      cancelTask: (taskId) => rpc.CancelTask({ taskId }).pipe(Effect.mapError(toClientError)),
      resolveApproval: (approvalId, response) =>
        rpc.ResolveApproval({ approvalId, response }).pipe(Effect.mapError(toClientError)),
      browseDirectory: (path) => rpc.BrowseDirectory({ path }).pipe(Effect.mapError(toClientError)),
      searchJira: (filter) => rpc.SearchJira({ filter }).pipe(Effect.mapError(toClientError)),
      jiraStatuses: (jiraProject) =>
        rpc.JiraStatuses({ jiraProject }).pipe(Effect.mapError(toClientError)),
      jiraLinks: (projectId) => rpc.JiraLinks({ projectId }).pipe(Effect.mapError(toClientError)),
      linkJiraProject: (input) => rpc.LinkJiraProject(input).pipe(Effect.mapError(toClientError)),
      unlinkJiraProject: (input) =>
        rpc.UnlinkJiraProject(input).pipe(Effect.mapError(toClientError)),
      syncJira: (projectId) => rpc.SyncJira({ projectId }).pipe(Effect.mapError(toClientError)),
      jiraCopyChanged: rpc
        .JiraCopyChanged()
        .pipe(
          Stream.mapError(toClientError),
          Stream.repeat(Schedule.spaced("2 seconds")),
          Stream.retry(Schedule.spaced("2 seconds")),
        ),
      listJiraProjects: () => rpc.ListJiraProjects().pipe(Effect.mapError(toClientError)),
      getJiraIssue: (key) => rpc.GetJiraIssue({ key }).pipe(Effect.mapError(toClientError)),
      importJiraIssues: (input) => rpc.ImportJiraIssues(input).pipe(Effect.mapError(toClientError)),
      listRoutines: () => rpc.ListRoutines().pipe(Effect.mapError(toClientError)),
      listRoutineRuns: (routineId) =>
        rpc.ListRoutineRuns({ routineId }).pipe(Effect.mapError(toClientError)),
      runRoutine: (routineId) => rpc.RunRoutine({ routineId }).pipe(Effect.mapError(toClientError)),
      setRoutinePaused: (routineId, paused) =>
        rpc.SetRoutinePaused({ routineId, paused }).pipe(Effect.mapError(toClientError)),
      routinesChanged: rpc
        .RoutinesChanged()
        .pipe(
          Stream.mapError(toClientError),
          Stream.repeat(Schedule.spaced("2 seconds")),
          Stream.retry(Schedule.spaced("2 seconds")),
        ),
      getHarnessModels: (opts) =>
        rpc
          .GetHarnessModels({ refresh: opts?.refresh ?? false })
          .pipe(Effect.mapError(toClientError)),
      getSlashCommands: (input) =>
        rpc
          .GetSlashCommands({
            harness: input.harness,
            cwd: input.cwd,
            refresh: input.refresh ?? false,
          })
          .pipe(Effect.mapError(toClientError)),
      getHarnessUsage: (opts) =>
        rpc
          .GetHarnessUsage({ refresh: opts?.refresh ?? false })
          .pipe(Effect.mapError(toClientError)),
      events: rpc
        .Events()
        .pipe(
          Stream.mapError(toClientError),
          Stream.repeat(Schedule.spaced("2 seconds")),
          Stream.retry(Schedule.spaced("2 seconds")),
        ),
    });

  static readonly layerRpc: Layer.Layer<OrchestratorClient, never, RpcClient.Protocol> =
    Layer.effect(
      OrchestratorClient,
      Effect.map(RpcClient.make(OrchestratorRpcs), OrchestratorClient.fromRpcClient),
    );

  static readonly layerTest = Layer.effect(
    OrchestratorClient,
    Effect.map(RpcTest.makeClient(OrchestratorRpcs), OrchestratorClient.fromRpcClient),
  );

  static readonly layerHttp = (
    baseUrl: string,
  ): Layer.Layer<OrchestratorClient, never, HttpClient.HttpClient> =>
    OrchestratorClient.layerRpc.pipe(
      Layer.provide(RpcClient.layerProtocolHttp({ url: `${baseUrl}/rpc` })),
      Layer.provide(RpcSerialization.layerNdjson),
    );
}
