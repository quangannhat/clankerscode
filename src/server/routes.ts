import { Effect, Layer, Match, Schema, Stream } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { ApprovalDecision } from "../harness/schema.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import {
  ApprovalId,
  BotConfig,
  DelegateTaskInput,
  OrchestratorError,
  OrchestratorEvent,
  ProjectConfig,
  TaskId,
} from "../orchestrator/schema.ts";
import { OrchestratorMcpRoute } from "../mcp/OrchestratorMcp.ts";
import { OrchestratorRpcs } from "../rpc/OrchestratorRpc.ts";
import { OrchestratorRpcHandlersLayer } from "../rpc/OrchestratorRpcHandlers.ts";

const ResolveApprovalBody = Schema.Struct({
  decision: ApprovalDecision,
});

const TaskIdParams = Schema.Struct({
  taskId: TaskId,
});

const ApprovalIdParams = Schema.Struct({
  approvalId: ApprovalId,
});

const encodeEventJson = Schema.encodeUnknownEffect(Schema.fromJsonString(OrchestratorEvent));
const textEncoder = new TextEncoder();

const errorResponse = (status: number, error: string) =>
  HttpServerResponse.json({ error }, { status }).pipe(Effect.orDie);

const handleRouteError = (err: unknown): Effect.Effect<HttpServerResponse.HttpServerResponse> => {
  if (Schema.is(OrchestratorError)(err)) {
    return Match.type<OrchestratorError["reason"]>().pipe(
      Match.tagsExhaustive({
        DuplicateProject: (r) => errorResponse(409, `Project already exists: ${r.projectId}`),
        ProjectNotFound: (r) => errorResponse(404, `Project not found: ${r.projectId}`),
        DuplicateBot: (r) => errorResponse(409, `Bot already exists: ${r.botId}`),
        BotBusy: (r) => errorResponse(409, `Bot ${r.botId} is busy with task: ${r.activeTaskId}`),
        BotNotFound: (r) => errorResponse(404, `Bot not found: ${r.botId}`),
        TaskNotFound: (r) => errorResponse(404, `Task not found: ${r.taskId}`),
        WorkTaskNotFound: (r) => errorResponse(404, `Work task not found: ${r.workTaskId}`),
        WorkTaskBusy: (r) =>
          errorResponse(409, `Work task ${r.workTaskId} is busy with run: ${r.activeRunId}`),
        ApprovalNotFound: (r) => errorResponse(404, `Approval not found: ${r.approvalId}`),
      }),
    )(err.reason);
  }
  if (Schema.isSchemaError(err)) {
    return errorResponse(400, err.message);
  }
  return errorResponse(400, String(err));
};

const withErrorHandling = <R>(
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  effect.pipe(Effect.catch(handleRouteError));

export const OrchestratorRoutes = Layer.mergeAll(
  HttpRouter.add("GET", "/health", HttpServerResponse.json({ ok: true }).pipe(Effect.orDie)),
  HttpRouter.add(
    "GET",
    "/api/projects",
    withErrorHandling(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        const projects = yield* orch.listProjects();
        return yield* HttpServerResponse.json(projects);
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/projects",
    withErrorHandling(
      Effect.gen(function* () {
        const body = yield* HttpServerRequest.schemaBodyJson(ProjectConfig);
        const orch = yield* Orchestrator;
        yield* orch.registerProject(body);
        return yield* HttpServerResponse.json({ id: body.id }, { status: 201 });
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/api/bots",
    withErrorHandling(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        const bots = yield* orch.listBots();
        return yield* HttpServerResponse.json(bots);
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/bots",
    withErrorHandling(
      Effect.gen(function* () {
        const body = yield* HttpServerRequest.schemaBodyJson(BotConfig);
        const orch = yield* Orchestrator;
        yield* orch.registerBot(body);
        return yield* HttpServerResponse.json({ id: body.id }, { status: 201 });
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/api/tasks",
    withErrorHandling(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        const tasks = yield* orch.listTasks();
        return yield* HttpServerResponse.json(tasks);
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/tasks",
    withErrorHandling(
      Effect.gen(function* () {
        const body = yield* HttpServerRequest.schemaBodyJson(DelegateTaskInput);
        const orch = yield* Orchestrator;
        const taskId = yield* orch.delegateTask(body);
        return yield* HttpServerResponse.json({ taskId }, { status: 201 });
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/api/tasks/:taskId",
    withErrorHandling(
      Effect.gen(function* () {
        const { taskId } = yield* HttpRouter.schemaParams(TaskIdParams);
        const orch = yield* Orchestrator;
        const task = yield* orch.getTask(taskId);
        return yield* HttpServerResponse.json(task);
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/tasks/:taskId/cancel",
    withErrorHandling(
      Effect.gen(function* () {
        const { taskId } = yield* HttpRouter.schemaParams(TaskIdParams);
        const orch = yield* Orchestrator;
        yield* orch.cancelTask(taskId);
        return HttpServerResponse.empty({ status: 204 });
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/approvals/:approvalId",
    withErrorHandling(
      Effect.gen(function* () {
        const { approvalId } = yield* HttpRouter.schemaParams(ApprovalIdParams);
        const { decision } = yield* HttpServerRequest.schemaBodyJson(ResolveApprovalBody);
        const orch = yield* Orchestrator;
        yield* orch.resolveApproval(approvalId, decision);
        return HttpServerResponse.empty({ status: 204 });
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/api/events",
    Effect.gen(function* () {
      const orch = yield* Orchestrator;
      const sseBytes = orch.events.pipe(
        Stream.mapEffect((event) => encodeEventJson(event)),
        Stream.map((json) => textEncoder.encode(`data: ${json}\n\n`)),
      );
      return HttpServerResponse.stream(sseBytes, {
        contentType: "text/event-stream",
        headers: { "cache-control": "no-cache" },
      });
    }),
  ),
);

export const OrchestratorRpcRoute = RpcServer.layer(OrchestratorRpcs).pipe(
  Layer.provide(RpcServer.layerProtocolHttp({ path: "/rpc" })),
  Layer.provide(OrchestratorRpcHandlersLayer),
  Layer.provide(RpcSerialization.layerNdjson),
);

/** Every API surface: REST + SSE (`/api`), EffectRPC (`/rpc`) and the bots' MCP endpoint (`/mcp`). */
export const ApiRoutes = Layer.mergeAll(
  OrchestratorRoutes,
  OrchestratorRpcRoute,
  OrchestratorMcpRoute,
);

/** Fetch-style handler over {@link ApiRoutes}, for in-process tests without a listening server. */
export const makeWebHandler = (orchestratorLayer: Layer.Layer<Orchestrator>) =>
  HttpRouter.toWebHandler(
    ApiRoutes.pipe(Layer.provideMerge(orchestratorLayer), Layer.provide(HttpServer.layerServices)),
  );
