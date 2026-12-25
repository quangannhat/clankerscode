import { describe, expect, it } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { Effect, Layer, Schema, Stream } from "effect";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import { SessionId, SessionReady, TextDelta, TurnCompleted } from "../harness/schema.ts";
import { Orchestrator } from "./Orchestrator.ts";
import { BotConfig, ProjectConfig, TaskId, TaskRecord } from "./schema.ts";
import { OrchestratorStore } from "./Store.ts";

const decodeProject = Schema.decodeUnknownSync(ProjectConfig);
const decodeBot = Schema.decodeUnknownSync(BotConfig);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeSessionId = Schema.decodeUnknownSync(SessionId);

const project = decodeProject({
  id: "proj-1",
  name: "clankerscode",
  cwd: "/tmp/project",
});

const bot = decodeBot({
  id: "bot-1",
  projectId: project.id,
  name: "@lead",
  target: { _tag: "Claude", model: "claude-sonnet-4-6" },
  mode: "default",
});

describe("OrchestratorStore (SQLite)", () => {
  it("persists projects, bots, sessions, and tasks across Orchestrator restarts", async () => {
    const tmpDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "clankerscode-sqlite-"));
    const dbPath = Path.join(tmpDir, "state.sqlite");

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (req) => {
        const sessionId = decodeSessionId("sess-persisted");
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          TextDelta.make({ text: `done:${req.prompt}` }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
    });

    try {
      // First run: register project + bot, run a task
      const firstLayer = Orchestrator.layer.pipe(
        Layer.provide(OrchestratorStore.layerSqlite(dbPath)),
        Layer.provide(fakeAdapter),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const orch = yield* Orchestrator;
          yield* orch.registerProject(project);
          yield* orch.registerBot(bot);
          const taskId = yield* orch.delegateTask({ botId: bot.id, prompt: "persist me" });
          yield* orch.waitTask(taskId);
        }).pipe(Effect.provide(firstLayer)),
      );

      // Seed an orphaned Running task directly into SQLite to simulate a crash mid-turn
      await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* OrchestratorStore;
          yield* store.saveTask(
            TaskRecord.make({
              id: decodeTaskId("task-99"),
              state: {
                _tag: "Running",
                assignedBotId: bot.id,
                prompt: "crashed mid-turn",
              },
            }),
          );
        }).pipe(Effect.provide(OrchestratorStore.layerSqlite(dbPath))),
      );

      // Second run: new Orchestrator instance hydrates from SQLite
      const secondLayer = Orchestrator.layer.pipe(
        Layer.provide(OrchestratorStore.layerSqlite(dbPath)),
        Layer.provide(fakeAdapter),
      );

      const hydrated = await Effect.runPromise(
        Effect.gen(function* () {
          const orch = yield* Orchestrator;
          const projects = yield* orch.listProjects();
          const bots = yield* orch.listBots();
          const tasks = yield* orch.listTasks();
          const crashed = yield* orch.waitTask(decodeTaskId("task-99"));
          const nextTaskId = yield* orch.delegateTask({ botId: bot.id, prompt: "after restart" });
          const nextTask = yield* orch.waitTask(nextTaskId);
          return { projects, bots, tasks, crashed, nextTask };
        }).pipe(Effect.provide(secondLayer)),
      );

      expect(hydrated.projects.map((p) => p.id)).toEqual([project.id]);
      expect(hydrated.bots[0]?.target.sessionId).toBe(decodeSessionId("sess-persisted"));

      expect(hydrated.crashed.state._tag).toBe("Failed");
      if (hydrated.crashed.state._tag === "Failed") {
        expect(hydrated.crashed.state.error).toContain("Interrupted by server restart");
      }

      // Counter advanced past task-99 so new task IDs never collide
      expect(String(hydrated.nextTask.id)).toBe("task-100");
      expect(hydrated.nextTask.state._tag).toBe("Done");
    } finally {
      Fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
