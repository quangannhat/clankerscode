import { Context, Effect, Layer, Predicate, Schema, Stream } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type { ApprovalDecision } from "../harness/schema.ts";
import { Orchestrator, type DelegateTaskInput } from "../orchestrator/Orchestrator.ts";
import {
  ApprovalId,
  BotConfig,
  OrchestratorEvent,
  TaskId,
  TaskRecord,
} from "../orchestrator/schema.ts";

export class ClientError extends Schema.TaggedError<ClientError>()("ClientError", {
  message: Schema.String,
}) {}

const toClientError = (cause: unknown): ClientError =>
  new ClientError({
    message: Predicate.isError(cause) ? cause.message : String(cause),
  });

const TaskCreatedSchema = Schema.Struct({ taskId: TaskId });
const decodeBots = HttpClientResponse.schemaBodyJson(Schema.Array(BotConfig));
const decodeTasks = HttpClientResponse.schemaBodyJson(Schema.Array(TaskRecord));
const decodeTaskCreated = HttpClientResponse.schemaBodyJson(TaskCreatedSchema);
const decodeSseEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestratorEvent));

/**
 * Transport seam for UI hosts (`effect/ui/html`, `@effect/ui-opentui`, tests).
 * Swap between `OrchestratorClient.layerDirect` (in-process) and
 * `OrchestratorClient.layerHttp(baseUrl)` (HTTP+SSE) with zero UI changes.
 */
export class OrchestratorClient extends Context.Service<
  OrchestratorClient,
  {
    readonly listBots: () => Effect.Effect<ReadonlyArray<BotConfig>, ClientError>;
    readonly listTasks: () => Effect.Effect<ReadonlyArray<TaskRecord>, ClientError>;
    readonly delegateTask: (input: DelegateTaskInput) => Effect.Effect<TaskId, ClientError>;
    readonly cancelTask: (taskId: TaskId) => Effect.Effect<void, ClientError>;
    readonly resolveApproval: (
      approvalId: ApprovalId,
      decision: ApprovalDecision,
    ) => Effect.Effect<void, ClientError>;
    readonly events: Stream.Stream<OrchestratorEvent, ClientError>;
  }
>()("clankerscode/ui/OrchestratorClient") {
  static readonly layerDirect: Layer.Layer<OrchestratorClient, never, Orchestrator> = Layer.effect(
    OrchestratorClient,
    Effect.gen(function* () {
      const orch = yield* Orchestrator;
      return OrchestratorClient.of({
        listBots: orch.listBots,
        listTasks: orch.listTasks,
        delegateTask: (input) =>
          orch
            .delegateTask(input)
            .pipe(Effect.mapError((e) => new ClientError({ message: e.reason._tag }))),
        cancelTask: (taskId) =>
          orch
            .cancelTask(taskId)
            .pipe(Effect.mapError((e) => new ClientError({ message: e.reason._tag }))),
        resolveApproval: (approvalId, decision) =>
          orch
            .resolveApproval(approvalId, decision)
            .pipe(Effect.mapError((e) => new ClientError({ message: e.reason._tag }))),
        events: orch.events,
      });
    }),
  );

  static readonly layerHttp = (
    baseUrl: string,
  ): Layer.Layer<OrchestratorClient, never, HttpClient.HttpClient> =>
    Layer.effect(
      OrchestratorClient,
      Effect.gen(function* () {
        const http = (yield* HttpClient.HttpClient).pipe(
          HttpClient.mapRequest(HttpClientRequest.prependUrl(baseUrl)),
          HttpClient.filterStatusOk,
        );

        const listBots = Effect.fn("OrchestratorClient.http.listBots")(function* () {
          const res = yield* http.get("/api/bots");
          return yield* decodeBots(res);
        }, Effect.mapError(toClientError));

        const listTasks = Effect.fn("OrchestratorClient.http.listTasks")(function* () {
          const res = yield* http.get("/api/tasks");
          return yield* decodeTasks(res);
        }, Effect.mapError(toClientError));

        const delegateTask = Effect.fn("OrchestratorClient.http.delegateTask")(function* (
          input: DelegateTaskInput,
        ) {
          const req = yield* HttpClientRequest.bodyJson(
            HttpClientRequest.post("/api/tasks"),
            input,
          );
          const res = yield* http.execute(req);
          const { taskId } = yield* decodeTaskCreated(res);
          return taskId;
        }, Effect.mapError(toClientError));

        const cancelTask = Effect.fn("OrchestratorClient.http.cancelTask")(function* (
          taskId: TaskId,
        ) {
          yield* http.post(`/api/tasks/${encodeURIComponent(taskId)}/cancel`);
        }, Effect.mapError(toClientError));

        const resolveApproval = Effect.fn("OrchestratorClient.http.resolveApproval")(function* (
          approvalId: ApprovalId,
          decision: ApprovalDecision,
        ) {
          const req = yield* HttpClientRequest.bodyJson(
            HttpClientRequest.post(`/api/approvals/${encodeURIComponent(approvalId)}`),
            { decision },
          );
          yield* http.execute(req);
        }, Effect.mapError(toClientError));

        const events: Stream.Stream<OrchestratorEvent, ClientError> = Stream.unwrap(
          http.get("/api/events").pipe(
            Effect.map((res) =>
              res.stream.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.filter((line) => line.startsWith("data: ")),
                Stream.mapEffect((line) => decodeSseEvent(line.slice(6))),
                Stream.mapError(toClientError),
              ),
            ),
            Effect.mapError(toClientError),
          ),
        );

        return OrchestratorClient.of({
          listBots,
          listTasks,
          delegateTask,
          cancelTask,
          resolveApproval,
          events,
        });
      }),
    );
}
