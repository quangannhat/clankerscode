import * as Fs from "node:fs";
import * as Path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Context, Effect, Layer, Predicate, Schema } from "effect";
import { BotConfig, ProjectConfig, TaskRecord, WorkTask } from "./schema.ts";

export interface StoreSnapshot {
  readonly projects: ReadonlyArray<ProjectConfig>;
  readonly bots: ReadonlyArray<BotConfig>;
  readonly tasks: ReadonlyArray<TaskRecord>;
  readonly workTasks: ReadonlyArray<WorkTask>;
  readonly nextCounter: number;
  readonly nextWorkTaskCounter: number;
}

const ProjectJson = Schema.fromJsonString(ProjectConfig);
const BotJson = Schema.fromJsonString(BotConfig);
const TaskJson = Schema.fromJsonString(TaskRecord);
const WorkTaskJson = Schema.fromJsonString(WorkTask);

const encodeProject = Schema.encodeUnknownEffect(ProjectJson);
const decodeProject = Schema.decodeUnknownEffect(ProjectJson);
const encodeBot = Schema.encodeUnknownEffect(BotJson);
const decodeBot = Schema.decodeUnknownEffect(BotJson);
const encodeTask = Schema.encodeUnknownEffect(TaskJson);
const decodeTask = Schema.decodeUnknownEffect(TaskJson);
const encodeWorkTask = Schema.encodeUnknownEffect(WorkTaskJson);
const decodeWorkTask = Schema.decodeUnknownEffect(WorkTaskJson);

const RowSchema = Schema.Struct({
  data: Schema.String,
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(RowSchema));

const extractMaxNumber = (ids: ReadonlyArray<string>, prefix: string): number => {
  const re = new RegExp(`^${prefix}(\\d+)$`);
  return ids.reduce((max, id) => {
    const match = re.exec(id);
    if (Predicate.isNull(match)) return max;
    const parsed = Number.parseInt(match[1] ?? "0", 10);
    return Number.isFinite(parsed) && parsed > max ? parsed : max;
  }, 0);
};

/**
 * Persistence seam for `Orchestrator`.
 * Use `OrchestratorStore.layerSqlite(path)` for durable local SQLite storage
 * or `OrchestratorStore.layerMemory` for ephemeral in-memory tests.
 */
export class OrchestratorStore extends Context.Service<
  OrchestratorStore,
  {
    readonly loadSnapshot: () => Effect.Effect<StoreSnapshot>;
    readonly saveProject: (project: ProjectConfig) => Effect.Effect<void>;
    readonly saveBot: (bot: BotConfig) => Effect.Effect<void>;
    readonly saveTask: (task: TaskRecord) => Effect.Effect<void>;
    readonly saveWorkTask: (workTask: WorkTask) => Effect.Effect<void>;
  }
>()("clankerscode/orchestrator/OrchestratorStore") {
  static readonly layerMemory: Layer.Layer<OrchestratorStore> = Layer.succeed(
    OrchestratorStore,
    OrchestratorStore.of({
      loadSnapshot: () =>
        Effect.succeed({
          projects: [],
          bots: [],
          tasks: [],
          workTasks: [],
          nextCounter: 0,
          nextWorkTaskCounter: 0,
        }),
      saveProject: () => Effect.void,
      saveBot: () => Effect.void,
      saveTask: () => Effect.void,
      saveWorkTask: () => Effect.void,
    }),
  );

  static readonly layerSqlite = (dbPath: string): Layer.Layer<OrchestratorStore> =>
    Layer.effect(
      OrchestratorStore,
      Effect.gen(function* () {
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => {
            if (dbPath !== ":memory:") {
              Fs.mkdirSync(Path.dirname(dbPath), { recursive: true });
            }
            const instance = new DatabaseSync(dbPath);
            instance.exec(`
              PRAGMA journal_mode = WAL;
              PRAGMA busy_timeout = 5000;
              PRAGMA foreign_keys = ON;
              CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                data TEXT NOT NULL,
                created_at INTEGER NOT NULL
              );
              CREATE TABLE IF NOT EXISTS bots (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES projects(id),
                data TEXT NOT NULL,
                created_at INTEGER NOT NULL
              );
              CREATE TABLE IF NOT EXISTS tasks (
                id TEXT PRIMARY KEY,
                bot_id TEXT NOT NULL REFERENCES bots(id),
                data TEXT NOT NULL,
                updated_at INTEGER NOT NULL
              );
              CREATE TABLE IF NOT EXISTS work_tasks (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES projects(id),
                data TEXT NOT NULL,
                updated_at INTEGER NOT NULL
              );
            `);
            return instance;
          }),
          (instance) =>
            Effect.sync(() => {
              instance.close();
            }),
        );

        const upsertProjectStmt = db.prepare(
          `INSERT INTO projects (id, data, created_at) VALUES (?1, ?2, ?3)
           ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
        );
        const upsertBotStmt = db.prepare(
          `INSERT INTO bots (id, project_id, data, created_at) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, data = excluded.data`,
        );
        const upsertTaskStmt = db.prepare(
          `INSERT INTO tasks (id, bot_id, data, updated_at) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(id) DO UPDATE SET bot_id = excluded.bot_id, data = excluded.data, updated_at = excluded.updated_at`,
        );
        const upsertWorkTaskStmt = db.prepare(
          `INSERT INTO work_tasks (id, project_id, data, updated_at) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, data = excluded.data, updated_at = excluded.updated_at`,
        );
        const selectProjectsStmt = db.prepare(`SELECT data FROM projects ORDER BY created_at ASC`);
        const selectBotsStmt = db.prepare(`SELECT data FROM bots ORDER BY created_at ASC`);
        const selectTasksStmt = db.prepare(`SELECT data FROM tasks ORDER BY rowid ASC`);
        const selectWorkTasksStmt = db.prepare(`SELECT data FROM work_tasks ORDER BY rowid ASC`);

        const loadSnapshot = Effect.fn("OrchestratorStore.sqlite.loadSnapshot")(function* () {
          const projectRows = yield* decodeRows(selectProjectsStmt.all()).pipe(Effect.orDie);
          const botRows = yield* decodeRows(selectBotsStmt.all()).pipe(Effect.orDie);
          const taskRows = yield* decodeRows(selectTasksStmt.all()).pipe(Effect.orDie);
          const workTaskRows = yield* decodeRows(selectWorkTasksStmt.all()).pipe(Effect.orDie);

          const projects = yield* Effect.forEach(projectRows, (r) =>
            decodeProject(r.data).pipe(Effect.orDie),
          );
          const bots = yield* Effect.forEach(botRows, (r) => decodeBot(r.data).pipe(Effect.orDie));
          const tasks = yield* Effect.forEach(taskRows, (r) =>
            decodeTask(r.data).pipe(Effect.orDie),
          );
          const workTasks = yield* Effect.forEach(workTaskRows, (r) =>
            decodeWorkTask(r.data).pipe(Effect.orDie),
          );

          return {
            projects,
            bots,
            tasks,
            workTasks,
            nextCounter: extractMaxNumber(
              tasks.map((t) => t.id),
              "task-",
            ),
            nextWorkTaskCounter: extractMaxNumber(
              workTasks.map((w) => w.id),
              "wt-",
            ),
          };
        });

        const saveProject = Effect.fn("OrchestratorStore.sqlite.saveProject")(function* (
          project: ProjectConfig,
        ) {
          const json = yield* encodeProject(project).pipe(Effect.orDie);
          yield* Effect.sync(() => {
            upsertProjectStmt.run(project.id, json, Date.now());
          });
        });

        const saveBot = Effect.fn("OrchestratorStore.sqlite.saveBot")(function* (bot: BotConfig) {
          const json = yield* encodeBot(bot).pipe(Effect.orDie);
          yield* Effect.sync(() => {
            upsertBotStmt.run(bot.id, bot.projectId, json, Date.now());
          });
        });

        const saveTask = Effect.fn("OrchestratorStore.sqlite.saveTask")(function* (
          task: TaskRecord,
        ) {
          const json = yield* encodeTask(task).pipe(Effect.orDie);
          yield* Effect.sync(() => {
            upsertTaskStmt.run(task.id, task.state.assignedBotId, json, Date.now());
          });
        });

        const saveWorkTask = Effect.fn("OrchestratorStore.sqlite.saveWorkTask")(function* (
          workTask: WorkTask,
        ) {
          const json = yield* encodeWorkTask(workTask).pipe(Effect.orDie);
          yield* Effect.sync(() => {
            upsertWorkTaskStmt.run(workTask.id, workTask.projectId, json, workTask.updatedAt);
          });
        });

        return OrchestratorStore.of({
          loadSnapshot,
          saveProject,
          saveBot,
          saveTask,
          saveWorkTask,
        });
      }),
    );
}
