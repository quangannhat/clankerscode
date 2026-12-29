import { describe, expect, it } from "vitest";
import { Context, Deferred, Effect, Layer, Predicate, Schema, Stream } from "effect";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import {
  NonBlankString,
  SessionId,
  SessionReady,
  TextDelta,
  TurnCompleted,
  type TurnRequest,
} from "../harness/schema.ts";
import { Orchestrator, OrchestratorMcpUrl } from "../orchestrator/Orchestrator.ts";
import { OrchestratorStore } from "../orchestrator/Store.ts";
import { BotConfig, ProjectConfig, UserActor } from "../orchestrator/schema.ts";
import { makeWebHandler } from "../testing/webHandler.ts";
import { ORCHESTRATOR_MCP_TOOLS, RUN_ID_HEADER } from "./names.ts";

const project = Schema.decodeUnknownSync(ProjectConfig)({
  id: "proj",
  name: "proj",
  cwd: "/tmp/proj",
});
const otherProject = Schema.decodeUnknownSync(ProjectConfig)({
  id: "other",
  name: "other",
  cwd: "/tmp/other",
});
const lead = Schema.decodeUnknownSync(BotConfig)({
  id: "lead",
  projectId: "proj",
  name: "@lead",
  target: { _tag: "Claude", model: "claude-opus-5-6" },
  role: { _tag: "Own", mode: "default", workerSetup: "slim" },
});
const reviewer = Schema.decodeUnknownSync(BotConfig)({
  id: "reviewer",
  projectId: "proj",
  name: "@reviewer",
  target: { _tag: "Gemini", model: "gemini-4-neon" },
  role: { _tag: "Own", mode: "plan", workerSetup: "slim" },
});
const mcpUrl = Schema.decodeUnknownSync(NonBlankString)("http://localhost/mcp");

const JsonRpcResponse = Schema.Struct({
  id: Schema.optionalKey(Schema.Unknown),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Number, message: Schema.String })),
});
const ToolCallResult = Schema.Struct({
  isError: Schema.optionalKey(Schema.Boolean),
  content: Schema.Array(
    Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
  ),
});
const ToolList = Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) });

/** Streamable HTTP answers either with JSON or with one SSE `data:` event. */
const readJsonRpc = async (res: Response) => {
  const text = await res.text();
  const payload = (res.headers.get("content-type") ?? "").includes("text/event-stream")
    ? (text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .at(-1) ?? "")
    : text;
  return Schema.decodeUnknownSync(Schema.fromJsonString(JsonRpcResponse))(payload);
};

const toolText = (result: unknown) => {
  const decoded = Schema.decodeUnknownSync(ToolCallResult)(result);
  return {
    isError: decoded.isError === true,
    text: decoded.content.map((c) => c.text ?? "").join("\n"),
  };
};

/** Minimal Streamable-HTTP MCP client, as a harness would speak it, identifying as `runId`. */
const connect = async (handler: (req: Request) => Promise<Response>, runId: string | undefined) => {
  const protocolVersion = "2025-06-18";
  let nextId = 1;
  let sessionId: string | null = null;
  const post = (body: unknown) => {
    const headers = new Headers({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    });
    if (Predicate.isNotUndefined(runId)) headers.set(RUN_ID_HEADER, runId);
    if (Predicate.isNotNull(sessionId)) {
      headers.set("mcp-session-id", sessionId);
      headers.set("mcp-protocol-version", protocolVersion);
    }
    return handler(
      new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify(body) }),
    );
  };
  const init = await post({
    jsonrpc: "2.0",
    id: nextId++,
    method: "initialize",
    params: { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "0" } },
  });
  expect(init.status).toBe(200);
  sessionId = init.headers.get("mcp-session-id");
  await readJsonRpc(init);
  const initialized = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  expect(initialized.status).toBe(202);
  return {
    request: async (method: string, params: unknown) =>
      readJsonRpc(await post({ jsonrpc: "2.0", id: nextId++, method, params })),
    callTool: async (name: string, args: Record<string, unknown>) => {
      const res = await readJsonRpc(
        await post({
          jsonrpc: "2.0",
          id: nextId++,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      );
      return res;
    },
  };
};

const decodeSessionId = Schema.decodeUnknownSync(SessionId);

describe("Orchestrator MCP endpoint", () => {
  it("lets a running bot report on and delegate work tasks over Streamable HTTP", async () => {
    const turnRequests: Array<TurnRequest> = [];

    const program = Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const adapter = HarnessAdapter.of({
        runTurn: (request) => {
          turnRequests.push(request);
          return Stream.make(SessionReady.make({ sessionId: decodeSessionId("s") })).pipe(
            Stream.concat(Stream.fromEffectDrain(Deferred.await(gate))),
            Stream.concat(Stream.make(TurnCompleted.make({ sessionId: decodeSessionId("s") }))),
          );
        },
      });
      const ctx = yield* Layer.build(
        Orchestrator.layer.pipe(
          Layer.provide(OrchestratorStore.layerMemory),
          Layer.provide(Layer.succeed(HarnessAdapter, adapter)),
          Layer.provide(Layer.succeed(OrchestratorMcpUrl, mcpUrl)),
        ),
      );
      const orch = Context.get(ctx, Orchestrator);
      const user = UserActor.make({});
      yield* orch.registerProject(project);
      yield* orch.registerProject(otherProject);
      yield* orch.registerBot(lead);
      yield* orch.registerBot(reviewer);

      const task = yield* orch.createWorkTask(
        { projectId: project.id, title: "Add MCP endpoint", description: "Expose tools" },
        user,
      );
      const foreign = yield* orch.createWorkTask(
        { projectId: otherProject.id, title: "Not yours" },
        user,
      );
      const { taskId: leadRun } = yield* orch.dispatchWorkTask(
        { workTaskId: task.id, botId: lead.id },
        user,
      );

      // Re-dispatching a task whose run is still going is refused, task untouched
      const before = yield* orch.getWorkTask(task.id);
      const taskBusy = yield* orch
        .dispatchWorkTask({ workTaskId: task.id, botId: lead.id }, user)
        .pipe(Effect.flip);
      expect(taskBusy.reason._tag).toBe("WorkTaskBusy");
      expect(yield* orch.getWorkTask(task.id)).toEqual(before);

      // Another task cannot start on a busy bot either, and stays untouched
      const other = yield* orch.createWorkTask({ projectId: project.id, title: "Later" }, user);
      const botBusy = yield* orch
        .dispatchWorkTask({ workTaskId: other.id, botId: lead.id }, user)
        .pipe(Effect.flip);
      expect(botBusy.reason._tag).toBe("BotBusy");
      expect(yield* orch.getWorkTask(other.id)).toEqual(other);

      // The harness got the MCP server, identifying this run
      const leadRequest = turnRequests[0];
      expect(leadRequest?.mcpServers?.[0]?.url).toBe(mcpUrl);
      expect(leadRequest?.mcpServers?.[0]?.headers).toEqual({ [RUN_ID_HEADER]: leadRun });
      expect(leadRequest?.mcpServers?.[0]?.trustedTools).toEqual([...ORCHESTRATOR_MCP_TOOLS]);
      expect(leadRequest?.prompt).toContain(task.id);

      const { handler, dispose } = makeWebHandler(Layer.succeedContext(ctx));
      try {
        const client = yield* Effect.promise(() => connect(handler, leadRun));

        const listed = yield* Effect.promise(() => client.request("tools/list", {}));
        const names = Schema.decodeUnknownSync(ToolList)(listed.result).tools.map((t) => t.name);
        expect([...names].sort()).toEqual([...ORCHESTRATOR_MCP_TOOLS].sort());

        const bots = toolText(
          (yield* Effect.promise(() => client.callTool("list_bots", {}))).result,
        );
        expect(bots.text).toContain("lead");
        expect(bots.text).toContain("you, busy");
        expect(bots.text).toContain("reviewer");

        const updated = toolText(
          (yield* Effect.promise(() =>
            client.callTool("update_work_task", {
              id: task.id,
              status: "in_review",
              note: "Endpoint wired",
              details: "## Report\nAll green",
            }),
          )).result,
        );
        expect(updated.isError).toBe(false);
        const afterUpdate = yield* orch.getWorkTask(task.id);
        expect(afterUpdate.status).toBe("in_review");
        expect(afterUpdate.details).toBe("## Report\nAll green");
        expect(afterUpdate.activity.slice(-2)).toEqual([
          expect.objectContaining({
            _tag: "StatusChanged",
            from: "in_progress",
            to: "in_review",
            actor: { _tag: "Bot", botId: lead.id },
          }),
          expect.objectContaining({
            _tag: "Note",
            text: "Endpoint wired",
            actor: { _tag: "Bot", botId: lead.id },
          }),
        ]);

        // Its notes came with the first message, and it can replace them
        expect(leadRequest?.prompt).toContain("[Your Notes]");
        yield* Effect.promise(() => client.callTool("update_notes", { notes: "Tabs, not spaces" }));
        expect((yield* orch.getBot(lead.id)).notes).toBe("Tabs, not spaces");

        const foreignRead = toolText(
          (yield* Effect.promise(() => client.callTool("get_work_task", { id: foreign.id })))
            .result,
        );
        expect(foreignRead.isError).toBe(true);

        const self = toolText(
          (yield* Effect.promise(() =>
            client.callTool("delegate_work_task", { workTaskId: task.id, botId: lead.id }),
          )).result,
        );
        expect(self.isError).toBe(true);

        const delegated = toolText(
          (yield* Effect.promise(() =>
            client.callTool("delegate_work_task", {
              workTaskId: task.id,
              botId: reviewer.id,
              note: "Review the endpoint",
              session: "new",
              wait: false,
            }),
          )).result,
        );
        expect(delegated.isError).toBe(false);
        const afterDelegate = yield* orch.getWorkTask(task.id);
        expect(afterDelegate.assignedBotId).toBe(reviewer.id);
        expect(afterDelegate.status).toBe("in_progress");
        const dispatched = afterDelegate.activity.at(-1);
        expect(dispatched?._tag).toBe("Dispatched");
        expect(dispatched?.actor).toEqual({ _tag: "Bot", botId: lead.id });
        const reviewerRequest = turnRequests[1];
        expect(reviewerRequest?.target._tag).toBe("Gemini");
        expect(reviewerRequest?.prompt).toContain("Review the endpoint");
        const reviewerRun = dispatched?._tag === "Dispatched" ? dispatched.runId : undefined;
        expect(reviewerRun).toBeDefined();
        // `session: "new"` reached the orchestrator: a worker, not the bot's own conversation
        const reviewerSessions = (yield* orch.listChatSessions()).filter(
          (cs) => cs.owner._tag !== "OneOff" && cs.owner.botId === reviewer.id,
        );
        expect(reviewerSessions.map((cs) => cs.owner._tag)).toEqual(["WorkTask"]);

        // While @reviewer works on it, the user cannot pile another bot onto the task
        const userRedispatch = yield* orch
          .dispatchWorkTask({ workTaskId: task.id, botId: lead.id }, user)
          .pipe(Effect.flip);
        expect(userRedispatch.reason._tag).toBe("WorkTaskBusy");
        expect((yield* orch.getWorkTask(task.id)).assignedBotId).toBe(reviewer.id);

        // message_bot rejects self-messages and queues messages for busy peers
        const selfMsg = toolText(
          (yield* Effect.promise(() =>
            client.callTool("message_bot", { botId: lead.id, message: "talk to self" }),
          )).result,
        );
        expect(selfMsg.isError).toBe(true);

        const peerMsg = toolText(
          (yield* Effect.promise(() =>
            client.callTool("message_bot", {
              botId: reviewer.id,
              message: "Please check error handling too",
              workTaskId: task.id,
            }),
          )).result,
        );
        expect(peerMsg.isError).toBe(false);
        expect(peerMsg.text).toContain("Queued for reviewer");

        // Without the run header, the caller is unknown
        const anonymous = yield* Effect.promise(() => connect(handler, undefined));
        const rejected = yield* Effect.promise(() => anonymous.callTool("list_bots", {}));
        expect(rejected.error?.code).toBe(-32001);

        // Once the run ends, its id no longer authorizes calls
        yield* Deferred.succeed(gate, undefined);
        yield* orch.waitTask(leadRun);
        const stale = yield* Effect.promise(() => client.callTool("list_bots", {}));
        expect(stale.error?.message).toContain("no longer active");

        // @reviewer's run ended without saying anything, so the task asks for a human look
        if (Predicate.isNotUndefined(reviewerRun)) yield* orch.waitTask(reviewerRun);
        const settled = yield* orch.getWorkTask(task.id);
        expect(settled.status).toBe("in_review");
        expect(settled.activity.at(-1)).toMatchObject({
          _tag: "Note",
          actor: { _tag: "System" },
          text: `Run ${reviewerRun} finished without an answer.`,
        });
      } finally {
        yield* Effect.promise(() => dispose());
      }
    });

    await Effect.runPromise(Effect.scoped(program));
  });

  it("returns the other bot's answer from delegate_work_task by default", async () => {
    const adapter = HarnessAdapter.of({
      runTurn: (request) =>
        request.target._tag === "Claude"
          ? Stream.never
          : Stream.make(
              TextDelta.make({ text: "Looks good, ship it." }),
              TurnCompleted.make({ sessionId: decodeSessionId("s") }),
            ).pipe(Stream.onStart(Effect.sleep("20 millis"))),
    });
    const program = Effect.gen(function* () {
      const ctx = yield* Layer.build(
        Orchestrator.layer.pipe(
          Layer.provide(OrchestratorStore.layerMemory),
          Layer.provide(Layer.succeed(HarnessAdapter, adapter)),
          Layer.provide(Layer.succeed(OrchestratorMcpUrl, mcpUrl)),
        ),
      );
      const orch = Context.get(ctx, Orchestrator);
      yield* orch.registerProject(project);
      yield* orch.registerBot(lead);
      yield* orch.registerBot(reviewer);
      const task = yield* orch.createWorkTask(
        { projectId: project.id, title: "Review it" },
        UserActor.make({}),
      );
      const leadRun = yield* orch.delegateTask({
        botId: lead.id,
        prompt: Schema.decodeUnknownSync(NonBlankString)("Go"),
      });
      const { handler, dispose } = makeWebHandler(Layer.succeedContext(ctx));
      yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));
      const client = yield* Effect.promise(() => connect(handler, leadRun));
      const answer = yield* Effect.promise(() =>
        client.callTool("delegate_work_task", { workTaskId: task.id, botId: reviewer.id }),
      );
      expect(toolText(answer.result)).toEqual({
        isError: false,
        text: `reviewer on ${task.id}: Done\n[in_review] Looks good, ship it.`,
      });
    });
    await Effect.runPromise(Effect.scoped(program));
  });
});
