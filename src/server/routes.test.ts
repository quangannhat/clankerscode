import { describe, expect, it } from "bun:test";
import { Deferred, Effect, Layer, Predicate, Schema, Stream } from "effect";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import { SessionId, SessionReady, TextDelta, TurnCompleted } from "../harness/schema.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { OrchestratorStore } from "../orchestrator/Store.ts";
import {
  BotConfig,
  BotId,
  OrchestratorEvent,
  ProjectConfig,
  ProjectId,
  TaskId,
  TaskRecord,
} from "../orchestrator/schema.ts";
import { makeWebHandler } from "./routes.ts";

const makeTestApp = (adapterImpl: HarnessAdapter["Service"]) =>
  makeWebHandler(
    Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(Layer.succeed(HarnessAdapter, adapterImpl)),
    ),
  );

const jsonReq = (path: string, body: unknown) =>
  new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const decodeJson = async <A>(
  res: Response,
  schema: Schema.ConstraintDecoder<A, never>,
): Promise<A> => Schema.decodeUnknownSync(schema)(await res.json());

const decodeSessionId = Schema.decodeUnknownSync(SessionId);
const decodeSseEvent = Schema.decodeUnknownSync(Schema.fromJsonString(OrchestratorEvent));
const TaskCreatedBody = Schema.Struct({ taskId: TaskId });

const projectPayload = {
  id: "proj-1",
  name: "clankerscode",
  cwd: "/tmp/project",
};

const botPayload = {
  id: "bot-1",
  projectId: "proj-1",
  name: "Claude Bot",
  target: { _tag: "Claude", model: "claude-sonnet-4-6" },
  mode: "default",
};

describe("Orchestrator HTTP + SSE routes", () => {
  it("serves /health and registers/lists bots with 409/400 validation", async () => {
    const { handler, dispose } = makeTestApp({ runTurn: () => Stream.empty });
    try {
      const healthRes = await handler(new Request("http://localhost/health"));
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ ok: true });

      const projRes = await handler(jsonReq("/api/projects", projectPayload));
      expect(projRes.status).toBe(201);
      expect(await projRes.json()).toEqual({ id: "proj-1" });

      const dupProjRes = await handler(jsonReq("/api/projects", projectPayload));
      expect(dupProjRes.status).toBe(409);

      const listProjRes = await handler(new Request("http://localhost/api/projects"));
      expect(listProjRes.status).toBe(200);
      const projects = await decodeJson(listProjRes, Schema.Array(ProjectConfig));
      expect(projects.map((p) => p.id)).toEqual([Schema.decodeUnknownSync(ProjectId)("proj-1")]);

      const unknownProjBotRes = await handler(
        jsonReq("/api/bots", { ...botPayload, id: "bot-orphan", projectId: "nope" }),
      );
      expect(unknownProjBotRes.status).toBe(404);

      const createRes = await handler(jsonReq("/api/bots", botPayload));
      expect(createRes.status).toBe(201);
      expect(await createRes.json()).toEqual({ id: "bot-1" });

      const dupRes = await handler(jsonReq("/api/bots", botPayload));
      expect(dupRes.status).toBe(409);

      const badRes = await handler(jsonReq("/api/bots", { id: "", name: "" }));
      expect(badRes.status).toBe(400);

      const listRes = await handler(new Request("http://localhost/api/bots"));
      expect(listRes.status).toBe(200);
      const bots = await decodeJson(listRes, Schema.Array(BotConfig));
      expect(bots.map((b) => b.id)).toEqual([Schema.decodeUnknownSync(BotId)("bot-1")]);
    } finally {
      await dispose();
    }
  });

  it("delegates tasks, returns task state, and returns 404 for unknown bot/task", async () => {
    const { handler, dispose } = makeTestApp({
      runTurn: (request) => {
        const sessionId = decodeSessionId("sess-http");
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          TextDelta.make({ text: `echo:${request.prompt}` }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
    });

    try {
      const missingBot = await handler(jsonReq("/api/tasks", { botId: "nope", prompt: "hello" }));
      expect(missingBot.status).toBe(404);

      const missingTask = await handler(new Request("http://localhost/api/tasks/nope"));
      expect(missingTask.status).toBe(404);

      await handler(jsonReq("/api/projects", projectPayload));
      await handler(jsonReq("/api/bots", botPayload));
      const delegateRes = await handler(jsonReq("/api/tasks", { botId: "bot-1", prompt: "hello" }));
      expect(delegateRes.status).toBe(201);
      const { taskId } = await decodeJson(delegateRes, TaskCreatedBody);

      await new Promise((r) => setTimeout(r, 20));
      const taskRes = await handler(new Request(`http://localhost/api/tasks/${taskId}`));
      expect(taskRes.status).toBe(200);
      const task = await decodeJson(taskRes, TaskRecord);
      expect(task.state._tag).toBe("Done");
      if (task.state._tag === "Done") {
        expect(task.state.output).toBe("echo:hello");
      }
    } finally {
      await dispose();
    }
  });

  it("streams SSE events and resolves approvals via POST /api/approvals/:id", async () => {
    const { handler, dispose } = makeTestApp({
      runTurn: (_request, onApproval) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const sessionId = decodeSessionId("sess-sse");
            const decision = onApproval
              ? yield* onApproval({ toolName: "Edit", input: { file: "a.ts" } })
              : "deny";
            return Stream.fromIterable([
              SessionReady.make({ sessionId }),
              TextDelta.make({ text: `approved:${decision}` }),
              TurnCompleted.make({ sessionId }),
            ]);
          }),
        ),
    });

    try {
      await handler(jsonReq("/api/projects", projectPayload));
      await handler(jsonReq("/api/bots", botPayload));
      const sseRes = await handler(new Request("http://localhost/api/events"));
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

      const reader = sseRes.body?.getReader();
      expect(reader).toBeDefined();
      const decoder = new TextDecoder();

      const taskRes = await handler(jsonReq("/api/tasks", { botId: "bot-1", prompt: "edit file" }));
      const { taskId } = await decodeJson(taskRes, TaskCreatedBody);

      let buffer = "";
      let approvalId: string | undefined;
      while (Predicate.isUndefined(approvalId) && reader) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (const chunk of buffer.split("\n\n")) {
          if (!chunk.startsWith("data: ")) continue;
          const evt = decodeSseEvent(chunk.slice(6));
          if (evt._tag === "ApprovalRequested") {
            approvalId = evt.approval.id;
          }
        }
      }

      expect(approvalId).toBeDefined();
      const resolveRes = await handler(
        jsonReq(`/api/approvals/${approvalId}`, { decision: "allow" }),
      );
      expect(resolveRes.status).toBe(204);

      await new Promise((r) => setTimeout(r, 20));
      const doneRes = await handler(new Request(`http://localhost/api/tasks/${taskId}`));
      const doneTask = await decodeJson(doneRes, TaskRecord);
      expect(doneTask.state._tag).toBe("Done");
      if (doneTask.state._tag === "Done") {
        expect(doneTask.state.output).toBe("approved:allow");
      }

      await reader?.cancel();
    } finally {
      await dispose();
    }
  });

  it("cancels an in-flight task via POST /api/tasks/:taskId/cancel", async () => {
    const { handler, dispose } = makeTestApp({
      runTurn: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const gate = yield* Deferred.make<void>();
            yield* Deferred.await(gate);
            return Stream.empty;
          }),
        ),
    });

    try {
      await handler(jsonReq("/api/projects", projectPayload));
      await handler(jsonReq("/api/bots", botPayload));
      const taskRes = await handler(jsonReq("/api/tasks", { botId: "bot-1", prompt: "wait" }));
      const { taskId } = await decodeJson(taskRes, TaskCreatedBody);

      const cancelRes = await handler(
        new Request(`http://localhost/api/tasks/${taskId}/cancel`, { method: "POST" }),
      );
      expect(cancelRes.status).toBe(204);

      await new Promise((r) => setTimeout(r, 20));
      const getRes = await handler(new Request(`http://localhost/api/tasks/${taskId}`));
      const task = await decodeJson(getRes, TaskRecord);
      expect(task.state._tag).toBe("Cancelled");
    } finally {
      await dispose();
    }
  });

  it("returns 409 when delegating a second concurrent task to a busy bot", async () => {
    const { handler, dispose } = makeTestApp({
      runTurn: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const gate = yield* Deferred.make<void>();
            yield* Deferred.await(gate);
            return Stream.empty;
          }),
        ),
    });

    try {
      await handler(jsonReq("/api/projects", projectPayload));
      await handler(jsonReq("/api/bots", botPayload));
      const first = await handler(jsonReq("/api/tasks", { botId: "bot-1", prompt: "first" }));
      expect(first.status).toBe(201);

      const second = await handler(jsonReq("/api/tasks", { botId: "bot-1", prompt: "second" }));
      expect(second.status).toBe(409);
    } finally {
      await dispose();
    }
  });
});
