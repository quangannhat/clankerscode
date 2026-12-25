import { Effect } from "effect";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { UserActor } from "../orchestrator/schema.ts";
import { OrchestratorRpcs } from "./OrchestratorRpc.ts";

export const OrchestratorRpcHandlersLayer = OrchestratorRpcs.toLayer(
  Effect.gen(function* () {
    const orch = yield* Orchestrator;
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
      Events: () => orch.events,
    });
  }),
);
