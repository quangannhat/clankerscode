import { SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Option, Predicate, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { NonBlankString, PermissionMode } from "../harness/schema.ts";
import { STARTER_ROLES } from "./roles.ts";
import { BotOwnRole, BotRole, BotSharedRole, Role } from "./schema.ts";

const encodeRole = Schema.encodeEffect(Schema.fromJsonString(Role));

/**
 * How bots were stored before roles were shared: settings on each bot. Each old setting is
 * read on its own, so one bad field can't reset the others.
 */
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

const JsonObjectSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownOption(JsonObjectSchema);
const encodeJsonObject = Schema.encodeUnknownOption(JsonObjectSchema);

const decodeTaskRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      bot_id: Schema.NullOr(Schema.String),
      data: Schema.String,
      updated_at: Schema.Finite,
    }),
  ),
);
const decodeBotRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: Schema.String, data: Schema.String })),
);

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
export const migrations = SqliteMigrator.fromRecord({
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
        Effect.flatMap(decodeTaskRows),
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
    const rows = yield* sql`SELECT id, bot_id, data, updated_at FROM tasks ORDER BY rowid ASC`.pipe(
      Effect.flatMap(decodeTaskRows),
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
    const bots = yield* sql`SELECT id, data FROM bots`.pipe(Effect.flatMap(decodeBotRows));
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
        const role: BotRole = Predicate.isNotUndefined(starter)
          ? BotSharedRole.make({ roleId: starter.id })
          : BotOwnRole.make({ ...legacy, workerSetup: "slim" });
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
});
