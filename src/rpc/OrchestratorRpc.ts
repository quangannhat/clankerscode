import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { ApprovalDecision } from "../harness/schema.ts";
import {
  ApprovalId,
  BotConfig,
  CreateWorkTaskInput,
  DelegateTaskInput,
  DispatchWorkTaskInput,
  OrchestratorError,
  OrchestratorEvent,
  ProjectConfig,
  TaskId,
  TaskRecord,
  WorkTask,
} from "../orchestrator/schema.ts";

/**
 * Browser-safe shared EffectRPC contract spanning all control-plane transports
 * (HTTP/NDJSON for web, Socket/Stdio for CLI/MCP, in-process for tests).
 */
export class OrchestratorRpcs extends RpcGroup.make(
  Rpc.make("ListProjects", {
    success: Schema.Array(ProjectConfig),
  }),
  Rpc.make("RegisterProject", {
    payload: ProjectConfig,
    error: OrchestratorError,
  }),
  Rpc.make("ListBots", {
    success: Schema.Array(BotConfig),
  }),
  Rpc.make("RegisterBot", {
    payload: BotConfig,
    error: OrchestratorError,
  }),
  Rpc.make("ListWorkTasks", {
    success: Schema.Array(WorkTask),
  }),
  Rpc.make("CreateWorkTask", {
    payload: CreateWorkTaskInput,
    success: WorkTask,
    error: OrchestratorError,
  }),
  Rpc.make("DispatchWorkTask", {
    payload: DispatchWorkTaskInput,
    success: Schema.Struct({ workTask: WorkTask, taskId: TaskId }),
    error: OrchestratorError,
  }),
  Rpc.make("ListTasks", {
    success: Schema.Array(TaskRecord),
  }),
  Rpc.make("GetTask", {
    payload: { taskId: TaskId },
    success: TaskRecord,
    error: OrchestratorError,
  }),
  Rpc.make("DelegateTask", {
    payload: DelegateTaskInput,
    success: TaskId,
    error: OrchestratorError,
  }),
  Rpc.make("CancelTask", {
    payload: { taskId: TaskId },
    error: OrchestratorError,
  }),
  Rpc.make("ResolveApproval", {
    payload: { approvalId: ApprovalId, decision: ApprovalDecision },
    error: OrchestratorError,
  }),
  Rpc.make("Events", {
    success: OrchestratorEvent,
    stream: true,
  }),
) {}
