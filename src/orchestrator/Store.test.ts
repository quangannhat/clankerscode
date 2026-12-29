import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { describe, expect, it } from "vitest";
import { Effect, FileSystem, Layer, Path, Schema, Scope, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import {
  ClaudeModel,
  GeminiModel,
  NonBlankString,
  SessionId,
  SessionReady,
  TextDelta,
  ToolCallId,
  ToolFailed,
  ToolStarted,
  ToolSucceeded,
  TurnCompleted,
} from "../harness/schema.ts";
import { Orchestrator } from "./Orchestrator.ts";
import { STARTER_ROLES } from "./roles.ts";
import {
  ApprovalId,
  BotConfig,
  BotId,
  ChatSession,
  ChatSessionId,
  ExternalTaskSource,
  MAX_TOOL_INPUT_CHARS,
  MAX_TOOL_RESULT_CHARS,
  PendingQuestionRequest,
  ProjectConfig,
  TaskId,
  TaskRecord,
  ToolCallRunning,
  ToolCallTrace,
  UserActor,
  WorkTask,
  WorkTaskDispatchedActivity,
  WorkTaskId,
} from "./schema.ts";
import { ClaudeAcceptEditsGrant, QuestionItem, QuestionOption } from "../harness/userRequests.ts";
import { OrchestratorStore } from "./Store.ts";

const decodeProject = Schema.decodeUnknownSync(ProjectConfig);
const decodeBot = Schema.decodeUnknownSync(BotConfig);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeWorkTaskId = Schema.decodeUnknownSync(WorkTaskId);
const decodeSessionId = Schema.decodeUnknownSync(SessionId);
const decodeToolCallId = Schema.decodeUnknownSync(ToolCallId);
const decodeNonBlank = Schema.decodeUnknownSync(NonBlankString);

const project = decodeProject({
  id: "proj-1",
  name: "clankerscode",
  cwd: "/tmp/project",
});

const bot = decodeBot({
  id: "bot-1",
  projectId: project.id,
  name: "@lead",
  target: { _tag: "Claude", model: "claude-sonnet-5-6" },
  role: { _tag: "Own", mode: "default", workerSetup: "slim" },
});

/** A database path inside a scratch folder that is removed when the scope closes. */
const scratchDb = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "clankerscode-sqlite-" });
  return path.join(dir, "nested", "state.sqlite");
});

/** Runs raw SQL against the file, outside the store, the way an older build left it. */
const rawSql = <A, E>(filename: string, body: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  body.pipe(Effect.provide(SqliteClient.layer({ filename })));

const runNode = <A, E>(
  body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) => Effect.runPromise(body.pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

/** A harness that's never asked to run anything. */
const noopAdapter = Layer.succeed(HarnessAdapter, { runTurn: () => Stream.empty });

describe("OrchestratorStore (SQLite)", () => {
  it("opens a database written before migrations were tracked", async () => {
    const projects = await runNode(
      Effect.gen(function* () {
        const dbPath = yield* scratchDb;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
        yield* rawSql(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`CREATE TABLE projects (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL)`;
            yield* sql`INSERT INTO projects ${sql.insert({
              id: project.id,
              data: JSON.stringify(project),
              created_at: 1,
            })}`;
          }),
        );
        return yield* Effect.gen(function* () {
          const store = yield* OrchestratorStore;
          return (yield* store.loadSnapshot()).projects;
        }).pipe(Effect.provide(OrchestratorStore.layerSqlite(dbPath)));
      }),
    );
    expect(projects).toEqual([project]);
  });

  it("persists projects, bots, sessions, and tasks across Orchestrator restarts", async () => {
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

    const hydrated = await runNode(
      Effect.gen(function* () {
        const dbPath = yield* scratchDb;
        // First run: register project + bot, run a task
        const firstLayer = Orchestrator.layer.pipe(
          Layer.provide(OrchestratorStore.layerSqlite(dbPath)),
          Layer.provide(fakeAdapter),
        );

        yield* Effect.gen(function* () {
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

          const oneOff = yield* orch.createChatSession({
            projectId: project.id,
            title: "Ad-hoc debug",
            target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
            mode: "default",
          });
          const oneOffTaskId = yield* orch.sendToChatSession({
            chatSessionId: oneOff.id,
            prompt: "quick question",
          });
          yield* orch.waitTask(oneOffTaskId);
        }).pipe(Effect.provide(firstLayer));

        // Seed an orphaned Running task directly into SQLite to simulate a crash mid-turn,
        // plus the work task that run was working on.
        const crashedRunId = decodeTaskId("task-99");
        yield* Effect.gen(function* () {
          const store = yield* OrchestratorStore;
          yield* store.saveTask(
            TaskRecord.make({
              id: crashedRunId,
              owner: { _tag: "Bot", botId: bot.id },
              state: {
                _tag: "Running",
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
        }).pipe(Effect.provide(OrchestratorStore.layerSqlite(dbPath)));

        // A work task row written before `activity` existed (raw JSON, no activity key)
        yield* rawSql(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO work_tasks ${sql.insert({
              id: "wt-50",
              project_id: project.id,
              data: JSON.stringify({
                id: "wt-50",
                projectId: project.id,
                title: "Legacy row",
                description: "",
                status: "todo",
                source: { _tag: "Local" },
                details: "",
                updatedAt: 1,
              }),
              updated_at: 1,
            })}`;
          }),
        );

        // Second run: new Orchestrator instance hydrates from SQLite
        const secondLayer = Orchestrator.layer.pipe(
          Layer.provide(OrchestratorStore.layerSqlite(dbPath)),
          Layer.provide(fakeAdapter),
        );

        return yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          const projects = yield* orch.listProjects();
          const bots = yield* orch.listBots();
          const chatSessions = yield* orch.listChatSessions();
          const workTasks = yield* orch.listWorkTasks();
          const tasks = yield* orch.listTasks();
          const crashed = yield* orch.waitTask(decodeTaskId("task-99"));
          const nextTaskId = yield* orch.delegateTask({ botId: bot.id, prompt: "after restart" });
          const nextTask = yield* orch.waitTask(nextTaskId);
          return { projects, bots, chatSessions, workTasks, tasks, crashed, nextTask };
        }).pipe(Effect.provide(secondLayer));
      }),
    );

    expect(hydrated.projects.map((p) => p.id)).toEqual([project.id]);
    const botSession = hydrated.chatSessions.find(
      (s) => s.owner._tag === "Bot" && s.owner.botId === bot.id,
    );
    const oneOffSession = hydrated.chatSessions.find((s) => s.owner._tag === "OneOff");
    expect(botSession?.target.sessionId).toBe(decodeSessionId("sess-persisted"));
    expect(oneOffSession?.target.sessionId).toBe(decodeSessionId("sess-persisted"));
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
  });

  it("keeps roles you make, change and delete across restarts", async () => {
    const [first, second] = await runNode(
      Effect.gen(function* () {
        const dbPath = yield* scratchDb;
        const session = Effect.gen(function* () {
          const orch = yield* Orchestrator;
          return yield* orch.listRoles();
        });
        const layer = () =>
          Orchestrator.layer.pipe(
            Layer.provide(OrchestratorStore.layerSqlite(dbPath)),
            Layer.provide(noopAdapter),
          );
        const before = yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          const lead = (yield* orch.listRoles())[0];
          if (lead === undefined) return yield* Effect.die("no starter roles");
          const made = yield* orch.createRole({ ...lead, name: "Scribe", shortName: "Scribe" });
          yield* orch.updateRole({ ...lead, name: "Boss" });
          yield* orch.removeRole(STARTER_ROLES[4]!.id);
          return made;
        }).pipe(Effect.provide(layer()));
        const after = yield* session.pipe(Effect.provide(layer()));
        // A role made after a restart doesn't reuse an id
        const next = yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          const lead = (yield* orch.listRoles())[0];
          if (lead === undefined) return yield* Effect.die("no roles");
          return yield* orch.createRole({ ...lead, name: "Another" });
        }).pipe(Effect.provide(layer()));
        return [{ made: before.id, roles: after.map((r) => [r.id, r.name]) }, next.id] as const;
      }),
    );
    expect(first.made).toBe("role-1");
    expect(first.roles).toEqual([
      ["lead", "Boss"],
      ["builder", "Builder / Implementer"],
      ["reviewer", "Reviewer (Read-Only)"],
      ["researcher", "Researcher / Explorer"],
      ["role-1", "Scribe"],
    ]);
    expect(second).toBe("role-2");
  });

  it("keeps deleted bots and one-off chats gone, with their runs, across restarts", async () => {
    const after = await runNode(
      Effect.gen(function* () {
        const dbPath = yield* scratchDb;
        const layer = () =>
          Orchestrator.layer.pipe(
            Layer.provide(OrchestratorStore.layerSqlite(dbPath)),
            Layer.provide(noopAdapter),
          );
        yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          yield* orch.registerProject(project);
          yield* orch.registerBot(bot);
          const keeper = decodeBot({ ...bot, id: "bot-2", name: "@keeper" });
          yield* orch.registerBot(keeper);
          yield* orch.waitTask(yield* orch.delegateTask({ botId: bot.id, prompt: "Go" }));
          yield* orch.waitTask(yield* orch.delegateTask({ botId: keeper.id, prompt: "Stay" }));
          const chat = yield* orch.createChatSession({
            projectId: project.id,
            title: decodeNonBlank("Scratch"),
            target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
            mode: "default",
          });
          yield* orch.waitTask(
            yield* orch.sendToChatSession({
              chatSessionId: chat.id,
              prompt: decodeNonBlank("Hi"),
            }),
          );
          const kept = yield* orch.createChatSession({
            projectId: project.id,
            title: decodeNonBlank("Kept"),
            target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
            mode: "default",
          });
          yield* orch.updateChatSession({
            chatSessionId: kept.id,
            title: decodeNonBlank("Kept, renamed"),
            target: { _tag: "Gemini", model: GeminiModel.make("gemini-4-neon") },
          });
          yield* orch.updateBot({
            botId: keeper.id,
            name: decodeNonBlank("@keeper2"),
            target: { _tag: "Claude", model: ClaudeModel.make("claude-opus-5-6") },
          });
          yield* orch.removeBot(bot.id);
          yield* orch.deleteChatSession(chat.id);
        }).pipe(Effect.provide(layer()));
        return yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          // The deleted chat had the newest run; its id isn't handed out again.
          const nextRun = yield* orch.delegateTask({
            botId: BotId.make("bot-2"),
            prompt: decodeNonBlank("Again"),
          });
          yield* orch.waitTask(nextRun);
          return {
            nextRun,
            bots: (yield* orch.listBots()).map((b) => [b.id, b.name, b.target.model]),
            sessions: (yield* orch.listChatSessions()).map((cs) => [
              cs.owner._tag === "OneOff" ? cs.owner.title : cs.owner.botId,
              cs.target.model,
            ]),
            runs: (yield* orch.listTasks()).map((t) =>
              t.owner._tag === "Bot" ? t.owner.botId : "one-off",
            ),
          };
        }).pipe(Effect.provide(layer()));
      }),
    );
    expect(after.bots).toEqual([["bot-2", "@keeper2", "claude-opus-5-6"]]);
    // The bot's session took its new model on its next turn
    expect(after.sessions).toEqual([
      ["bot-2", "claude-opus-5-6"],
      ["Kept, renamed", "gemini-4-neon"],
    ]);
    expect(after.runs).toEqual(["bot-2", "bot-2"]);
    expect(after.nextRun).toBe("task-4");
  });

  it("migrates legacy v2 tasks through 0003_chat_sessions with chatSessionId undefined", async () => {
    const snapshot = await runNode(
      Effect.gen(function* () {
        const dbPath = yield* scratchDb;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
        yield* rawSql(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`CREATE TABLE projects (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE bots (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL, created_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE tasks (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id), data TEXT NOT NULL, updated_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE work_tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL, updated_at INTEGER NOT NULL)`;
            yield* sql`INSERT INTO projects ${sql.insert({
              id: project.id,
              data: JSON.stringify(project),
              created_at: 1,
            })}`;
            yield* sql`INSERT INTO bots ${sql.insert({
              id: bot.id,
              project_id: project.id,
              data: JSON.stringify({
                id: bot.id,
                projectId: project.id,
                name: bot.name,
                target: bot.target,
                mode: "default",
              }),
              created_at: 1,
            })}`;
            // Made from the old Reviewer preset: its prompt and mode match the starter role.
            yield* sql`INSERT INTO bots ${sql.insert({
              id: "bot-reviewer",
              project_id: project.id,
              data: JSON.stringify({
                id: "bot-reviewer",
                projectId: project.id,
                name: "@reviewer",
                target: bot.target,
                mode: "plan",
                systemPrompt: STARTER_ROLES[2]?.systemPrompt,
              }),
              created_at: 2,
            })}`;
            yield* sql`INSERT INTO tasks ${sql.insert({
              id: "task-1",
              bot_id: bot.id,
              data: JSON.stringify({
                id: "task-1",
                state: {
                  _tag: "Done",
                  assignedBotId: bot.id,
                  prompt: "legacy prompt",
                  output: "legacy output",
                  sessionId: "legacy-sess",
                },
              }),
              updated_at: 1,
            })}`;
            // A legacy v2 WaitingApproval row whose approval used `botId` instead of `owner`
            yield* sql`INSERT INTO tasks ${sql.insert({
              id: "task-2",
              bot_id: bot.id,
              data: JSON.stringify({
                id: "task-2",
                state: {
                  _tag: "WaitingApproval",
                  assignedBotId: bot.id,
                  prompt: "legacy pending approval",
                  approvals: [
                    {
                      id: "approval-1",
                      taskId: "task-2",
                      botId: bot.id,
                      toolName: "Bash",
                      input: { cmd: "ls" },
                    },
                  ],
                },
              }),
              updated_at: 2,
            })}`;
          }),
        );
        return yield* Effect.gen(function* () {
          const store = yield* OrchestratorStore;
          return yield* store.loadSnapshot();
        }).pipe(Effect.provide(OrchestratorStore.layerSqlite(dbPath)));
      }),
    );

    // Bots kept their settings: the preset one shares the role, the other has its own.
    expect(snapshot.roles.map((r) => r.id)).toEqual(STARTER_ROLES.map((r) => r.id));
    expect(snapshot.bots.map((b) => b.role)).toEqual([
      { _tag: "Own", mode: "default", workerSetup: "slim" },
      { _tag: "Shared", roleId: "reviewer" },
    ]);
    expect(snapshot.tasks).toHaveLength(2);
    expect(snapshot.tasks[0]?.id).toBe(decodeTaskId("task-1"));
    expect(snapshot.tasks[0]?.owner).toEqual({ _tag: "Bot", botId: bot.id });
    expect(snapshot.tasks[0]?.owner.chatSessionId).toBeUndefined();
    expect(snapshot.tasks[1]?.owner).toEqual({ _tag: "Bot", botId: bot.id });
    expect(snapshot.tasks[1]?.state._tag).toBe("WaitingApproval");
    if (snapshot.tasks[1]?.state._tag === "WaitingApproval") {
      expect(snapshot.tasks[1].state.approvals[0].owner).toEqual({
        _tag: "Bot",
        botId: bot.id,
      });
    }
    expect(snapshot.chatSessions).toEqual([]);
  });

  it("rewrites legacy tasks in 0005 even when 0003 was already recorded as applied", async () => {
    const snapshot = await runNode(
      Effect.gen(function* () {
        const dbPath = yield* scratchDb;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
        yield* rawSql(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`CREATE TABLE effect_sql_migrations (
              migration_id INTEGER PRIMARY KEY NOT NULL,
              created_at DATETIME NOT NULL DEFAULT current_timestamp,
              name VARCHAR(255) NOT NULL
            )`;
            yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES
              (1, 'create_tables'),
              (2, 'jira_copy'),
              (3, 'chat_sessions')`;
            yield* sql`CREATE TABLE projects (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE bots (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL, created_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL, updated_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE tasks (id TEXT PRIMARY KEY, bot_id TEXT REFERENCES bots(id), chat_session_id TEXT REFERENCES chat_sessions(id), data TEXT NOT NULL, updated_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE work_tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL, updated_at INTEGER NOT NULL)`;
            yield* sql`INSERT INTO projects ${sql.insert({
              id: project.id,
              data: JSON.stringify(project),
              created_at: 1,
            })}`;
            yield* sql`INSERT INTO bots ${sql.insert({
              id: bot.id,
              project_id: project.id,
              data: JSON.stringify(bot),
              created_at: 1,
            })}`;
            yield* sql`INSERT INTO tasks ${sql.insert({
              id: "task-1",
              bot_id: bot.id,
              chat_session_id: null,
              data: JSON.stringify({
                id: "task-1",
                state: {
                  _tag: "Done",
                  assignedBotId: bot.id,
                  prompt: "already migrated 0003",
                  output: "ok",
                  sessionId: "s-1",
                },
              }),
              updated_at: 1,
            })}`;
          }),
        );
        return yield* Effect.gen(function* () {
          const store = yield* OrchestratorStore;
          return yield* store.loadSnapshot();
        }).pipe(Effect.provide(OrchestratorStore.layerSqlite(dbPath)));
      }),
    );

    expect(snapshot.tasks).toHaveLength(1);
    expect(snapshot.tasks[0]?.owner).toEqual({ _tag: "Bot", botId: bot.id });
  });

  it("rewrites retired model IDs in bots and chat_sessions via 0007_model_catalog while preserving sessionId", async () => {
    const snapshot = await runNode(
      Effect.gen(function* () {
        const dbPath = yield* scratchDb;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
        yield* rawSql(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`CREATE TABLE effect_sql_migrations (
              migration_id INTEGER PRIMARY KEY NOT NULL,
              created_at DATETIME NOT NULL DEFAULT current_timestamp,
              name VARCHAR(255) NOT NULL
            )`;
            yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES
              (1, 'create_tables'),
              (2, 'jira_copy'),
              (3, 'chat_sessions'),
              (4, 'routines'),
              (5, 'rewrite_legacy_tasks'),
              (6, 'roles')`;
            yield* sql`CREATE TABLE projects (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE roles (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE bots (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL, created_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL, updated_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE tasks (id TEXT PRIMARY KEY, bot_id TEXT REFERENCES bots(id), chat_session_id TEXT REFERENCES chat_sessions(id), data TEXT NOT NULL, updated_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE work_tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL, updated_at INTEGER NOT NULL)`;
            yield* sql`INSERT INTO projects ${sql.insert({
              id: project.id,
              data: JSON.stringify(project),
              created_at: 1,
            })}`;
            yield* sql`INSERT INTO roles ${sql.insert({
              id: "lead",
              data: JSON.stringify({
                id: "lead",
                name: "Lead",
                shortName: "Lead",
                botName: "@lead",
                mode: "default",
                sessionScope: "persistent",
                systemPrompt: "Lead.",
                gear: { hat: "crown", face: "none", prop: "none", back: "none" },
              }),
              created_at: 1,
            })}`;
            yield* sql`INSERT INTO bots ${sql.insert({
              id: "bot-opus",
              project_id: project.id,
              data: JSON.stringify({
                id: "bot-opus",
                projectId: project.id,
                name: "@opus",
                target: { _tag: "Claude", model: "claude-opus-4-6", sessionId: "sess-opus" },
                role: { _tag: "Own", mode: "default", sessionScope: "persistent" },
              }),
              created_at: 1,
            })}`;
            yield* sql`INSERT INTO bots ${sql.insert({
              id: "bot-carbon",
              project_id: project.id,
              data: JSON.stringify({
                id: "bot-carbon",
                projectId: project.id,
                name: "@carbon",
                target: { _tag: "Gemini", model: "gemini-4-carbon", sessionId: "sess-carbon" },
                role: { _tag: "Own", mode: "plan", sessionScope: "per_task" },
              }),
              created_at: 2,
            })}`;
            yield* sql`INSERT INTO chat_sessions ${sql.insert({
              id: "cs-legacy",
              project_id: project.id,
              data: JSON.stringify({
                id: "cs-legacy",
                projectId: project.id,
                owner: { _tag: "OneOff", title: "Legacy chat" },
                target: { _tag: "Claude", model: "claude-sonnet-4-6", sessionId: "sess-sonnet" },
                cwd: project.cwd,
                mode: "default",
                archived: false,
                createdAt: 1,
                updatedAt: 1,
              }),
              updated_at: 1,
            })}`;
          }),
        );
        return yield* Effect.gen(function* () {
          const store = yield* OrchestratorStore;
          return yield* store.loadSnapshot();
        }).pipe(Effect.provide(OrchestratorStore.layerSqlite(dbPath)));
      }),
    );

    expect(snapshot.bots.map((b) => [b.id, b.target])).toEqual([
      ["bot-opus", { _tag: "Claude", model: "claude-opus-5-6", sessionId: "sess-opus" }],
      ["bot-carbon", { _tag: "Gemini", model: "gemini-helium", sessionId: "sess-carbon" }],
    ]);
    // Rows saved with the retired session scope still load, with lean workers.
    expect(snapshot.roles.map((r) => r.workerSetup)).toEqual(["slim"]);
    expect(snapshot.chatSessions.map((s) => s.setup)).toEqual(["full"]);
    expect(snapshot.bots.map((b) => b.role)).toEqual([
      { _tag: "Own", mode: "default", workerSetup: "slim" },
      { _tag: "Own", mode: "plan", workerSetup: "slim" },
    ]);
    expect(snapshot.chatSessions.map((s) => [s.id, s.target])).toEqual([
      ["cs-legacy", { _tag: "Claude", model: "claude-sonnet-5-6", sessionId: "sess-sonnet" }],
    ]);
  });

  it("migrates an existing 0008 database cleanly through 0009_task_tool_calls", async () => {
    const result = await runNode(
      Effect.gen(function* () {
        const dbPath = yield* scratchDb;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
        yield* rawSql(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`CREATE TABLE effect_sql_migrations (
              migration_id INTEGER PRIMARY KEY NOT NULL,
              created_at DATETIME NOT NULL DEFAULT current_timestamp,
              name VARCHAR(255) NOT NULL
            )`;
            yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES
              (1, 'create_tables'),
              (2, 'jira_copy'),
              (3, 'chat_sessions'),
              (4, 'routines'),
              (5, 'rewrite_legacy_tasks'),
              (6, 'roles'),
              (7, 'model_catalog'),
              (8, 'id_counters')`;
            yield* sql`CREATE TABLE projects (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE roles (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE bots (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL, created_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL, updated_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE tasks (id TEXT PRIMARY KEY, bot_id TEXT REFERENCES bots(id), chat_session_id TEXT REFERENCES chat_sessions(id), data TEXT NOT NULL, updated_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE work_tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL, updated_at INTEGER NOT NULL)`;
            yield* sql`CREATE TABLE id_counters (prefix TEXT PRIMARY KEY, value INTEGER NOT NULL)`;
            yield* sql`INSERT INTO projects ${sql.insert({
              id: project.id,
              data: JSON.stringify(project),
              created_at: 1,
            })}`;
            yield* sql`INSERT INTO bots ${sql.insert({
              id: bot.id,
              project_id: project.id,
              data: JSON.stringify(bot),
              created_at: 1,
            })}`;
            yield* sql`INSERT INTO tasks ${sql.insert({
              id: "task-1",
              bot_id: bot.id,
              chat_session_id: null,
              data: JSON.stringify({
                id: "task-1",
                owner: { _tag: "Bot", botId: bot.id },
                state: {
                  _tag: "Done",
                  prompt: "pre-0009 run",
                  output: "done",
                  answerStart: 0,
                  sessionId: "s-1",
                },
              }),
              updated_at: 1,
            })}`;
          }),
        );
        return yield* Effect.gen(function* () {
          const store = yield* OrchestratorStore;
          const snapshot = yield* store.loadSnapshot();
          const legacyTrace = yield* store.loadTaskTrace(decodeTaskId("task-1"));
          const saved = ToolCallTrace.make({
            toolCallId: decodeToolCallId("tc-1"),
            name: "Read",
            input: { text: '{"file":"a.ts"}', clipped: false },
            outcome: { _tag: "Succeeded", detail: { text: "ok", clipped: false } },
          });
          yield* store.saveToolCall(decodeTaskId("task-1"), 0, saved);
          const afterSave = yield* store.loadTaskTrace(decodeTaskId("task-1"));
          return { snapshot, legacyTrace, afterSave };
        }).pipe(Effect.provide(OrchestratorStore.layerSqlite(dbPath)));
      }),
    );

    expect(result.snapshot.tasks).toHaveLength(1);
    expect(result.legacyTrace).toEqual([]);
    expect(result.afterSave).toHaveLength(1);
    expect(result.afterSave[0]?.name).toBe("Read");
  });

  it("persists tool traces across restarts, interrupts unfinished tools on restart, and deletes traces with bots and chats", async () => {
    const longInput = "i".repeat(MAX_TOOL_INPUT_CHARS + 50);
    const longResult = "r".repeat(MAX_TOOL_RESULT_CHARS + 50);
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (req) => {
        const sessionId = decodeSessionId("sess-trace");
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          ToolStarted.make({
            toolCallId: decodeToolCallId("tc-1"),
            name: "Read",
            input: longInput,
          }),
          ToolSucceeded.make({
            toolCallId: decodeToolCallId("tc-1"),
            detail: longResult,
          }),
          ToolStarted.make({
            toolCallId: decodeToolCallId("tc-2"),
            name: "Bash",
            input: { cmd: req.prompt },
          }),
          ToolFailed.make({
            toolCallId: decodeToolCallId("tc-2"),
            error: "exit 1",
          }),
          TextDelta.make({ text: "done" }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
    });

    const outcome = await runNode(
      Effect.gen(function* () {
        const dbPath = yield* scratchDb;
        const layer = () =>
          Orchestrator.layer.pipe(
            Layer.provide(OrchestratorStore.layerSqlite(dbPath)),
            Layer.provide(fakeAdapter),
          );

        const { botRunId, chatRunId, chatId } = yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          yield* orch.registerProject(project);
          yield* orch.registerBot(bot);
          const botRunId = yield* orch.delegateTask({
            botId: bot.id,
            prompt: decodeNonBlank("bot work"),
          });
          yield* orch.waitTask(botRunId);

          const chat = yield* orch.createChatSession({
            projectId: project.id,
            title: decodeNonBlank("Trace chat"),
            target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
            mode: "default",
          });
          const chatRunId = yield* orch.sendToChatSession({
            chatSessionId: chat.id,
            prompt: decodeNonBlank("chat work"),
          });
          yield* orch.waitTask(chatRunId);
          return { botRunId, chatRunId, chatId: chat.id };
        }).pipe(Effect.provide(layer()));

        // Simulate a server crash mid-tool-call by seeding a Running task + Running tool call.
        const crashedRunId = decodeTaskId("task-99");
        yield* Effect.gen(function* () {
          const store = yield* OrchestratorStore;
          yield* store.saveTask(
            TaskRecord.make({
              id: crashedRunId,
              owner: { _tag: "Bot", botId: bot.id },
              state: { _tag: "Running", prompt: "crashed" },
            }),
          );
          yield* store.saveToolCall(
            crashedRunId,
            0,
            ToolCallTrace.make({
              toolCallId: decodeToolCallId("tc-crashed"),
              name: "Bash",
              input: { text: "sleep 999", clipped: false },
              outcome: ToolCallRunning.make({}),
            }),
          );
        }).pipe(Effect.provide(OrchestratorStore.layerSqlite(dbPath)));

        // Restart Orchestrator: trace survives, unfinished tool call is Interrupted.
        const afterRestart = yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          const botTrace = yield* orch.getTaskTrace(botRunId);
          const crashedTrace = yield* orch.getTaskTrace(crashedRunId);
          const crashedTask = yield* orch.getTask(crashedRunId);
          yield* orch.deleteChatSession(chatId);
          yield* orch.removeBot(bot.id);
          return { botTrace, crashedTrace, crashedTask };
        }).pipe(Effect.provide(layer()));

        const remainingRows = yield* rawSql(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ readonly cnt: number }>`
              SELECT COUNT(*) AS cnt FROM task_tool_calls`;
            return rows[0]?.cnt ?? -1;
          }),
        );

        return { ...afterRestart, remainingRows, chatRunId };
      }),
    );

    expect(outcome.botTrace).toEqual([
      {
        toolCallId: "tc-1",
        name: "Read",
        input: { text: longInput.slice(0, MAX_TOOL_INPUT_CHARS), clipped: true },
        outcome: {
          _tag: "Succeeded",
          detail: { text: longResult.slice(0, MAX_TOOL_RESULT_CHARS), clipped: true },
        },
      },
      {
        toolCallId: "tc-2",
        name: "Bash",
        input: { text: JSON.stringify({ cmd: "bot work" }, null, 2), clipped: false },
        outcome: { _tag: "Failed", error: { text: "exit 1", clipped: false } },
      },
    ]);
    expect(outcome.crashedTrace).toEqual([
      {
        toolCallId: "tc-crashed",
        name: "Bash",
        input: { text: "sleep 999", clipped: false },
        outcome: { _tag: "Interrupted" },
      },
    ]);
    expect(outcome.crashedTask.toolCount).toBe(1);
    expect(outcome.remainingRows).toBe(0);
  });

  it("decodes legacy untagged WaitingApproval + ChatSession rows and fails pending questions on restart", async () => {
    const result = await runNode(
      Effect.gen(function* () {
        const dbPath = yield* scratchDb;
        const firstLayer = Orchestrator.layer.pipe(
          Layer.provide(OrchestratorStore.layerSqlite(dbPath)),
          Layer.provide(noopAdapter),
        );

        yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          yield* orch.registerProject(project);
          yield* orch.registerBot(bot);
        }).pipe(Effect.provide(firstLayer));

        // Seed a legacy ChatSession row (no grants / planApproved), a legacy untagged WaitingApproval row,
        // and a WaitingApproval row holding a Question request.
        yield* rawSql(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO chat_sessions ${sql.insert({
              id: "sess-legacy",
              project_id: project.id,
              data: JSON.stringify({
                id: "sess-legacy",
                projectId: project.id,
                owner: { _tag: "OneOff", title: "Legacy chat" },
                target: { _tag: "Claude", model: "claude-sonnet-5-6" },
                cwd: project.cwd,
                mode: "default",
                archived: false,
                createdAt: 1,
                updatedAt: 1,
              }),
              updated_at: 1,
            })}`;
            yield* sql`INSERT INTO tasks ${sql.insert({
              id: "task-legacy-appr",
              bot_id: bot.id,
              chat_session_id: null,
              data: JSON.stringify({
                id: "task-legacy-appr",
                owner: { _tag: "Bot", botId: bot.id },
                state: {
                  _tag: "WaitingApproval",
                  prompt: "Legacy approval",
                  approvals: [
                    {
                      id: "approval-legacy",
                      taskId: "task-legacy-appr",
                      owner: { _tag: "Bot", botId: bot.id },
                      toolName: "Bash",
                      input: { command: "ls" },
                    },
                  ],
                },
              }),
              updated_at: 1,
            })}`;
          }),
        );

        yield* Effect.gen(function* () {
          const store = yield* OrchestratorStore;
          const qTaskId = decodeTaskId("task-q-wait");
          yield* store.saveTask(
            TaskRecord.make({
              id: qTaskId,
              owner: { _tag: "Bot", botId: bot.id },
              state: {
                _tag: "WaitingApproval",
                prompt: "Ask user",
                approvals: [
                  PendingQuestionRequest.make({
                    id: ApprovalId.make("approval-q"),
                    taskId: qTaskId,
                    owner: { _tag: "Bot", botId: bot.id },
                    questions: [
                      QuestionItem.make({
                        id: decodeNonBlank("q1"),
                        question: decodeNonBlank("Pick one?"),
                        options: [QuestionOption.make({ label: decodeNonBlank("A") })],
                        multiSelect: false,
                        allowFreeText: false,
                      }),
                    ],
                  }),
                ],
              },
            }),
          );
          yield* store.saveChatSession(
            ChatSession.make({
              id: ChatSessionId.make("sess-with-grants"),
              projectId: project.id,
              owner: { _tag: "OneOff", title: "Granted" },
              target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
              cwd: project.cwd,
              mode: "default",
              setup: "full",
              grants: [ClaudeAcceptEditsGrant.make({})],
              planApproved: true,
              archived: false,
              createdAt: 2,
              updatedAt: 2,
            }),
          );
        }).pipe(Effect.provide(OrchestratorStore.layerSqlite(dbPath)));

        // Direct store snapshot verifies legacy decoding before Orchestrator marks WaitingApproval failed
        const rawSnapshot = yield* Effect.gen(function* () {
          const store = yield* OrchestratorStore;
          return yield* store.loadSnapshot();
        }).pipe(Effect.provide(OrchestratorStore.layerSqlite(dbPath)));

        // Restarting Orchestrator marks both pending tasks as Failed
        const restarted = yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          return {
            sessions: yield* orch.listChatSessions(),
            legacyTask: yield* orch.getTask(decodeTaskId("task-legacy-appr")),
            questionTask: yield* orch.getTask(decodeTaskId("task-q-wait")),
          };
        }).pipe(
          Effect.provide(
            Orchestrator.layer.pipe(
              Layer.provide(OrchestratorStore.layerSqlite(dbPath)),
              Layer.provide(noopAdapter),
            ),
          ),
        );

        return { rawSnapshot, restarted };
      }),
    );

    const legacyRawTask = result.rawSnapshot.tasks.find((t) => t.id === "task-legacy-appr");
    expect(legacyRawTask?.state._tag).toBe("WaitingApproval");
    if (legacyRawTask?.state._tag === "WaitingApproval") {
      expect(legacyRawTask.state.approvals[0]?._tag).toBe("Approval");
    }

    const legacySession = result.restarted.sessions.find((s) => s.id === "sess-legacy");
    expect(legacySession?.grants).toEqual([]);
    expect(legacySession?.planApproved).toBe(false);

    const grantedSession = result.restarted.sessions.find((s) => s.id === "sess-with-grants");
    expect(grantedSession?.grants).toEqual([ClaudeAcceptEditsGrant.make({})]);
    expect(grantedSession?.planApproved).toBe(true);

    expect(result.restarted.legacyTask.state._tag).toBe("Failed");
    expect(result.restarted.questionTask.state._tag).toBe("Failed");
  });
});
