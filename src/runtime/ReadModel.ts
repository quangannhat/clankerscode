import {
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Schema,
  type Stream,
  SubscriptionRef,
} from "effect";
import { SqlClient } from "effect/sql";
import {
  DashboardNotification,
  type NotificationId,
  type ScheduleId,
} from "../domain/dashboard.ts";
import { type RecapId, RecapRun } from "../domain/recap.ts";
import {
  isOpen,
  type IssueKey,
  JiraIssue,
  JiraProjectInfo,
  JiraProjectKey,
  JiraProjectSyncState,
  JiraSyncState,
  type PickedJiraProject,
  ScanReport,
  TicketRun,
  TicketStage,
} from "../domain/ticket.ts";

/** Runs shown on the dashboard, newest first. */
const TICKET_LIMIT = 200;
const NOTIFICATION_LIMIT = 100;

const TicketRows = Schema.Array(Schema.Struct({ data: Schema.fromJsonString(TicketRun) }));
const NotificationRows = Schema.Array(
  Schema.Struct({ data: Schema.fromJsonString(DashboardNotification) }),
);
const JiraRows = Schema.Array(Schema.Struct({ data: Schema.fromJsonString(JiraIssue) }));
const JiraSyncRows = Schema.Array(Schema.Struct({ data: Schema.fromJsonString(JiraSyncState) }));
const JiraCatalogRows = Schema.Array(
  Schema.Struct({ project_key: JiraProjectKey, name: Schema.String }),
);
const JiraCatalogErrorRows = Schema.Array(Schema.Struct({ error: Schema.NullOr(Schema.String) }));
const JiraPickedRows = Schema.Array(
  Schema.Struct({
    project_key: JiraProjectKey,
    name: Schema.String,
    sync_data: Schema.fromJsonString(JiraProjectSyncState),
  }),
);
const RecapRows = Schema.Array(Schema.Struct({ data: Schema.fromJsonString(RecapRun) }));
const ScanRows = Schema.Array(Schema.Struct({ data: Schema.fromJsonString(ScanReport) }));
const decodeTickets = Schema.decodeUnknownEffect(TicketRows);
const decodeNotifications = Schema.decodeUnknownEffect(NotificationRows);
const decodeJiraIssues = Schema.decodeUnknownEffect(JiraRows);
const decodeJiraSync = Schema.decodeUnknownEffect(JiraSyncRows);
const decodeJiraCatalog = Schema.decodeUnknownEffect(JiraCatalogRows);
const decodeJiraCatalogError = Schema.decodeUnknownEffect(JiraCatalogErrorRows);
const decodeJiraPicked = Schema.decodeUnknownEffect(JiraPickedRows);
const decodeRecaps = Schema.decodeUnknownEffect(RecapRows);
const decodeScans = Schema.decodeUnknownEffect(ScanRows);
const encodeTicket = Schema.encodeEffect(Schema.fromJsonString(TicketRun));
const encodeNotification = Schema.encodeEffect(Schema.fromJsonString(DashboardNotification));
const encodeStage = Schema.encodeEffect(Schema.fromJsonString(TicketStage));
const encodeJiraIssue = Schema.encodeEffect(Schema.fromJsonString(JiraIssue));
const encodeJiraProjectSync = Schema.encodeEffect(Schema.fromJsonString(JiraProjectSyncState));
const encodeJiraSync = Schema.encodeEffect(Schema.fromJsonString(JiraSyncState));
const encodeRecap = Schema.encodeEffect(Schema.fromJsonString(RecapRun));
const encodeScan = Schema.encodeEffect(Schema.fromJsonString(ScanReport));

/**
 * What the dashboard shows. Workflows write it from their activities; the engine's own tables
 * stay the source of truth for resuming. A broken local database is a defect, not an error.
 */
export class ReadModel extends Context.Service<
  ReadModel,
  {
    /** Adds a run unless its ticket already has one. */
    readonly addTicket: (run: TicketRun) => Effect.Effect<void>;
    /** Moves an open run to a stage. A closed run (passed, PR closed, cancelled) never moves again. */
    readonly setStage: (key: IssueKey, stage: TicketStage) => Effect.Effect<void>;
    readonly ticket: (key: IssueKey) => Effect.Effect<Option.Option<TicketRun>>;
    readonly tickets: Effect.Effect<ReadonlyArray<TicketRun>>;
    readonly isTracked: (key: IssueKey) => Effect.Effect<boolean>;
    readonly saveScan: (report: ScanReport) => Effect.Effect<void>;
    readonly lastScan: Effect.Effect<Option.Option<ScanReport>>;
    readonly replaceJiraIssues: (issues: ReadonlyArray<JiraIssue>) => Effect.Effect<void>;
    readonly replaceProjectJiraIssues: (
      project: JiraProjectKey,
      issues: ReadonlyArray<JiraIssue>,
    ) => Effect.Effect<void>;
    readonly jiraIssues: Effect.Effect<ReadonlyArray<JiraIssue>>;
    readonly saveJiraSync: (state: JiraSyncState) => Effect.Effect<void>;
    readonly jiraSync: Effect.Effect<Option.Option<JiraSyncState>>;
    readonly saveJiraCatalog: (
      projects: ReadonlyArray<JiraProjectInfo>,
      error: string | null,
    ) => Effect.Effect<void>;
    readonly jiraCatalog: Effect.Effect<ReadonlyArray<JiraProjectInfo>>;
    readonly jiraCatalogError: Effect.Effect<string | null>;
    readonly pickJiraProject: (project: JiraProjectKey, name: string) => Effect.Effect<void>;
    readonly removeJiraProject: (project: JiraProjectKey) => Effect.Effect<void>;
    readonly setJiraProjectSync: (
      project: JiraProjectKey,
      sync: JiraProjectSyncState,
    ) => Effect.Effect<void>;
    readonly pickedJiraProjects: Effect.Effect<ReadonlyArray<PickedJiraProject>>;
    readonly saveRecap: (run: RecapRun) => Effect.Effect<void>;
    readonly latestRecap: (id: RecapId) => Effect.Effect<Option.Option<RecapRun>>;
    readonly latestRecapSuccess: (id: RecapId) => Effect.Effect<Option.Option<RecapRun>>;
    readonly setPaused: (id: ScheduleId, paused: boolean) => Effect.Effect<void>;
    readonly isPaused: (id: ScheduleId) => Effect.Effect<boolean>;
    readonly addNotification: (notification: DashboardNotification) => Effect.Effect<void>;
    readonly notifications: Effect.Effect<ReadonlyArray<DashboardNotification>>;
    readonly markNotificationRead: (id: NotificationId) => Effect.Effect<void>;
    readonly markAllNotificationsRead: Effect.Effect<void>;
    readonly clearNotifications: Effect.Effect<void>;
    /** Emits at once, then after every write. */
    readonly changes: Stream.Stream<number>;
  }
>()("clankerscode/runtime/ReadModel") {
  static readonly layer = Layer.effect(
    ReadModel,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const version = yield* SubscriptionRef.make(0);
      const changed = SubscriptionRef.update(version, (n) => n + 1);

      const addTicket = Effect.fn("ReadModel.addTicket")(function* (run: TicketRun) {
        const data = yield* encodeTicket(run);
        yield* sql`INSERT OR IGNORE INTO ticket_runs (issue_key, open, started_at, data)
          VALUES (${run.issueKey}, ${isOpen(run.stage) ? 1 : 0},
            ${DateTime.formatIso(run.startedAt)}, ${data})`;
        yield* changed;
      }, Effect.orDie);

      const setStage = Effect.fn("ReadModel.setStage")(function* (
        key: IssueKey,
        stage: TicketStage,
      ) {
        const data = yield* encodeStage(stage);
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`UPDATE ticket_runs SET
            open = ${isOpen(stage) ? 1 : 0},
            data = json_set(data, '$.stage', json(${data}), '$.updatedAt', ${now})
          WHERE issue_key = ${key} AND open = 1
            AND json_extract(data, '$.stage') <> json(${data})`;
        yield* changed;
      }, Effect.orDie);

      const ticket = Effect.fn("ReadModel.ticket")(function* (key: IssueKey) {
        const rows = yield* sql`SELECT data FROM ticket_runs WHERE issue_key = ${key}`;
        return Option.fromUndefinedOr((yield* decodeTickets(rows))[0]?.data);
      }, Effect.orDie);

      const tickets = sql`SELECT data FROM ticket_runs
        ORDER BY open DESC, started_at DESC LIMIT ${TICKET_LIMIT}`.pipe(
        Effect.flatMap(decodeTickets),
        Effect.map((rows) => rows.map((row) => row.data)),
        Effect.orDie,
      );

      const isTracked = (key: IssueKey) =>
        sql`SELECT 1 FROM ticket_runs WHERE issue_key = ${key}`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orDie,
        );

      const saveScan = Effect.fn("ReadModel.saveScan")(function* (report: ScanReport) {
        const data = yield* encodeScan(report);
        yield* sql`INSERT OR REPLACE INTO last_scan (id, data) VALUES (1, ${data})`;
        yield* changed;
      }, Effect.orDie);

      const lastScan = sql`SELECT data FROM last_scan`.pipe(
        Effect.flatMap(decodeScans),
        Effect.map((rows) => Option.fromUndefinedOr(rows[0]?.data)),
        Effect.orDie,
      );

      const replaceJiraIssues = Effect.fn("ReadModel.replaceJiraIssues")(function* (
        issues: ReadonlyArray<JiraIssue>,
      ) {
        const encoded = yield* Effect.forEach(issues, (issue, index) =>
          Effect.map(encodeJiraIssue(issue), (data) => ({
            key: issue.key,
            project: issue.key.slice(0, issue.key.lastIndexOf("-")),
            rank: index,
            data,
          })),
        );
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM jira_project_issues`;
            for (const row of encoded) {
              yield* sql`INSERT INTO jira_project_issues (issue_key, project_key, rank, data)
                VALUES (${row.key}, ${row.project}, ${row.rank}, ${row.data})`;
            }
          }),
        );
        yield* changed;
      }, Effect.orDie);

      const replaceProjectJiraIssues = Effect.fn("ReadModel.replaceProjectJiraIssues")(function* (
        project: JiraProjectKey,
        issues: ReadonlyArray<JiraIssue>,
      ) {
        const encoded = yield* Effect.forEach(issues, (issue, index) =>
          Effect.map(encodeJiraIssue(issue), (data) => ({ key: issue.key, rank: index, data })),
        );
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM jira_project_issues WHERE project_key = ${project}`;
            for (const row of encoded) {
              yield* sql`INSERT INTO jira_project_issues (issue_key, project_key, rank, data)
                VALUES (${row.key}, ${project}, ${row.rank}, ${row.data})`;
            }
          }),
        );
        yield* changed;
      }, Effect.orDie);

      const jiraIssues =
        sql`SELECT data FROM jira_project_issues ORDER BY project_key ASC, rank ASC`.pipe(
          Effect.flatMap(decodeJiraIssues),
          Effect.map((rows) => rows.map((row) => row.data)),
          Effect.orDie,
        );

      const saveJiraSync = Effect.fn("ReadModel.saveJiraSync")(function* (state: JiraSyncState) {
        const data = yield* encodeJiraSync(state);
        yield* sql`INSERT OR REPLACE INTO jira_sync (id, data) VALUES (1, ${data})`;
        yield* changed;
      }, Effect.orDie);

      const jiraSync = sql`SELECT data FROM jira_sync`.pipe(
        Effect.flatMap(decodeJiraSync),
        Effect.map((rows) => Option.fromUndefinedOr(rows[0]?.data)),
        Effect.orDie,
      );

      const saveJiraCatalog = Effect.fn("ReadModel.saveJiraCatalog")(function* (
        projects: ReadonlyArray<JiraProjectInfo>,
        error: string | null,
      ) {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            if (projects.length > 0 || error === null) {
              yield* sql`DELETE FROM jira_catalog`;
              for (const project of projects) {
                yield* sql`INSERT INTO jira_catalog (project_key, name)
                  VALUES (${project.key}, ${project.name})`;
              }
            }
            yield* sql`INSERT OR REPLACE INTO jira_catalog_error (id, error) VALUES (1, ${error})`;
          }),
        );
        yield* changed;
      }, Effect.orDie);

      const jiraCatalog =
        sql`SELECT project_key, name FROM jira_catalog ORDER BY project_key ASC`.pipe(
          Effect.flatMap(decodeJiraCatalog),
          Effect.map((rows) => rows.map((row) => ({ key: row.project_key, name: row.name }))),
          Effect.orDie,
        );

      const jiraCatalogError = sql`SELECT error FROM jira_catalog_error WHERE id = 1`.pipe(
        Effect.flatMap(decodeJiraCatalogError),
        Effect.map((rows) => rows[0]?.error ?? null),
        Effect.orDie,
      );

      const pickJiraProject = Effect.fn("ReadModel.pickJiraProject")(function* (
        project: JiraProjectKey,
        name: string,
      ) {
        const initial = yield* encodeJiraProjectSync({ _tag: "NotSynced" });
        yield* sql`INSERT OR IGNORE INTO jira_picked_projects (project_key, name, sync_data)
          VALUES (${project}, ${name}, ${initial})`;
        yield* changed;
      }, Effect.orDie);

      const removeJiraProject = Effect.fn("ReadModel.removeJiraProject")(function* (
        project: JiraProjectKey,
      ) {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM jira_picked_projects WHERE project_key = ${project}`;
            yield* sql`DELETE FROM jira_project_issues WHERE project_key = ${project}`;
          }),
        );
        yield* changed;
      }, Effect.orDie);

      const setJiraProjectSync = Effect.fn("ReadModel.setJiraProjectSync")(function* (
        project: JiraProjectKey,
        sync: JiraProjectSyncState,
      ) {
        const encoded = yield* encodeJiraProjectSync(sync);
        yield* sql`UPDATE jira_picked_projects SET sync_data = ${encoded}
          WHERE project_key = ${project}`;
        yield* changed;
      }, Effect.orDie);

      const pickedJiraProjects =
        sql`SELECT project_key, name, sync_data FROM jira_picked_projects ORDER BY project_key ASC`.pipe(
          Effect.flatMap(decodeJiraPicked),
          Effect.map((rows) =>
            rows.map((row) => ({ key: row.project_key, name: row.name, sync: row.sync_data })),
          ),
          Effect.orDie,
        );

      const saveRecap = Effect.fn("ReadModel.saveRecap")(function* (run: RecapRun) {
        const data = yield* encodeRecap(run);
        yield* sql`INSERT OR REPLACE INTO recap_runs (run_id, recap_id, status, started_at, data)
          VALUES (${run.runId}, ${run.recapId}, ${run.state._tag},
            ${DateTime.formatIso(run.startedAt)}, ${data})`;
        yield* changed;
      }, Effect.orDie);

      const latestRecap = Effect.fn("ReadModel.latestRecap")(function* (id: RecapId) {
        const rows = yield* sql`SELECT data FROM recap_runs WHERE recap_id = ${id}
          ORDER BY started_at DESC LIMIT 1`;
        return Option.fromUndefinedOr((yield* decodeRecaps(rows))[0]?.data);
      }, Effect.orDie);

      const latestRecapSuccess = Effect.fn("ReadModel.latestRecapSuccess")(function* (id: RecapId) {
        const rows = yield* sql`SELECT data FROM recap_runs
          WHERE recap_id = ${id} AND status = 'Succeeded'
          ORDER BY started_at DESC LIMIT 1`;
        return Option.fromUndefinedOr((yield* decodeRecaps(rows))[0]?.data);
      }, Effect.orDie);

      const setPaused = Effect.fn("ReadModel.setPaused")(function* (
        id: ScheduleId,
        paused: boolean,
      ) {
        yield* paused
          ? sql`INSERT OR IGNORE INTO paused_schedules (id) VALUES (${id})`
          : sql`DELETE FROM paused_schedules WHERE id = ${id}`;
        yield* changed;
      }, Effect.orDie);

      const isPaused = (id: ScheduleId) =>
        sql`SELECT 1 FROM paused_schedules WHERE id = ${id}`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orDie,
        );

      const addNotification = Effect.fn("ReadModel.addNotification")(function* (
        notification: DashboardNotification,
      ) {
        const data = yield* encodeNotification(notification);
        yield* sql`INSERT OR IGNORE INTO notifications (id, created_at, data)
          VALUES (${notification.id}, ${DateTime.formatIso(notification.at)}, ${data})`;
        yield* changed;
      }, Effect.orDie);

      const notifications = sql`SELECT data FROM notifications
        ORDER BY created_at DESC, rowid DESC LIMIT ${NOTIFICATION_LIMIT}`.pipe(
        Effect.flatMap(decodeNotifications),
        Effect.map((rows) => rows.map((row) => row.data)),
        Effect.orDie,
      );

      const markNotificationRead = Effect.fn("ReadModel.markNotificationRead")(function* (
        id: NotificationId,
      ) {
        yield* sql`UPDATE notifications SET data = json_set(data, '$.read', json('true'))
          WHERE id = ${id} AND json_extract(data, '$.read') = 0`;
        yield* changed;
      }, Effect.orDie);

      const markAllNotificationsRead = Effect.gen(function* () {
        yield* sql`UPDATE notifications SET data = json_set(data, '$.read', json('true'))
          WHERE json_extract(data, '$.read') = 0`;
        yield* changed;
      }).pipe(Effect.orDie);

      const clearNotifications = Effect.gen(function* () {
        yield* sql`DELETE FROM notifications`;
        yield* changed;
      }).pipe(Effect.orDie);

      return ReadModel.of({
        addTicket,
        setStage,
        ticket,
        tickets,
        isTracked,
        saveScan,
        lastScan,
        replaceJiraIssues,
        replaceProjectJiraIssues,
        jiraIssues,
        saveJiraSync,
        jiraSync,
        saveJiraCatalog,
        jiraCatalog,
        jiraCatalogError,
        pickJiraProject,
        removeJiraProject,
        setJiraProjectSync,
        pickedJiraProjects,
        saveRecap,
        latestRecap,
        latestRecapSuccess,
        setPaused,
        isPaused,
        addNotification,
        notifications,
        markNotificationRead,
        markAllNotificationsRead,
        clearNotifications,
        changes: SubscriptionRef.changes(version),
      });
    }),
  );
}
