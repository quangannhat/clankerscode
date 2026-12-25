import { Effect, Layer } from "effect";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { UserActor } from "../orchestrator/schema.ts";
import { DirectoryBrowser } from "../server/DirectoryBrowser.ts";
import { JiraCli } from "../server/JiraCli.ts";
import { importJiraIssues } from "../server/JiraImport.ts";
import { OrchestratorRpcs } from "./OrchestratorRpc.ts";

export const OrchestratorRpcHandlersLayer = OrchestratorRpcs.toLayer(
  Effect.gen(function* () {
    const orch = yield* Orchestrator;
    const directories = yield* DirectoryBrowser;
    const jira = yield* JiraCli;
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
      SearchJira: ({ jql }) => jira.search(jql),
      ListJiraProjects: () => jira.projects(),
      GetJiraIssue: ({ key }) => jira.view(key),
      ImportJiraIssues: (input) =>
        importJiraIssues(input).pipe(
          Effect.provideService(Orchestrator, orch),
          Effect.provideService(JiraCli, jira),
        ),
      Events: () => orch.events,
    });
  }),
).pipe(Layer.provide(Layer.mergeAll(DirectoryBrowser.layer, JiraCli.layer)));
