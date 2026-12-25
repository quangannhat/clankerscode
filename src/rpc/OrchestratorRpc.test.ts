import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "vitest";
import { Effect, Fiber, Layer, Schema, Stream } from "effect";
import { RpcTest } from "effect/rpc";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import { SessionId, SessionReady, TextDelta, TurnCompleted } from "../harness/schema.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { BotConfig, ProjectConfig } from "../orchestrator/schema.ts";
import { OrchestratorStore } from "../orchestrator/Store.ts";
import { OrchestratorRpcs } from "./OrchestratorRpc.ts";
import { fakeJiraMirror, makeFakeJiraState } from "../testing/fakeJira.ts";
import { fakeRoutines } from "../testing/fakeRoutines.ts";
import { OrchestratorRpcHandlersLayer } from "./OrchestratorRpcHandlers.ts";

const decodeProject = Schema.decodeUnknownSync(ProjectConfig);
const decodeBot = Schema.decodeUnknownSync(BotConfig);
const decodeSessionId = Schema.decodeUnknownSync(SessionId);

const project = decodeProject({
  id: "proj-rpc",
  name: "clankerscode",
  cwd: "/tmp/rpc",
});

const bot = decodeBot({
  id: "bot-rpc",
  projectId: project.id,
  name: "@lead",
  target: { _tag: "Claude", model: "claude-sonnet-4-6" },
  role: { _tag: "Own", mode: "default", sessionScope: "per_task" },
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
        const events = yield* Fiber.join(eventsFiber);

        return { projects, bots, task, events };
      }).pipe(Effect.scoped, Effect.provide(serverLayer)),
    );

    expect(result.projects.map((p) => p.id)).toEqual([project.id]);
    expect(result.bots.map((b) => b.id)).toEqual([bot.id]);
    expect(result.task.state._tag).toBe("Done");
    if (result.task.state._tag === "Done") {
      expect(result.task.state.output).toBe("rpc:hello rpc");
    }
    expect(result.events.some((e) => e._tag === "TaskTextDelta")).toBe(true);
    expect(
      result.events.some((e) => e._tag === "TaskUpdated" && e.task.state._tag === "Done"),
    ).toBe(true);
  });
});
