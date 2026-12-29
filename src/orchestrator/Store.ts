import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Ref,
  Schema,
} from "effect";
import { SqlClient, type SqlError } from "effect/sql";
import { NonBlankString, PermissionMode, type ToolCallId } from "../harness/schema.ts";
import { STARTER_ROLES } from "./roles.ts";
import {
  BotConfig,
  type BotId,
  BotOwnRole,
  BotRole,
  BotSharedRole,
  ChatSession,
  type ChatSessionId,
  ProjectConfig,
  Role,
  type RoleId,
  type TaskId,
  TaskRecord,
  ToolCallInterrupted,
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

const ProjectJson = Schema.fromJsonString(ProjectConfig);
const BotJson = Schema.fromJsonString(BotConfig);
const ChatSessionJson = Schema.fromJsonString(ChatSession);
const TaskJson = Schema.fromJsonString(TaskRecord);
const ToolCallTraceJson = Schema.fromJsonString(ToolCallTrace);
const WorkTaskJson = Schema.fromJsonString(WorkTask);
const RoleJson = Schema.fromJsonString(Role);

const encodeProject = Schema.encodeUnknownEffect(ProjectJson);
const decodeProject = Schema.decodeUnknownEffect(ProjectJson);
const encodeBot = Schema.encodeUnknownEffect(BotJson);
const decodeBot = Schema.decodeUnknownEffect(BotJson);
const encodeChatSession = Schema.encodeUnknownEffect(ChatSessionJson);
const decodeChatSession = Schema.decodeUnknownEffect(ChatSessionJson);
const encodeTask = Schema.encodeUnknownEffect(TaskJson);
const decodeTask = Schema.decodeUnknownEffect(TaskJson);
const encodeToolCallTrace = Schema.encodeUnknownEffect(ToolCallTraceJson);
const decodeToolCallTrace = Schema.decodeUnknownEffect(ToolCallTraceJson);
const encodeWorkTask = Schema.encodeUnknownEffect(WorkTaskJson);
const decodeWorkTask = Schema.decodeUnknownEffect(WorkTaskJson);
const encodeRole = Schema.encodeUnknownEffect(RoleJson);
const decodeRole = Schema.decodeUnknownEffect(RoleJson);

/** How bots were stored before roles were shared: settings on each bot. */
/** Each old setting is read on its own, so one bad field can't reset the others. */
const LegacyBotRow = Schema.fromJsonString(
  Schema.Struct({
    mode: Schema.optionalKey(Schema.Unknown),
    systemPrompt: Schema.optionalKey(Schema.Unknown),
  }),
);
const decodeLegacyBotRow = Schema.decodeUnknownEffect(LegacyBotRow);
const decodeLegacyMode = Schema.decodeUnknownOption(PermissionMode);
const decodeLegacyPrompt = Schema.decodeUnknownOption(NonBlankString);
const encodeBotRole = Schema.encodeUnknownEffect(Schema.fromJsonString(BotRole));

const RowSchema = Schema.Struct({
  data: Schema.String,
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(RowSchema));
const decodeTaskDataRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ task_id: Schema.String, data: Schema.String })),
);
const decodeCountRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ count: Schema.Int })),
);
const decodeCounterRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ prefix: Schema.String, value: Schema.Finite })),
);

const JsonObjectSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownOption(JsonObjectSchema);
const encodeJsonObject = Schema.encodeUnknownOption(JsonObjectSchema);

const LegacyTaskMigrationRow = Schema.Struct({
  id: Schema.String,
  bot_id: Schema.NullOr(Schema.String),
  data: Schema.String,
  updated_at: Schema.Finite,
});
const decodeLegacyTaskMigrationRows = Schema.decodeUnknownEffect(
  Schema.Array(LegacyTaskMigrationRow),
);

const TaskRewriteMigrationRow = Schema.Struct({
  id: Schema.String,
  bot_id: Schema.NullOr(Schema.String),
  data: Schema.String,
});
const decodeTaskRewriteMigrationRows = Schema.decodeUnknownEffect(
  Schema.Array(TaskRewriteMigrationRow),
);

const BotMigrationRow = Schema.Struct({
  id: Schema.String,
  data: Schema.String,
});
const decodeBotMigrationRows = Schema.decodeUnknownEffect(Schema.Array(BotMigrationRow));

/**
 * Idempotently rewrites pre-`TaskOwner` / pre-`ApprovalOwner` task JSON rows:
 * - moves `state.assignedBotId` to top-level `owner: { _tag: "Bot", botId }`
 * - rewrites `WaitingApproval.approvals[].botId` to `owner: { _tag: "Bot", botId }`
 */
const rewriteLegacyTaskData = (raw: string, botIdCol: string | null): string => {
  const parsedOpt = decodeJsonObject(raw);
  if (Option.isNone(parsedOpt)) return raw;
  const parsed = parsedOpt.value;
  if (!Predicate.isObject(parsed.state)) return raw;
  const { assignedBotId, ...stateRest } = parsed.state;
  let nextState: Record<string, unknown> = stateRest;
  if (stateRest._tag === "WaitingApproval" && Array.isArray(stateRest.approvals)) {
    const rewritten = stateRest.approvals.map((item: unknown) => {
      if (
        Predicate.isObject(item) &&
        Predicate.isUndefined(item.owner) &&
        Predicate.isString(item.botId)
      ) {
        const { botId, ...rest } = item;
        return { ...rest, owner: { _tag: "Bot", botId } };
      }
      return item;
    });
    nextState = { ...stateRest, approvals: rewritten };
  }
  const { chatSessionId, ...parsedRest } = parsed;
  let owner = parsed.owner;
  if (Predicate.isUndefined(owner)) {
    const botId = Predicate.isString(assignedBotId) ? assignedBotId : botIdCol;
    if (Predicate.isString(botId)) {
      owner = Predicate.isString(chatSessionId)
        ? { _tag: "Bot", botId, chatSessionId }
        : { _tag: "Bot", botId };
    } else if (Predicate.isString(chatSessionId)) {
      owner = { _tag: "OneOff", chatSessionId };
    }
  }
  return Option.getOrElse(
    encodeJsonObject({
      ...parsedRest,
      owner,
      state: nextState,
    }),
    () => raw,
  );
};

/**
 * Migrations run once each, in order. The first adopts databases created before
 * migrations existed, hence `IF NOT EXISTS`.
 */
const Migrations = SqliteMigrator.layer({
  loader: SqliteMigrator.fromRecord({
    "0001_create_tables": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`;
      yield* sql`CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`;
      yield* sql`CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL REFERENCES bots(id),
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`;
      yield* sql`CREATE TABLE IF NOT EXISTS work_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`;
    }),
    // A local copy of the Jira projects linked to clankerscode projects (see JiraMirror).
    "0002_jira_copy": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE jira_links (
        project_id TEXT NOT NULL,
        jira_project TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('linked', 'dismissed')),
        PRIMARY KEY (project_id, jira_project)
      )`;
      yield* sql`CREATE TABLE jira_issues (
        key TEXT PRIMARY KEY,
        jira_project TEXT NOT NULL,
        data TEXT NOT NULL,
        status TEXT NOT NULL,
        status_category TEXT NOT NULL,
        assignee_id TEXT,
        search_text TEXT NOT NULL,
        rank INTEGER NOT NULL
      )`;
      yield* sql`CREATE INDEX jira_issues_by_project ON jira_issues (jira_project, rank DESC)`;
      yield* sql`CREATE TABLE jira_sync (
        jira_project TEXT PRIMARY KEY,
        synced_at INTEGER NOT NULL,
        full_synced_at INTEGER NOT NULL,
        issue_count INTEGER NOT NULL
      )`;
      yield* sql`CREATE TABLE jira_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`;
    }),
    // First-class sessions (one-off and bot/work-task scoped), nullable bot_id on tasks,
    // and legacy WaitingApproval approvals rewritten from `botId` to `owner: { _tag: "Bot", botId }`.
    "0003_chat_sessions": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE chat_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`;
      yield* sql`ALTER TABLE tasks RENAME TO tasks_legacy`;
      yield* sql`CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        bot_id TEXT REFERENCES bots(id),
        chat_session_id TEXT REFERENCES chat_sessions(id),
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`;
      const legacyRows =
        yield* sql`SELECT id, bot_id, data, updated_at FROM tasks_legacy ORDER BY rowid ASC`.pipe(
          Effect.flatMap(decodeLegacyTaskMigrationRows),
        );
      for (const row of legacyRows) {
        const data = rewriteLegacyTaskData(row.data, row.bot_id);
        yield* sql`INSERT INTO tasks (id, bot_id, chat_session_id, data, updated_at)
          VALUES (${row.id}, ${row.bot_id}, NULL, ${data}, ${row.updated_at})`;
      }
      yield* sql`DROP TABLE tasks_legacy`;
    }),
    // Personal scheduled routines (pause state + execution history; logic lives in local/routines/*.ts).
    "0004_routines": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE routine_state (
        routine_id TEXT PRIMARY KEY,
        paused INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      )`;
      yield* sql`CREATE TABLE routine_runs (
        id TEXT PRIMARY KEY,
        routine_id TEXT NOT NULL,
        data TEXT NOT NULL,
        started_at INTEGER NOT NULL
      )`;
      yield* sql`CREATE INDEX routine_runs_by_routine ON routine_runs (routine_id, started_at DESC)`;
    }),
    // Idempotent rewrite for databases where 0003 ran before TaskOwner/ApprovalOwner existed.
    "0005_rewrite_legacy_tasks": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql`SELECT id, bot_id, data FROM tasks ORDER BY rowid ASC`.pipe(
        Effect.flatMap(decodeTaskRewriteMigrationRows),
      );
      for (const row of rows) {
        const rewritten = rewriteLegacyTaskData(row.data, row.bot_id);
        if (rewritten !== row.data) {
          yield* sql`UPDATE tasks SET data = ${rewritten} WHERE id = ${row.id}`;
        }
      }
    }),
    // Roles shared across projects, starting with the built-in ones. A bot made
    // from a preset (its prompt and mode match a starter role) takes that role.
    // Any other keeps its settings as its own; a setting that can't be read gets
    // its default.
    "0006_roles": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE roles (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`;
      yield* Effect.forEach(STARTER_ROLES, (role, index) =>
        Effect.gen(function* () {
          const json = yield* encodeRole(role);
          yield* sql`INSERT INTO roles (id, data, created_at) VALUES (${role.id}, ${json}, ${index})`;
        }),
      );
      const bots = yield* sql`SELECT id, data FROM bots`.pipe(
        Effect.flatMap(decodeBotMigrationRows),
      );
      yield* Effect.forEach(bots, (bot) =>
        Effect.gen(function* () {
          const row = yield* decodeLegacyBotRow(bot.data).pipe(
            Effect.orElseSucceed((): typeof LegacyBotRow.Type => ({})),
          );
          const legacy = {
            mode: Option.getOrElse(decodeLegacyMode(row.mode), () => "default" as const),
            systemPrompt: Option.getOrUndefined(decodeLegacyPrompt(row.systemPrompt)),
          };
          const starter = STARTER_ROLES.find(
            (role) => role.systemPrompt === legacy.systemPrompt && role.mode === legacy.mode,
          );
          const own = { mode: legacy.mode, workerSetup: "slim" as const };
          const role: BotRole = Predicate.isNotUndefined(starter)
            ? BotSharedRole.make({ roleId: starter.id })
            : Predicate.isUndefined(legacy.systemPrompt)
              ? BotOwnRole.make(own)
              : BotOwnRole.make({ ...own, systemPrompt: legacy.systemPrompt });
          const roleJson = yield* encodeBotRole(role);
          yield* sql`UPDATE bots SET data = json_set(
              json_remove(data, '$.mode', '$.systemPrompt', '$.sessionScope'),
              '$.role', json(${roleJson})
            ) WHERE id = ${bot.id}`;
        }),
      );
    }),
    // Update stored bots and chat sessions from retired 4.x / carbon / hydrogen model IDs
    // to the current catalog (claude-sonnet-5-6, claude-opus-5-6, gemini-4-neon, gemini-helium).
    "0007_model_catalog": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rewriteModels = (table: "bots" | "chat_sessions") =>
        Effect.gen(function* () {
          const tbl = sql(table);
          yield* sql`UPDATE ${tbl}
            SET data = json_set(data, '$.target.model', 'claude-opus-5-6')
            WHERE json_extract(data, '$.target._tag') = 'Claude'
              AND json_extract(data, '$.target.model') = 'claude-opus-4-6'`;
          yield* sql`UPDATE ${tbl}
            SET data = json_set(data, '$.target.model', 'claude-sonnet-5-6')
            WHERE json_extract(data, '$.target._tag') = 'Claude'
              AND json_extract(data, '$.target.model') NOT IN ('claude-sonnet-5-6', 'claude-opus-5-6')`;
          yield* sql`UPDATE ${tbl}
            SET data = json_set(data, '$.target.model', 'gemini-helium')
            WHERE json_extract(data, '$.target._tag') = 'Gemini'
              AND json_extract(data, '$.target.model') IN ('gemini-4-carbon', 'gemini-4-hydrogen')`;
          yield* sql`UPDATE ${tbl}
            SET data = json_set(data, '$.target.model', 'gemini-4-neon')
            WHERE json_extract(data, '$.target._tag') = 'Gemini'
              AND json_extract(data, '$.target.model') NOT IN ('gemini-4-neon', 'gemini-helium')`;
        });
      yield* rewriteModels("bots");
      yield* rewriteModels("chat_sessions");
    }),
    // The highest run and session numbers handed out, kept when their rows are
    // deleted, so a new run or chat never takes a deleted one's id.
    "0008_id_counters": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE id_counters (
        prefix TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      )`;
    }),
    // Per-run tool call trace stored apart from tasks so ListTasks stays light.
    "0009_task_tool_calls": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE task_tool_calls (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        tool_call_id TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (task_id, tool_call_id)
      )`;
      yield* sql`CREATE INDEX task_tool_calls_by_task ON task_tool_calls (task_id, seq ASC)`;
    }),
  }),
});

/** Per-connection settings the client doesn't already set (it enables WAL and a busy timeout). */
const SqlitePragmas = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
  }),
);

const ensureParentDirectory = (filename: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      if (filename === ":memory:") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.dirname(filename), { recursive: true });
    }),
  );

/**
 * The app's SQLite database (a file, or `":memory:"`), migrated on open. Build it
 * once and share it: every service that persists reads the same `SqlClient`.
 * Needs a `FileSystem` and `Path` (e.g. `NodeServices.layer`) to create the folder.
 */
export const sqliteDatabase = (filename: string) =>
  Layer.mergeAll(Migrations, SqlitePragmas).pipe(
    Layer.provideMerge(SqliteClient.layer({ filename })),
    Layer.provide(ensureParentDirectory(filename)),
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
 * Use `OrchestratorStore.layerSqlite(path)` for durable local SQLite storage,
 * `OrchestratorStore.layerSql` over any other `SqlClient`, or
 * `OrchestratorStore.layerMemory` for ephemeral in-memory tests.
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
      copiedTasks: ReadonlyArray<{
        readonly task: TaskRecord;
        readonly traces: ReadonlyArray<ToolCallTrace>;
      }>,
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
    /** Marks every `Running` tool call on `taskId` as `Interrupted` and returns their ids. */
    readonly interruptRunningToolCalls: (
      taskId: TaskId,
    ) => Effect.Effect<ReadonlyArray<ToolCallId>>;
    /** On startup: marks every `Running` tool call across the store as `Interrupted`. */
    readonly interruptAllRunningToolCalls: () => Effect.Effect<void>;
    readonly saveWorkTask: (workTask: WorkTask) => Effect.Effect<void>;
  }
>()("clankerscode/orchestrator/OrchestratorStore") {
  static readonly layerMemory: Layer.Layer<OrchestratorStore> = Layer.effect(
    OrchestratorStore,
    Effect.gen(function* () {
      const tasksRef = yield* Ref.make<ReadonlyMap<TaskId, TaskRecord>>(new Map());
      const tracesRef = yield* Ref.make<
        ReadonlyMap<TaskId, ReadonlyArray<{ readonly seq: number; readonly trace: ToolCallTrace }>>
      >(new Map());

      return OrchestratorStore.of({
        loadSnapshot: () =>
          Effect.succeed({
            projects: [],
            roles: STARTER_ROLES,
            bots: [],
            chatSessions: [],
            tasks: [],
            workTasks: [],
            nextCounter: 0,
            nextWorkTaskCounter: 0,
            nextChatSessionCounter: 0,
            nextRoleCounter: 0,
          }),
        saveProject: () => Effect.void,
        saveBot: () => Effect.void,
        saveRole: () => Effect.void,
        deleteRole: () => Effect.void,
        saveChatSession: () => Effect.void,
        saveForkedChatSession: (_session, copiedTasks) =>
          Effect.gen(function* () {
            yield* Ref.update(tasksRef, (m) => {
              const next = new Map(m);
              for (const { task } of copiedTasks) {
                next.set(task.id, task);
              }
              return next;
            });
            yield* Ref.update(tracesRef, (m) => {
              const next = new Map(m);
              for (const { task, traces } of copiedTasks) {
                if (traces.length > 0) {
                  next.set(
                    task.id,
                    traces.map((trace, seq) => ({ seq, trace })),
                  );
                }
              }
              return next;
            });
          }),
        deleteBot: (botId, chatSessionIds) =>
          Effect.gen(function* () {
            const sessions = new Set(chatSessionIds);
            const removed = yield* Ref.modify(tasksRef, (m) => {
              const dropped: Array<TaskId> = [];
              const next = new Map(m);
              for (const [id, task] of m) {
                const matchesBot = task.owner._tag === "Bot" && task.owner.botId === botId;
                const matchesSession =
                  Predicate.isNotUndefined(task.owner.chatSessionId) &&
                  sessions.has(task.owner.chatSessionId);
                if (matchesBot || matchesSession) {
                  dropped.push(id);
                  next.delete(id);
                }
              }
              return [dropped, next] as const;
            });
            yield* Ref.update(tracesRef, (m) => {
              const next = new Map(m);
              for (const id of removed) next.delete(id);
              return next;
            });
          }),
        deleteChatSession: (chatSessionId) =>
          Effect.gen(function* () {
            const removed = yield* Ref.modify(tasksRef, (m) => {
              const dropped: Array<TaskId> = [];
              const next = new Map(m);
              for (const [id, task] of m) {
                if (task.owner.chatSessionId === chatSessionId) {
                  dropped.push(id);
                  next.delete(id);
                }
              }
              return [dropped, next] as const;
            });
            yield* Ref.update(tracesRef, (m) => {
              const next = new Map(m);
              for (const id of removed) next.delete(id);
              return next;
            });
          }),
        saveTask: (task) =>
          Ref.update(tasksRef, (m) => {
            const next = new Map(m);
            next.set(task.id, task);
            return next;
          }),
        saveToolCall: (taskId, seq, trace) =>
          Ref.update(tracesRef, (m) => {
            const existing = m.get(taskId) ?? [];
            const idx = existing.findIndex((item) => item.trace.toolCallId === trace.toolCallId);
            const updated =
              idx === -1
                ? [...existing, { seq, trace }].sort((a, b) => a.seq - b.seq)
                : existing.map((item, i) => (i === idx ? { seq: item.seq, trace } : item));
            const next = new Map(m);
            next.set(taskId, updated);
            return next;
          }),
        loadTaskTrace: (taskId) =>
          Ref.get(tracesRef).pipe(
            Effect.map((m) => (m.get(taskId) ?? []).map((item) => item.trace)),
          ),
        countTaskTrace: (taskId) =>
          Ref.get(tracesRef).pipe(Effect.map((m) => (m.get(taskId) ?? []).length)),
        interruptRunningToolCalls: (taskId) =>
          Ref.modify(tracesRef, (m) => {
            const interruptedIds: Array<ToolCallId> = [];
            const existing = m.get(taskId);
            if (Predicate.isUndefined(existing)) return [interruptedIds, m] as const;
            const updated = existing.map((item) => {
              if (item.trace.outcome._tag !== "Running") return item;
              interruptedIds.push(item.trace.toolCallId);
              return {
                seq: item.seq,
                trace: ToolCallTrace.make({
                  ...item.trace,
                  outcome: ToolCallInterrupted.make({}),
                }),
              };
            });
            if (interruptedIds.length === 0) return [interruptedIds, m] as const;
            const next = new Map(m);
            next.set(taskId, updated);
            return [interruptedIds, next] as const;
          }),
        interruptAllRunningToolCalls: () =>
          Ref.update(tracesRef, (m) => {
            const next = new Map<
              TaskId,
              ReadonlyArray<{ readonly seq: number; readonly trace: ToolCallTrace }>
            >();
            for (const [taskId, items] of m) {
              next.set(
                taskId,
                items.map((item) =>
                  item.trace.outcome._tag === "Running"
                    ? {
                        seq: item.seq,
                        trace: ToolCallTrace.make({
                          ...item.trace,
                          outcome: ToolCallInterrupted.make({}),
                        }),
                      }
                    : item,
                ),
              );
            }
            return next;
          }),
        saveWorkTask: () => Effect.void,
      });
    }),
  );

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

        const selectData = (query: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>) =>
          query.pipe(Effect.flatMap(decodeRows), Effect.orDie);

        const loadSnapshot = Effect.fn("OrchestratorStore.sql.loadSnapshot")(function* () {
          const projectRows = yield* selectData(
            sql`SELECT data FROM projects ORDER BY created_at ASC`,
          );
          const roleRows = yield* selectData(
            sql`SELECT data FROM roles ORDER BY created_at ASC, rowid ASC`,
          );
          const botRows = yield* selectData(sql`SELECT data FROM bots ORDER BY created_at ASC`);
          const sessionRows = yield* selectData(
            sql`SELECT data FROM chat_sessions ORDER BY rowid ASC`,
          );
          const taskRows = yield* selectData(sql`SELECT data FROM tasks ORDER BY rowid ASC`);
          const workTaskRows = yield* selectData(
            sql`SELECT data FROM work_tasks ORDER BY rowid ASC`,
          );
          const counterRows = yield* sql`SELECT prefix, value FROM id_counters`.pipe(
            Effect.flatMap(decodeCounterRows),
            Effect.orDie,
          );
          /** The next number for `prefix`: past every id in use and every one deleted. */
          const highest = (ids: ReadonlyArray<string>, prefix: string) =>
            Math.max(
              extractMaxNumber(ids, prefix),
              counterRows.find((r) => r.prefix === prefix)?.value ?? 0,
            );

          const projects = yield* Effect.forEach(projectRows, (r) =>
            decodeProject(r.data).pipe(Effect.orDie),
          );
          const roles = yield* Effect.forEach(roleRows, (r) =>
            decodeRole(r.data).pipe(Effect.orDie),
          );
          const bots = yield* Effect.forEach(botRows, (r) => decodeBot(r.data).pipe(Effect.orDie));
          const chatSessions = yield* Effect.forEach(sessionRows, (r) =>
            decodeChatSession(r.data).pipe(Effect.orDie),
          );
          const tasks = yield* Effect.forEach(taskRows, (r) =>
            decodeTask(r.data).pipe(Effect.orDie),
          );
          const workTasks = yield* Effect.forEach(workTaskRows, (r) =>
            decodeWorkTask(r.data).pipe(Effect.orDie),
          );

          return {
            projects,
            roles,
            bots,
            chatSessions,
            tasks,
            workTasks,
            nextCounter: highest(
              tasks.map((t) => t.id),
              "task-",
            ),
            nextWorkTaskCounter: extractMaxNumber(
              workTasks.map((w) => w.id),
              "wt-",
            ),
            nextChatSessionCounter: highest(
              chatSessions.map((s) => s.id),
              "sess-",
            ),
            nextRoleCounter: extractMaxNumber(
              roles.map((r) => r.id),
              "role-",
            ),
          };
        });

        const saveProject = Effect.fn("OrchestratorStore.sql.saveProject")(function* (
          project: ProjectConfig,
        ) {
          const json = yield* encodeProject(project).pipe(Effect.orDie);
          const now = yield* Clock.currentTimeMillis;
          yield* sql`INSERT INTO projects (id, data, created_at) VALUES (${project.id}, ${json}, ${now})
            ON CONFLICT(id) DO UPDATE SET data = excluded.data`.pipe(Effect.orDie);
        });

        const saveBot = Effect.fn("OrchestratorStore.sql.saveBot")(function* (bot: BotConfig) {
          const json = yield* encodeBot(bot).pipe(Effect.orDie);
          const now = yield* Clock.currentTimeMillis;
          yield* sql`INSERT INTO bots (id, project_id, data, created_at)
            VALUES (${bot.id}, ${bot.projectId}, ${json}, ${now})
            ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, data = excluded.data`.pipe(
            Effect.orDie,
          );
        });

        const saveRole = Effect.fn("OrchestratorStore.sql.saveRole")(function* (role: Role) {
          const json = yield* encodeRole(role).pipe(Effect.orDie);
          const now = yield* Clock.currentTimeMillis;
          yield* sql`INSERT INTO roles (id, data, created_at) VALUES (${role.id}, ${json}, ${now})
            ON CONFLICT(id) DO UPDATE SET data = excluded.data`.pipe(Effect.orDie);
        });

        const deleteRole = Effect.fn("OrchestratorStore.sql.deleteRole")(function* (
          roleId: RoleId,
        ) {
          yield* sql`DELETE FROM roles WHERE id = ${roleId}`.pipe(Effect.orDie);
        });

        const saveChatSession = Effect.fn("OrchestratorStore.sql.saveChatSession")(function* (
          session: ChatSession,
        ) {
          const json = yield* encodeChatSession(session).pipe(Effect.orDie);
          yield* sql`INSERT INTO chat_sessions (id, project_id, data, updated_at)
            VALUES (${session.id}, ${session.projectId}, ${json}, ${session.updatedAt})
            ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, data = excluded.data,
              updated_at = excluded.updated_at`.pipe(Effect.orDie);
        });

        const saveForkedChatSession = Effect.fn("OrchestratorStore.sql.saveForkedChatSession")(
          function* (
            session: ChatSession,
            copiedTasks: ReadonlyArray<{
              readonly task: TaskRecord;
              readonly traces: ReadonlyArray<ToolCallTrace>;
            }>,
          ) {
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const sessionJson = yield* encodeChatSession(session);
                  yield* sql`INSERT INTO chat_sessions (id, project_id, data, updated_at)
                    VALUES (${session.id}, ${session.projectId}, ${sessionJson}, ${session.updatedAt})`;
                  const now = yield* Clock.currentTimeMillis;
                  for (const { task, traces } of copiedTasks) {
                    const taskJson = yield* encodeTask(task);
                    const botId = task.owner._tag === "Bot" ? task.owner.botId : null;
                    const chatSessionId = task.owner.chatSessionId ?? null;
                    yield* sql`INSERT INTO tasks (id, bot_id, chat_session_id, data, updated_at)
                      VALUES (${task.id}, ${botId}, ${chatSessionId}, ${taskJson}, ${now})`;
                    for (const [seq, trace] of traces.entries()) {
                      const traceJson = yield* encodeToolCallTrace(trace);
                      yield* sql`INSERT INTO task_tool_calls (task_id, seq, tool_call_id, data)
                        VALUES (${task.id}, ${seq}, ${trace.toolCallId}, ${traceJson})`;
                    }
                  }
                }),
              )
              .pipe(Effect.orDie);
          },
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

        // Traces and runs first: they point at the sessions and the bot.
        const deleteBot = Effect.fn("OrchestratorStore.sql.deleteBot")(function* (
          botId: BotId,
          chatSessionIds: ReadonlyArray<ChatSessionId>,
        ) {
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* keepIdCounters;
                yield* sql`DELETE FROM task_tool_calls WHERE task_id IN (SELECT id FROM tasks WHERE bot_id = ${botId})`;
                yield* sql`DELETE FROM tasks WHERE bot_id = ${botId}`;
                yield* Effect.forEach(chatSessionIds, (id) =>
                  Effect.gen(function* () {
                    yield* sql`DELETE FROM task_tool_calls WHERE task_id IN (SELECT id FROM tasks WHERE chat_session_id = ${id})`;
                    yield* sql`DELETE FROM tasks WHERE chat_session_id = ${id}`;
                    yield* sql`DELETE FROM chat_sessions WHERE id = ${id}`;
                  }),
                );
                yield* sql`DELETE FROM bots WHERE id = ${botId}`;
              }),
            )
            .pipe(Effect.orDie);
        });

        const deleteChatSession = Effect.fn("OrchestratorStore.sql.deleteChatSession")(function* (
          chatSessionId: ChatSessionId,
        ) {
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* keepIdCounters;
                yield* sql`DELETE FROM task_tool_calls WHERE task_id IN (SELECT id FROM tasks WHERE chat_session_id = ${chatSessionId})`;
                yield* sql`DELETE FROM tasks WHERE chat_session_id = ${chatSessionId}`;
                yield* sql`DELETE FROM chat_sessions WHERE id = ${chatSessionId}`;
              }),
            )
            .pipe(Effect.orDie);
        });

        const saveTask = Effect.fn("OrchestratorStore.sql.saveTask")(function* (task: TaskRecord) {
          const json = yield* encodeTask(task).pipe(Effect.orDie);
          const now = yield* Clock.currentTimeMillis;
          const botId = task.owner._tag === "Bot" ? task.owner.botId : null;
          const chatSessionId = task.owner.chatSessionId ?? null;
          yield* sql`INSERT INTO tasks (id, bot_id, chat_session_id, data, updated_at)
            VALUES (${task.id}, ${botId}, ${chatSessionId}, ${json}, ${now})
            ON CONFLICT(id) DO UPDATE SET bot_id = excluded.bot_id,
              chat_session_id = excluded.chat_session_id,
              data = excluded.data,
              updated_at = excluded.updated_at`.pipe(Effect.orDie);
        });

        const saveToolCall = Effect.fn("OrchestratorStore.sql.saveToolCall")(function* (
          taskId: TaskId,
          seq: number,
          trace: ToolCallTrace,
        ) {
          const json = yield* encodeToolCallTrace(trace).pipe(Effect.orDie);
          yield* sql`INSERT INTO task_tool_calls (task_id, seq, tool_call_id, data)
            VALUES (${taskId}, ${seq}, ${trace.toolCallId}, ${json})
            ON CONFLICT(task_id, tool_call_id) DO UPDATE SET data = excluded.data`.pipe(
            Effect.orDie,
          );
        });

        const loadTaskTrace = Effect.fn("OrchestratorStore.sql.loadTaskTrace")(function* (
          taskId: TaskId,
        ) {
          const rows = yield* selectData(
            sql`SELECT data FROM task_tool_calls WHERE task_id = ${taskId} ORDER BY seq ASC`,
          );
          return yield* Effect.forEach(rows, (r) => decodeToolCallTrace(r.data).pipe(Effect.orDie));
        });

        const countTaskTrace = Effect.fn("OrchestratorStore.sql.countTaskTrace")(function* (
          taskId: TaskId,
        ) {
          const rows = yield* sql`SELECT COUNT(*) AS count FROM task_tool_calls
            WHERE task_id = ${taskId}`.pipe(Effect.flatMap(decodeCountRows), Effect.orDie);
          return rows[0]?.count ?? 0;
        });

        const interruptRunningToolCalls = Effect.fn(
          "OrchestratorStore.sql.interruptRunningToolCalls",
        )(function* (taskId: TaskId) {
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const rows = yield* selectData(
                  sql`SELECT data FROM task_tool_calls
                    WHERE task_id = ${taskId}
                      AND json_extract(data, '$.outcome._tag') = 'Running'
                    ORDER BY seq ASC`,
                );
                const interruptedIds: Array<ToolCallId> = [];
                for (const row of rows) {
                  const trace = yield* decodeToolCallTrace(row.data);
                  const updated = ToolCallTrace.make({
                    ...trace,
                    outcome: ToolCallInterrupted.make({}),
                  });
                  const json = yield* encodeToolCallTrace(updated);
                  yield* sql`UPDATE task_tool_calls SET data = ${json}
                    WHERE task_id = ${taskId} AND tool_call_id = ${trace.toolCallId}`;
                  interruptedIds.push(trace.toolCallId);
                }
                return interruptedIds;
              }),
            )
            .pipe(Effect.orDie);
        });

        const interruptAllRunningToolCalls = Effect.fn(
          "OrchestratorStore.sql.interruptAllRunningToolCalls",
        )(function* () {
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const rows = yield* sql`SELECT task_id, data FROM task_tool_calls
                  WHERE json_extract(data, '$.outcome._tag') = 'Running'`.pipe(
                  Effect.flatMap(decodeTaskDataRows),
                );
                for (const row of rows) {
                  const trace = yield* decodeToolCallTrace(row.data);
                  const updated = ToolCallTrace.make({
                    ...trace,
                    outcome: ToolCallInterrupted.make({}),
                  });
                  const json = yield* encodeToolCallTrace(updated);
                  yield* sql`UPDATE task_tool_calls SET data = ${json}
                    WHERE task_id = ${row.task_id} AND tool_call_id = ${trace.toolCallId}`;
                }
              }),
            )
            .pipe(Effect.orDie);
        });

        const saveWorkTask = Effect.fn("OrchestratorStore.sql.saveWorkTask")(function* (
          workTask: WorkTask,
        ) {
          const json = yield* encodeWorkTask(workTask).pipe(Effect.orDie);
          yield* sql`INSERT INTO work_tasks (id, project_id, data, updated_at)
            VALUES (${workTask.id}, ${workTask.projectId}, ${json}, ${workTask.updatedAt})
            ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, data = excluded.data,
              updated_at = excluded.updated_at`.pipe(Effect.orDie);
        });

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
          interruptAllRunningToolCalls,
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
