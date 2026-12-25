import { Effect } from "effect";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { OrchestratorRpcs } from "./OrchestratorRpc.ts";

export const OrchestratorRpcHandlersLayer = OrchestratorRpcs.toLayer(
  Effect.gen(function* () {
    const orch = yield* Orchestrator;
    return OrchestratorRpcs.of({
      ListProjects: () => orch.listProjects(),
      RegisterProject: (project) => orch.registerProject(project),
      ListBots: () => orch.listBots(),
      RegisterBot: (bot) => orch.registerBot(bot),
      ListTasks: () => orch.listTasks(),
      GetTask: ({ taskId }) => orch.getTask(taskId),
      DelegateTask: (input) => orch.delegateTask(input),
      CancelTask: ({ taskId }) => orch.cancelTask(taskId),
      ResolveApproval: ({ approvalId, decision }) => orch.resolveApproval(approvalId, decision),
      Events: () => orch.events,
    });
  }),
);
