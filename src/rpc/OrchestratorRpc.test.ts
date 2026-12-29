import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "vitest";
import { Effect, Fiber, Layer, Schema, Stream } from "effect";
import { RpcTest } from "effect/rpc";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import { HarnessInfo } from "../harness/HarnessInfo.ts";
import {
  ClaudeModel,
  NonBlankString,
  SessionId,
  SessionReady,
  TextDelta,
  ToolCallId,
  ToolStarted,
  ToolSucceeded,
  TurnCompleted,
} from "../harness/schema.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { BotConfig, ProjectConfig, TaskId } from "../orchestrator/schema.ts";
import { OrchestratorStore } from "../orchestrator/Store.ts";
import { OrchestratorRpcs } from "./OrchestratorRpc.ts";
import { fakeJiraMirror, makeFakeJiraState } from "../testing/fakeJira.ts";
import { fakeRoutines } from "../testing/fakeRoutines.ts";
import { OrchestratorRpcHandlersLayer } from "./OrchestratorRpcHandlers.ts";

const decodeProject = Schema.decodeUnknownSync(ProjectConfig);
const decodeBot = Schema.decodeUnknownSync(BotConfig);
const decodeSessionId = Schema.decodeUnknownSync(SessionId);
const decodeToolCallId = Schema.decodeUnknownSync(ToolCallId);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeNonBlank = Schema.decodeUnknownSync(NonBlankString);

const project = decodeProject({
  id: "proj-rpc",
  name: "clankerscode",
  cwd: "/tmp/rpc",
});

const bot = decodeBot({
  id: "bot-rpc",
  projectId: project.id,
  name: "@lead",
  target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
  role: { _tag: "Own", mode: "default", workerSetup: "slim" },
});

describe("OrchestratorRpcs", () => {
  it("serves projects, bots, tasks, and streaming events over EffectRPC", async () => {
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (req) => {
        const sessionId = decodeSessionId("rpc-sess-1");
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          TextDelta.make({ text: `rpc:${req.prompt}` }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
    });

    const serverLayer = OrchestratorRpcHandlersLayer.pipe(
      Layer.provide(fakeRoutines()),
      Layer.provide(fakeJiraMirror(makeFakeJiraState())),
      Layer.provide(HarnessInfo.layerTest()),
      Layer.provideMerge(Orchestrator.layer),
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
      Layer.provide(NodeServices.layer),
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(OrchestratorRpcs);
        const orch = yield* Orchestrator;

        yield* client.RegisterProject(project);
        yield* client.RegisterBot(bot);

        const eventsFiber = yield* client.Events().pipe(
          Stream.takeUntil((e) => e._tag === "TaskUpdated" && e.task.state._tag === "Done"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        const projects = yield* client.ListProjects();
        const bots = yield* client.ListBots();
        const taskId = yield* client.DelegateTask({ botId: bot.id, prompt: "hello rpc" });
        yield* orch.waitTask(taskId);
        const task = yield* client.GetTask({ taskId });
        const tasks = yield* client.ListTasks();
        const events = yield* Fiber.join(eventsFiber);

        return { projects, bots, task, tasks, events };
      }).pipe(Effect.scoped, Effect.provide(serverLayer)),
    );

    expect(result.projects.map((p) => p.id)).toEqual([project.id]);
    expect(result.bots.map((b) => b.id)).toEqual([bot.id]);
    expect(result.tasks.map((t) => t.id)).toEqual([result.task.id]);
    expect(result.task.state._tag).toBe("Done");
    if (result.task.state._tag === "Done") {
      expect(result.task.state.output).toBe("rpc:hello rpc");
    }
    expect(result.events.some((e) => e._tag === "TaskTextDelta")).toBe(true);
    expect(
      result.events.some((e) => e._tag === "TaskUpdated" && e.task.state._tag === "Done"),
    ).toBe(true);
  });

  it("updates work tasks as UserActor via UpdateWorkTask and serves per-run traces via GetTaskTrace", async () => {
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: () => {
        const sessionId = decodeSessionId("rpc-sess-2");
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          ToolStarted.make({
            toolCallId: decodeToolCallId("tc-rpc-1"),
            name: "Read",
            input: { file: "README.md" },
          }),
          ToolSucceeded.make({
            toolCallId: decodeToolCallId("tc-rpc-1"),
            detail: "# clankerscode",
          }),
          TextDelta.make({ text: "Read it." }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
    });

    const serverLayer = OrchestratorRpcHandlersLayer.pipe(
      Layer.provide(fakeRoutines()),
      Layer.provide(fakeJiraMirror(makeFakeJiraState())),
      Layer.provide(HarnessInfo.layerTest()),
      Layer.provideMerge(Orchestrator.layer),
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
      Layer.provide(NodeServices.layer),
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(OrchestratorRpcs);
        const orch = yield* Orchestrator;

        yield* client.RegisterProject(project);
        yield* client.RegisterBot(bot);

        const created = yield* client.CreateWorkTask({
          projectId: project.id,
          title: decodeNonBlank("Settle via RPC"),
        });
        const { taskId } = yield* client.DispatchWorkTask({
          workTaskId: created.id,
          botId: bot.id,
          note: decodeNonBlank("Start here"),
        });
        yield* orch.waitTask(taskId);

        const accepted = yield* client.UpdateWorkTask({
          id: created.id,
          status: "done",
          note: decodeNonBlank("Looks good"),
        });
        const trace = yield* client.GetTaskTrace({ taskId });
        const missingTrace = yield* Effect.flip(
          client.GetTaskTrace({ taskId: decodeTaskId("task-missing") }),
        );

        return { accepted, trace, missingTrace };
      }).pipe(Effect.scoped, Effect.provide(serverLayer)),
    );

    expect(outcome.accepted.status).toBe("done");
    expect(outcome.accepted.activity.slice(-2)).toEqual([
      expect.objectContaining({
        _tag: "StatusChanged",
        actor: { _tag: "User" },
        from: "in_review",
        to: "done",
      }),
      expect.objectContaining({
        _tag: "Note",
        actor: { _tag: "User" },
        text: "Looks good",
      }),
    ]);
    expect(outcome.trace).toEqual([
      {
        toolCallId: "tc-rpc-1",
        name: "Read",
        input: { text: JSON.stringify({ file: "README.md" }, null, 2), clipped: false },
        outcome: {
          _tag: "Succeeded",
          detail: { text: "# clankerscode", clipped: false },
        },
      },
    ]);
    expect(outcome.missingTrace._tag).toBe("OrchestratorError");
  });

  it("forks a conversation via ForkChatSession RPC, streams updates, and serves copied tool traces", async () => {
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (req) => {
        const sessionId = req.target.sessionId ?? decodeSessionId("rpc-src-sess");
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          ToolStarted.make({
            toolCallId: decodeToolCallId("tc-fork-1"),
            name: "Read",
            input: { file: "index.ts" },
          }),
          ToolSucceeded.make({
            toolCallId: decodeToolCallId("tc-fork-1"),
            detail: "export const ok = true;",
          }),
          TextDelta.make({ text: `reply:${req.prompt}` }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
      forkSession: (req) => Effect.succeed(decodeSessionId(`forked-${req.sessionId}`)),
    });

    const serverLayer = OrchestratorRpcHandlersLayer.pipe(
      Layer.provide(fakeRoutines()),
      Layer.provide(fakeJiraMirror(makeFakeJiraState())),
      Layer.provide(HarnessInfo.layerTest()),
      Layer.provideMerge(Orchestrator.layer),
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
      Layer.provide(NodeServices.layer),
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(OrchestratorRpcs);
        const orch = yield* Orchestrator;

        yield* client.RegisterProject(project);
        const source = yield* client.CreateChatSession({
          projectId: project.id,
          title: decodeNonBlank("Original chat"),
          target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
          mode: "default",
        });
        const srcRunId = yield* client.SendToChatSession({
          chatSessionId: source.id,
          prompt: decodeNonBlank("remember cobalt"),
        });
        yield* orch.waitTask(srcRunId);

        const forked = yield* client.ForkChatSession({ chatSessionId: source.id });
        const copiedTrace = yield* client.GetTaskTrace({ taskId: forked.copiedTasks[0]!.id });

        return { forked, copiedTrace };
      }).pipe(Effect.scoped, Effect.provide(serverLayer)),
    );

    expect(outcome.forked.session.owner).toEqual({
      _tag: "OneOff",
      title: "Fork of Original chat",
    });
    expect(outcome.forked.session.target.sessionId).toBe("forked-rpc-src-sess");
    expect(outcome.forked.session.forkedFrom?._tag).toBe("OneOff");
    expect(outcome.forked.copiedTasks).toHaveLength(1);
    expect(outcome.forked.copiedTasks[0]?.inheritedFrom?.sourceName).toBe("Original chat");
    expect(outcome.copiedTrace).toHaveLength(1);
    expect(outcome.copiedTrace[0]?.name).toBe("Read");
  });
});
