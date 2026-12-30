import { NodeCrypto } from "@effect/platform-node";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, FileSystem, Layer, Path } from "effect";
import { SqlClient } from "effect/sql";

const Migrations = SqliteMigrator.layer({
  // The workflow engine keeps its own tables and migrations in this file.
  table: "clankerscode_migrations",
  loader: SqliteMigrator.fromRecord({
    "0001_read_model": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE ticket_runs (
        issue_key TEXT PRIMARY KEY,
        open INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        data TEXT NOT NULL
      )`;
      yield* sql`CREATE TABLE recap_runs (
        run_id TEXT PRIMARY KEY,
        recap_id TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        data TEXT NOT NULL
      )`;
      yield* sql`CREATE INDEX recap_runs_latest ON recap_runs (recap_id, started_at DESC)`;
      yield* sql`CREATE TABLE paused_schedules (id TEXT PRIMARY KEY)`;
      yield* sql`CREATE TABLE last_scan (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)`;
    }),
    "0002_jira_cache": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE jira_cache (
        issue_key TEXT PRIMARY KEY,
        rank INTEGER NOT NULL,
        data TEXT NOT NULL
      )`;
      yield* sql`CREATE TABLE jira_sync (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)`;
    }),
    "0003_jira_projects": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE jira_catalog (
        project_key TEXT PRIMARY KEY,
        name TEXT NOT NULL
      )`;
      yield* sql`CREATE TABLE jira_catalog_error (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        error TEXT
      )`;
      yield* sql`CREATE TABLE jira_picked_projects (
        project_key TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sync_data TEXT NOT NULL
      )`;
      yield* sql`CREATE TABLE jira_project_issues (
        issue_key TEXT PRIMARY KEY,
        project_key TEXT NOT NULL,
        rank INTEGER NOT NULL,
        data TEXT NOT NULL
      )`;
      yield* sql`CREATE INDEX jira_project_issues_by_project ON jira_project_issues (project_key, rank ASC)`;
    }),
    "0004_notifications": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE notifications (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        data TEXT NOT NULL
      )`;
      yield* sql`CREATE INDEX notifications_recent ON notifications (created_at DESC)`;
    }),
  }),
});

const parentDirectory = (filename: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.dirname(filename), { recursive: true });
    }),
  );

/** The one SQLite file: the read model below, plus the workflow engine's messages. */
export const databaseLayer = (filename: string) =>
  Migrations.pipe(
    Layer.provideMerge(SqliteClient.layer({ filename })),
    Layer.provide(parentDirectory(filename)),
    Layer.provideMerge(NodeCrypto.layerDigest),
  );
