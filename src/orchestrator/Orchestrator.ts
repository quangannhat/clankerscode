import { Context, Effect, Layer, Stream } from "effect";
import type { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import type { NonBlankString } from "../harness/schema.ts";
import type { UserResponse } from "../harness/userRequests.ts";
import { type DelegationReply, makeDelegation } from "./delegation.ts";
import { makeForking } from "./forking.ts";
import { makeRegistry } from "./registry.ts";
import type {
  ApprovalId,
  BotConfig,
  BotId,
  BotMessageDelivery,
  ChatSession,
  ChatSessionId,
  CreateChatSessionInput,
  CreateWorkTaskInput,
  DelegateTaskInput,
  DispatchWorkTaskInput,
  ForkChatSessionInput,
  ForkChatSessionResult,
  OrchestratorError,
  OrchestratorEvent,
  ProjectConfig,
  Role,
  RoleId,
  RoleInput,
  SendBotMessageInput,
  SendToChatSessionInput,
  TaskId,
  TaskRecord,
  ToolCallTrace,
  UpdateBotInput,
  UpdateChatSessionInput,
  UpdateWorkTaskInput,
  WorkTask,
  WorkTaskActor,
  WorkTaskId,
} from "./schema.ts";
import { makeSessions } from "./sessions.ts";
import { makeState } from "./state.ts";
import type { OrchestratorStore } from "./Store.ts";
import { makeTurns, type OnRunEnded } from "./turns.ts";
import { makeWorkTasks } from "./workTasks.ts";

/**
 * Base URL of the orchestrator's own MCP endpoint, attached to every run so
 * bots can report on and delegate work tasks. Unset (the default, e.g. in
 * tests) means runs get no MCP server.
 */
export const OrchestratorMcpUrl = Context.Reference<NonBlankString | undefined>(
  "clankerscode/orchestrator/OrchestratorMcpUrl",
  { defaultValue: () => undefined },
);

/**
 * Core cross-harness task & approval orchestrator backed by `OrchestratorStore`.
 */
export class Orchestrator extends Context.Service<
  Orchestrator,
  {
    readonly registerProject: (project: ProjectConfig) => Effect.Effect<void, OrchestratorError>;
    readonly listProjects: () => Effect.Effect<ReadonlyArray<ProjectConfig>>;
    readonly registerBot: (bot: BotConfig) => Effect.Effect<void, OrchestratorError>;
    readonly listBots: () => Effect.Effect<ReadonlyArray<BotConfig>>;
    readonly listRoles: () => Effect.Effect<ReadonlyArray<Role>>;
    readonly createRole: (input: RoleInput) => Effect.Effect<Role>;
    /** Every bot with the role acts on the change from its next run. */
    readonly updateRole: (role: Role) => Effect.Effect<void, OrchestratorError>;
    /** Refused while bots have the role. */
    readonly removeRole: (roleId: RoleId) => Effect.Effect<void, OrchestratorError>;
    readonly listChatSessions: () => Effect.Effect<ReadonlyArray<ChatSession>>;
    readonly getChatSession: (id: ChatSessionId) => Effect.Effect<ChatSession, OrchestratorError>;
    readonly createChatSession: (
      input: CreateChatSessionInput,
    ) => Effect.Effect<ChatSession, OrchestratorError>;
    readonly forkChatSession: (
      input: ForkChatSessionInput,
    ) => Effect.Effect<ForkChatSessionResult, OrchestratorError>;
    readonly sendToChatSession: (
      input: SendToChatSessionInput,
    ) => Effect.Effect<TaskId, OrchestratorError>;
    readonly archiveChatSession: (
      id: ChatSessionId,
    ) => Effect.Effect<ChatSession, OrchestratorError>;
    readonly resetBotSession: (botId: BotId) => Effect.Effect<void, OrchestratorError>;
    /** Its sessions take the new model from their next turn. */
    readonly updateBot: (input: UpdateBotInput) => Effect.Effect<BotConfig, OrchestratorError>;
    /**
     * Replaces the notes of the bot running `runId`. If they changed since its
     * conversation saw them, fails with the current text, which then counts as seen.
     */
    readonly updateNotes: (runId: TaskId, notes: string) => Effect.Effect<void, OrchestratorError>;
    /** Removes the bot with its sessions and runs, and unassigns its tasks. Refused mid-turn. */
    readonly removeBot: (botId: BotId) => Effect.Effect<void, OrchestratorError>;
    /** One-off chats only. */
    readonly updateChatSession: (
      input: UpdateChatSessionInput,
    ) => Effect.Effect<ChatSession, OrchestratorError>;
    /** Removes a one-off chat with its runs. Refused mid-turn. */
    readonly deleteChatSession: (id: ChatSessionId) => Effect.Effect<void, OrchestratorError>;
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
    /**
     * `dispatchWorkTask` on behalf of a bot that keeps its turn open for the
     * result. After `MaxDelegationWait`, or if the wait is interrupted, the
     * result goes to the bot's inbox instead; the run itself carries on.
     */
    readonly delegateAndWait: (
      input: DispatchWorkTaskInput,
      callerBotId: BotId,
    ) => Effect.Effect<DelegationReply, OrchestratorError>;
    readonly getBot: (botId: BotId) => Effect.Effect<BotConfig, OrchestratorError>;
    readonly delegateTask: (input: DelegateTaskInput) => Effect.Effect<TaskId, OrchestratorError>;
    readonly sendBotMessage: (
      input: SendBotMessageInput,
    ) => Effect.Effect<BotMessageDelivery, OrchestratorError>;
    readonly getTask: (taskId: TaskId) => Effect.Effect<TaskRecord, OrchestratorError>;
    readonly getTaskTrace: (
      taskId: TaskId,
    ) => Effect.Effect<ReadonlyArray<ToolCallTrace>, OrchestratorError>;
    readonly listTasks: () => Effect.Effect<ReadonlyArray<TaskRecord>>;
    readonly waitTask: (taskId: TaskId) => Effect.Effect<TaskRecord, OrchestratorError>;
    readonly cancelTask: (taskId: TaskId) => Effect.Effect<void, OrchestratorError>;
    readonly resolveApproval: (
      approvalId: ApprovalId,
      response: UserResponse,
    ) => Effect.Effect<void, OrchestratorError>;
    readonly events: Stream.Stream<OrchestratorEvent>;
  }
>()("clankerscode/orchestrator/Orchestrator") {
  static readonly layer: Layer.Layer<Orchestrator, never, HarnessAdapter | OrchestratorStore> =
    Layer.effect(
      Orchestrator,
      Effect.gen(function* () {
        const state = yield* makeState;
        const workTasks = yield* makeWorkTasks(state);
        const sessions = makeSessions(state);
        const registry = yield* makeRegistry(state, sessions, workTasks);
        const onRunEnded: OnRunEnded = (record, ended) => delegation.onRunEnded(record, ended);
        const turns = yield* makeTurns(state, workTasks, yield* OrchestratorMcpUrl, onRunEnded);
        const delegation = yield* makeDelegation(state, sessions, workTasks, turns);
        const forkChatSession = yield* makeForking(state, sessions, delegation.scheduleDrain);
        const listOf =
          <A>(records: ReadonlyMap<unknown, A>) =>
          () =>
            Effect.sync(() => Array.from(records.values()));

        return Orchestrator.of({
          registerProject: registry.registerProject,
          listProjects: listOf(state.projects),
          registerBot: registry.registerBot,
          listBots: listOf(state.bots),
          getBot: state.getBot,
          updateBot: registry.updateBot,
          updateNotes: registry.updateNotes,
          removeBot: registry.removeBot,
          listRoles: listOf(state.roles),
          createRole: registry.createRole,
          updateRole: registry.updateRole,
          removeRole: registry.removeRole,
          listChatSessions: listOf(state.chatSessions),
          getChatSession: state.getChatSession,
          createChatSession: sessions.create,
          updateChatSession: sessions.update,
          archiveChatSession: sessions.archive,
          deleteChatSession: sessions.remove,
          resetBotSession: sessions.resetBot,
          forkChatSession,
          sendToChatSession: delegation.sendToChatSession,
          listWorkTasks: listOf(state.workTasks),
          getWorkTask: state.getWorkTask,
          createWorkTask: workTasks.create,
          updateWorkTask: workTasks.update,
          dispatchWorkTask: delegation.dispatchWorkTask,
          delegateAndWait: delegation.delegateAndWait,
          delegateTask: delegation.delegateTask,
          sendBotMessage: delegation.sendBotMessage,
          listTasks: listOf(state.tasks),
          getTask: state.getTask,
          getTaskTrace: (taskId) =>
            Effect.andThen(state.getTask(taskId), state.store.loadTaskTrace(taskId)),
          waitTask: turns.wait,
          cancelTask: turns.cancel,
          resolveApproval: turns.resolveApproval,
          events: Stream.fromPubSub(state.pubsub),
        });
      }),
    );
}
