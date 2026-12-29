import { Context, Effect, Layer } from "effect";
import { HarnessInfo } from "../harness/HarnessInfo.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { UserActor } from "../orchestrator/schema.ts";
import { Routines } from "../routines/Routines.ts";
import { DirectoryBrowser } from "../server/DirectoryBrowser.ts";
import { importJiraIssues } from "../server/JiraImport.ts";
import { JiraMirror } from "../server/JiraMirror.ts";
import { OrchestratorRpcs } from "./OrchestratorRpc.ts";

export const OrchestratorRpcHandlersLayer = OrchestratorRpcs.toLayer(
  Effect.gen(function* () {
    const orch = yield* Orchestrator;
    const harnessInfo = yield* HarnessInfo;
    const directories = yield* DirectoryBrowser;
    const jira = yield* JiraMirror;
    const routines = yield* Routines;
    const importContext = Context.make(Orchestrator, orch).pipe(Context.add(JiraMirror, jira));
    // RPC callers are the human control plane; bots act through the MCP endpoint instead.
    const user = UserActor.make({});
    return OrchestratorRpcs.of({
      ListProjects: () => orch.listProjects(),
      RegisterProject: (project) => orch.registerProject(project),
      ListBots: () => orch.listBots(),
      RegisterBot: (bot) => orch.registerBot(bot),
      ListRoles: () => orch.listRoles(),
      CreateRole: ({ role }) => orch.createRole(role),
      UpdateRole: ({ role }) => orch.updateRole(role),
      RemoveRole: ({ roleId }) => orch.removeRole(roleId),
      ListChatSessions: () => orch.listChatSessions(),
      CreateChatSession: (input) => orch.createChatSession(input),
      ForkChatSession: (input) => orch.forkChatSession(input),
      SendToChatSession: (input) => orch.sendToChatSession(input),
      ArchiveChatSession: ({ chatSessionId }) => orch.archiveChatSession(chatSessionId),
      ResetBotSession: ({ botId }) => orch.resetBotSession(botId),
      UpdateBot: (input) => orch.updateBot(input),
      RemoveBot: ({ botId }) => orch.removeBot(botId),
      UpdateChatSession: (input) => orch.updateChatSession(input),
      DeleteChatSession: ({ chatSessionId }) => orch.deleteChatSession(chatSessionId),
      ListWorkTasks: () => orch.listWorkTasks(),
      CreateWorkTask: (input) => orch.createWorkTask(input, user),
      UpdateWorkTask: (input) => orch.updateWorkTask(input, user),
      DispatchWorkTask: (input) => orch.dispatchWorkTask(input, user),
      ListTasks: () => orch.listTasks(),
      GetTask: ({ taskId }) => orch.getTask(taskId),
      GetTaskTrace: ({ taskId }) => orch.getTaskTrace(taskId),
      DelegateTask: (input) => orch.delegateTask(input),
      CancelTask: ({ taskId }) => orch.cancelTask(taskId),
      ResolveApproval: ({ approvalId, response }) => orch.resolveApproval(approvalId, response),
      BrowseDirectory: ({ path }) => directories.list(path),
      SearchJira: ({ filter }) => jira.find(filter),
      ListJiraProjects: () => jira.projects(),
      GetJiraIssue: ({ key }) => jira.get(key),
      JiraStatuses: ({ jiraProject }) => jira.statuses(jiraProject),
      JiraLinks: ({ projectId }) => jira.overview(projectId),
      LinkJiraProject: ({ projectId, jiraProject }) => jira.link(projectId, jiraProject),
      UnlinkJiraProject: ({ projectId, jiraProject }) => jira.unlink(projectId, jiraProject),
      SyncJira: ({ projectId }) => jira.sync(projectId),
      JiraCopyChanged: () => jira.copyChanged,
      ImportJiraIssues: (input) => importJiraIssues(input).pipe(Effect.provide(importContext)),
      ListRoutines: () => routines.list(),
      ListRoutineRuns: ({ routineId }) => routines.listRuns(routineId),
      RunRoutine: ({ routineId }) => routines.runNow(routineId, "manual"),
      SetRoutinePaused: ({ routineId, paused }) => routines.setPaused(routineId, paused),
      RoutinesChanged: () => routines.changes,
      GetHarnessModels: ({ refresh }) => harnessInfo.getModels({ refresh }),
      GetSlashCommands: (input) => harnessInfo.getCommands(input),
      GetHarnessUsage: ({ refresh }) => harnessInfo.getUsage({ refresh }),
      Events: () => orch.events,
    });
  }),
).pipe(Layer.provide(DirectoryBrowser.layer));
