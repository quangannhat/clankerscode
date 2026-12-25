import { Effect, Layer } from "effect";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { UserActor } from "../orchestrator/schema.ts";
import { DirectoryBrowser } from "../server/DirectoryBrowser.ts";
import { importJiraIssues } from "../server/JiraImport.ts";
import { JiraMirror } from "../server/JiraMirror.ts";
import { OrchestratorRpcs } from "./OrchestratorRpc.ts";

export const OrchestratorRpcHandlersLayer = OrchestratorRpcs.toLayer(
  Effect.gen(function* () {
    const orch = yield* Orchestrator;
    const directories = yield* DirectoryBrowser;
    const jira = yield* JiraMirror;
    // RPC callers are the human control plane; bots act through the MCP endpoint instead.
    const user = UserActor.make({});
    return OrchestratorRpcs.of({
      ListProjects: () => orch.listProjects(),
      RegisterProject: (project) => orch.registerProject(project),
      ListBots: () => orch.listBots(),
      RegisterBot: (bot) => orch.registerBot(bot),
      ListWorkTasks: () => orch.listWorkTasks(),
      CreateWorkTask: (input) => orch.createWorkTask(input, user),
      DispatchWorkTask: (input) => orch.dispatchWorkTask(input, user),
      ListTasks: () => orch.listTasks(),
      GetTask: ({ taskId }) => orch.getTask(taskId),
      DelegateTask: (input) => orch.delegateTask(input),
      CancelTask: ({ taskId }) => orch.cancelTask(taskId),
      ResolveApproval: ({ approvalId, decision }) => orch.resolveApproval(approvalId, decision),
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
      ImportJiraIssues: (input) =>
        importJiraIssues(input).pipe(
          Effect.provideService(Orchestrator, orch),
          Effect.provideService(JiraMirror, jira),
        ),
      Events: () => orch.events,
    });
  }),
).pipe(Layer.provide(DirectoryBrowser.layer));
