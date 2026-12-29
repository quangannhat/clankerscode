import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Clock, Context, Effect, FileSystem, Layer, Path, Predicate, Schema } from "effect";
import { SqlClient, type SqlError } from "effect/sql";
import { ToolCallId } from "../harness/schema.ts";
import { migrations } from "./migrations.ts";
import {
  BotConfig,
  type BotId,
  ChatSession,
  type ChatSessionId,
  ProjectConfig,
  Role,
  type RoleId,
  type TaskId,
  TaskRecord,
  ToolCallTrace,
  WorkTask,
} from "./schema.ts";

export interface StoreSnapshot {
  readonly projects: ReadonlyArray<ProjectConfig>;
  /** Shared by every project, in the order they were made. */
  readonly roles: ReadonlyArray<Role>;
  readonly bots: ReadonlyArray<BotConfig>;
  readonly chatSessions: ReadonlyArray<ChatSession>;
  readonly tasks: ReadonlyArray<TaskRecord>;
  readonly workTasks: ReadonlyArray<WorkTask>;
  readonly nextCounter: number;
  readonly nextWorkTaskCounter: number;
  readonly nextChatSessionCounter: number;
  readonly nextRoleCounter: number;
}

export interface CopiedTask {
  readonly task: TaskRecord;
  readonly traces: ReadonlyArray<ToolCallTrace>;
}

const encodeProject = Schema.encodeEffect(Schema.fromJsonString(ProjectConfig));
const encodeBot = Schema.encodeEffect(Schema.fromJsonString(BotConfig));
const encodeChatSession = Schema.encodeEffect(Schema.fromJsonString(ChatSession));
const encodeTask = Schema.encodeEffect(Schema.fromJsonString(TaskRecord));
const encodeToolCallTrace = Schema.encodeEffect(Schema.fromJsonString(ToolCallTrace));
const encodeWorkTask = Schema.encodeEffect(Schema.fromJsonString(WorkTask));
const encodeRole = Schema.encodeEffect(Schema.fromJsonString(Role));

/** Rows that hold a whole record as JSON in `data`. */
const recordsIn = <A, I>(record: Schema.Codec<A, I>) => {
  const decode = Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ data: Schema.fromJsonString(record) })),
  );
  return (rows: Effect.Effect<unknown, SqlError.SqlError>): Effect.Effect<ReadonlyArray<A>> =>
    rows.pipe(
      Effect.flatMap(decode),
      Effect.map((decoded) => decoded.map((row) => row.data)),
      Effect.orDie,
    );
};
const decodeCountRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ count: Schema.Int })),
);
const decodeCounterRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ prefix: Schema.String, value: Schema.Finite })),
);
const decodeInterruptedRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ seq: Schema.Int, tool_call_id: ToolCallId })),
);

const createParentDirectory = Effect.fnUntraced(function* (filename: string) {
  if (filename === ":memory:") return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(filename), { recursive: true });
});

/**
 * The app's SQLite database (a file, or `":memory:"`), migrated on open. Build it
 * once and share it: every service that persists reads the same `SqlClient`.
 * Needs a `FileSystem` and `Path` (e.g. `NodeServices.layer`) to create the folder.
 */
export const sqliteDatabase = (filename: string) =>
  // After the migrations, so rows that older versions left are never refused.
  Layer.effectDiscard(
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA foreign_keys = ON`),
  ).pipe(
    // Made anew for each database: a shared layer is built once, leaving a second one without tables.
    Layer.provideMerge(SqliteMigrator.layer({ loader: migrations })),
    Layer.provideMerge(SqliteClient.layer({ filename })),
    Layer.provide(Layer.effectDiscard(createParentDirectory(filename))),
  );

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
 * Use `OrchestratorStore.layerSqlite(path)` for local SQLite storage, or `layerSql` over any
 * other `SqlClient` that enforces foreign keys, which deletes rely on.
 */
export class OrchestratorStore extends Context.Service<
  OrchestratorStore,
  {
    readonly loadSnapshot: () => Effect.Effect<StoreSnapshot>;
    readonly saveProject: (project: ProjectConfig) => Effect.Effect<void>;
    readonly saveBot: (bot: BotConfig) => Effect.Effect<void>;
    readonly saveRole: (role: Role) => Effect.Effect<void>;
    readonly deleteRole: (roleId: RoleId) => Effect.Effect<void>;
    readonly saveChatSession: (session: ChatSession) => Effect.Effect<void>;
    /** Atomically persists a forked chat session along with its copied turns and tool traces. */
    readonly saveForkedChatSession: (
      session: ChatSession,
      copiedTasks: ReadonlyArray<CopiedTask>,
    ) => Effect.Effect<void>;
    /** Removes a bot with its sessions and their runs. */
    readonly deleteBot: (
      botId: BotId,
      chatSessionIds: ReadonlyArray<ChatSessionId>,
    ) => Effect.Effect<void>;
    /** Removes a session with its runs. */
    readonly deleteChatSession: (chatSessionId: ChatSessionId) => Effect.Effect<void>;
    readonly saveTask: (task: TaskRecord) => Effect.Effect<void>;
    readonly saveToolCall: (
      taskId: TaskId,
      seq: number,
      trace: ToolCallTrace,
    ) => Effect.Effect<void>;
    readonly loadTaskTrace: (taskId: TaskId) => Effect.Effect<ReadonlyArray<ToolCallTrace>>;
    readonly countTaskTrace: (taskId: TaskId) => Effect.Effect<number>;
    /** Marks `Running` tool calls as `Interrupted`, on `taskId` or on every run, and returns their ids. */
    readonly interruptRunningToolCalls: (
      taskId?: TaskId,
    ) => Effect.Effect<ReadonlyArray<ToolCallId>>;
    readonly saveWorkTask: (workTask: WorkTask) => Effect.Effect<void>;
  }
>()("clankerscode/orchestrator/OrchestratorStore") {
  /**
   * The store over any Effect `SqlClient`; the schema comes from `migrations`.
   * Rows hold each record as schema-encoded JSON, so new optional fields need
   * no migration.
   */
  static readonly layerSql: Layer.Layer<OrchestratorStore, never, SqlClient.SqlClient> =
    Layer.effect(
      OrchestratorStore,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const loadSnapshot = Effect.fn("OrchestratorStore.loadSnapshot")(function* () {
          const projects = yield* recordsIn(ProjectConfig)(
            sql`SELECT data FROM projects ORDER BY created_at ASC`,
          );
          const roles = yield* recordsIn(Role)(
            sql`SELECT data FROM roles ORDER BY created_at ASC, rowid ASC`,
          );
          const bots = yield* recordsIn(BotConfig)(
            sql`SELECT data FROM bots ORDER BY created_at ASC`,
          );
          const chatSessions = yield* recordsIn(ChatSession)(
            sql`SELECT data FROM chat_sessions ORDER BY rowid ASC`,
          );
          const tasks = yield* recordsIn(TaskRecord)(
            sql`SELECT data FROM tasks ORDER BY rowid ASC`,
          );
          const workTasks = yield* recordsIn(WorkTask)(
            sql`SELECT data FROM work_tasks ORDER BY rowid ASC`,
          );
          const counters = yield* sql`SELECT prefix, value FROM id_counters`.pipe(
            Effect.flatMap(decodeCounterRows),
            Effect.orDie,
          );
          /** The highest number for `prefix`, counting every id in use and every one deleted. */
          const highest = (records: ReadonlyArray<{ readonly id: string }>, prefix: string) =>
            Math.max(
              extractMaxNumber(
                records.map((record) => record.id),
                prefix,
              ),
              counters.find((counter) => counter.prefix === prefix)?.value ?? 0,
            );
          return {
            projects,
            roles,
            bots,
            chatSessions,
            tasks,
            workTasks,
            nextCounter: highest(tasks, "task-"),
            nextWorkTaskCounter: highest(workTasks, "wt-"),
            nextChatSessionCounter: highest(chatSessions, "sess-"),
            nextRoleCounter: highest(roles, "role-"),
          };
        });

        /** Adds a row, or updates it, keeping when it was created. */
        const upsert = (
          table: string,
          row: Record<string, string | number | null> & { readonly id: string },
        ) =>
          sql`INSERT INTO ${sql(table)} ${sql.insert(row)}
            ON CONFLICT(id) DO UPDATE SET ${sql.update(row, ["id", "created_at"])}`;

        const saveProject = Effect.fn("OrchestratorStore.saveProject")(function* (
          project: ProjectConfig,
        ) {
          const data = yield* encodeProject(project);
          const created_at = yield* Clock.currentTimeMillis;
          yield* upsert("projects", { id: project.id, data, created_at });
        }, Effect.orDie);

        const saveBot = Effect.fn("OrchestratorStore.saveBot")(function* (bot: BotConfig) {
          const data = yield* encodeBot(bot);
          const created_at = yield* Clock.currentTimeMillis;
          yield* upsert("bots", { id: bot.id, project_id: bot.projectId, data, created_at });
        }, Effect.orDie);

        const saveRole = Effect.fn("OrchestratorStore.saveRole")(function* (role: Role) {
          const data = yield* encodeRole(role);
          const created_at = yield* Clock.currentTimeMillis;
          yield* upsert("roles", { id: role.id, data, created_at });
        }, Effect.orDie);

        const deleteRole = Effect.fn("OrchestratorStore.deleteRole")(function* (roleId: RoleId) {
          yield* sql`DELETE FROM roles WHERE id = ${roleId}`;
        }, Effect.orDie);

        const saveChatSession = Effect.fn("OrchestratorStore.saveChatSession")(function* (
          session: ChatSession,
        ) {
          const data = yield* encodeChatSession(session);
          const { id, projectId: project_id, updatedAt: updated_at } = session;
          yield* upsert("chat_sessions", { id, project_id, data, updated_at });
        }, Effect.orDie);

        const saveWorkTask = Effect.fn("OrchestratorStore.saveWorkTask")(function* (
          workTask: WorkTask,
        ) {
          const data = yield* encodeWorkTask(workTask);
          const { id, projectId: project_id, updatedAt: updated_at } = workTask;
          yield* upsert("work_tasks", { id, project_id, data, updated_at });
        }, Effect.orDie);

        const saveTask = Effect.fn("OrchestratorStore.saveTask")(function* (task: TaskRecord) {
          yield* upsert("tasks", {
            id: task.id,
            bot_id: task.owner._tag === "Bot" ? task.owner.botId : null,
            chat_session_id: task.owner.chatSessionId ?? null,
            data: yield* encodeTask(task),
            updated_at: yield* Clock.currentTimeMillis,
          });
        }, Effect.orDie);

        const saveToolCall = Effect.fn("OrchestratorStore.saveToolCall")(function* (
          taskId: TaskId,
          seq: number,
          trace: ToolCallTrace,
        ) {
          const data = yield* encodeToolCallTrace(trace);
          yield* sql`INSERT INTO task_tool_calls (task_id, seq, tool_call_id, data)
            VALUES (${taskId}, ${seq}, ${trace.toolCallId}, ${data})
            ON CONFLICT(task_id, tool_call_id) DO UPDATE SET data = excluded.data`;
        }, Effect.orDie);

        const saveForkedChatSession = Effect.fn("OrchestratorStore.saveForkedChatSession")(
          function* (session: ChatSession, copiedTasks: ReadonlyArray<CopiedTask>) {
            yield* saveChatSession(session);
            for (const { task, traces } of copiedTasks) {
              yield* saveTask(task);
              for (const [seq, trace] of traces.entries()) {
                yield* saveToolCall(task.id, seq, trace);
              }
            }
          },
          sql.withTransaction,
          Effect.orDie,
        );

        /** Notes the highest run and session numbers so far, before rows go. */
        const keepIdCounters = Effect.gen(function* () {
          yield* sql`INSERT INTO id_counters (prefix, value)
            SELECT 'task-', COALESCE(MAX(CAST(substr(id, 6) AS INTEGER)), 0)
              FROM tasks WHERE id GLOB 'task-[0-9]*'
            ON CONFLICT(prefix) DO UPDATE SET value = max(value, excluded.value)`;
          yield* sql`INSERT INTO id_counters (prefix, value)
            SELECT 'sess-', COALESCE(MAX(CAST(substr(id, 6) AS INTEGER)), 0)
              FROM chat_sessions WHERE id GLOB 'sess-[0-9]*'
            ON CONFLICT(prefix) DO UPDATE SET value = max(value, excluded.value)`;
        });

        // Runs first, as they point at the session and the bot. Their tool calls go with them.
        const removeChatSession = Effect.fnUntraced(function* (id: ChatSessionId) {
          yield* sql`DELETE FROM tasks WHERE chat_session_id = ${id}`;
          yield* sql`DELETE FROM chat_sessions WHERE id = ${id}`;
        });

        const deleteBot = Effect.fn("OrchestratorStore.deleteBot")(
          function* (botId: BotId, chatSessionIds: ReadonlyArray<ChatSessionId>) {
            yield* keepIdCounters;
            yield* sql`DELETE FROM tasks WHERE bot_id = ${botId}`;
            yield* Effect.forEach(chatSessionIds, removeChatSession);
            yield* sql`DELETE FROM bots WHERE id = ${botId}`;
          },
          sql.withTransaction,
          Effect.orDie,
        );

        const deleteChatSession = Effect.fn("OrchestratorStore.deleteChatSession")(
          function* (id: ChatSessionId) {
            yield* keepIdCounters;
            yield* removeChatSession(id);
          },
          sql.withTransaction,
          Effect.orDie,
        );

        const loadTaskTrace = (taskId: TaskId) =>
          recordsIn(ToolCallTrace)(
            sql`SELECT data FROM task_tool_calls WHERE task_id = ${taskId} ORDER BY seq ASC`,
          );

        const countTaskTrace = Effect.fn("OrchestratorStore.countTaskTrace")(function* (
          taskId: TaskId,
        ) {
          const rows = yield* sql`SELECT COUNT(*) AS count FROM task_tool_calls
            WHERE task_id = ${taskId}`.pipe(Effect.flatMap(decodeCountRows));
          return rows[0]?.count ?? 0;
        }, Effect.orDie);

        const interruptRunningToolCalls = Effect.fn("OrchestratorStore.interruptRunningToolCalls")(
          function* (taskId?: TaskId) {
            const isRunning = sql`json_extract(data, '$.outcome._tag') = 'Running'`;
            const rows = yield* sql`UPDATE task_tool_calls
              SET data = json_set(data, '$.outcome', json('{"_tag":"Interrupted"}'))
              WHERE ${Predicate.isUndefined(taskId) ? isRunning : sql.and([isRunning, sql`task_id = ${taskId}`])}
              RETURNING seq, tool_call_id`.pipe(Effect.flatMap(decodeInterruptedRows));
            return [...rows].sort((a, b) => a.seq - b.seq).map((row) => row.tool_call_id);
          },
          Effect.orDie,
        );

        return OrchestratorStore.of({
          loadSnapshot,
          saveProject,
          saveBot,
          saveRole,
          deleteRole,
          deleteBot,
          deleteChatSession,
          saveChatSession,
          saveForkedChatSession,
          saveTask,
          saveToolCall,
          loadTaskTrace,
          countTaskTrace,
          interruptRunningToolCalls,
          saveWorkTask,
        });
      }),
    );

  /**
   * Durable local storage in a SQLite file (or `":memory:"`), migrated on open.
   * Needs a `FileSystem` and `Path` (e.g. `NodeServices.layer`) to create the folder.
   */
  static readonly layerSqlite = (filename: string) =>
    OrchestratorStore.layerSql.pipe(Layer.provide(sqliteDatabase(filename)));
}
