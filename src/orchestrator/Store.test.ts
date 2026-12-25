import { describe, expect, it } from "vitest";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect, Layer, Schema, Stream } from "effect";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import { SessionId, SessionReady, TextDelta, TurnCompleted } from "../harness/schema.ts";
import { Orchestrator } from "./Orchestrator.ts";
import {
  BotConfig,
  ExternalTaskSource,
  ProjectConfig,
  TaskId,
  TaskRecord,
  UserActor,
  WorkTask,
  WorkTaskDispatchedActivity,
  WorkTaskId,
} from "./schema.ts";
import { OrchestratorStore } from "./Store.ts";

const decodeProject = Schema.decodeUnknownSync(ProjectConfig);
const decodeBot = Schema.decodeUnknownSync(BotConfig);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeWorkTaskId = Schema.decodeUnknownSync(WorkTaskId);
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
          yield* orch.createWorkTask(
            {
              projectId: project.id,
              title: "Sync Jira issues",
              description: "Two-way status sync",
              source: ExternalTaskSource.make({ provider: "jira", externalKey: "PROJ-42" }),
            },
            UserActor.make({}),
          );
          const taskId = yield* orch.delegateTask({ botId: bot.id, prompt: "persist me" });
          yield* orch.waitTask(taskId);
        }).pipe(Effect.provide(firstLayer)),
      );

      // Seed an orphaned Running task directly into SQLite to simulate a crash mid-turn,
      // plus the work task that run was working on.
      const crashedRunId = decodeTaskId("task-99");
      await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* OrchestratorStore;
          yield* store.saveTask(
            TaskRecord.make({
              id: crashedRunId,
              state: {
                _tag: "Running",
                assignedBotId: bot.id,
                prompt: "crashed mid-turn",
              },
            }),
          );
          yield* store.saveWorkTask(
            WorkTask.make({
              id: decodeWorkTaskId("wt-7"),
              projectId: project.id,
              title: "In flight",
              description: "",
              status: "in_progress",
              source: { _tag: "Local" },
              assignedBotId: bot.id,
              details: "",
              activity: [
                WorkTaskDispatchedActivity.make({
                  at: 1,
                  actor: UserActor.make({}),
                  botId: bot.id,
                  runId: crashedRunId,
                }),
              ],
              updatedAt: 1,
            }),
          );
        }).pipe(Effect.provide(OrchestratorStore.layerSqlite(dbPath))),
      );

      // A work task row written before `activity` existed (raw JSON, no activity key)
      const rawDb = new DatabaseSync(dbPath);
      rawDb
        .prepare(`INSERT INTO work_tasks (id, project_id, data, updated_at) VALUES (?, ?, ?, ?)`)
        .run(
          "wt-50",
          project.id,
          JSON.stringify({
            id: "wt-50",
            projectId: project.id,
            title: "Legacy row",
            description: "",
            status: "todo",
            source: { _tag: "Local" },
            details: "",
            updatedAt: 1,
          }),
          1,
        );
      rawDb.close();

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
          const workTasks = yield* orch.listWorkTasks();
          const tasks = yield* orch.listTasks();
          const crashed = yield* orch.waitTask(decodeTaskId("task-99"));
          const nextTaskId = yield* orch.delegateTask({ botId: bot.id, prompt: "after restart" });
          const nextTask = yield* orch.waitTask(nextTaskId);
          return { projects, bots, workTasks, tasks, crashed, nextTask };
        }).pipe(Effect.provide(secondLayer)),
      );

      expect(hydrated.projects.map((p) => p.id)).toEqual([project.id]);
      expect(hydrated.bots[0]?.target.sessionId).toBe(decodeSessionId("sess-persisted"));
      expect(hydrated.workTasks).toHaveLength(3);
      const byId = new Map(hydrated.workTasks.map((w) => [String(w.id), w]));
      expect(byId.get("wt-50")?.activity).toEqual([]);
      // The run behind wt-7 died with the server, so the task no longer claims progress
      expect(byId.get("wt-7")?.status).toBe("blocked");
      expect(byId.get("wt-7")?.activity.at(-1)).toMatchObject({
        _tag: "Note",
        actor: { _tag: "System" },
        text: "Run task-99 failed: Interrupted by server restart",
      });
      expect(hydrated.workTasks[0]?.source).toEqual({
        _tag: "External",
        provider: "jira",
        externalKey: "PROJ-42",
      });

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
