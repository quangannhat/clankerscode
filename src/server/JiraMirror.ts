import {
  Clock,
  Context,
  Deferred,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  PubSub,
  Ref,
  Schedule,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { type ChildProcessSpawner } from "effect/process";
import { SqlClient, type SqlError } from "effect/sql";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import type { ProjectId } from "../orchestrator/schema.ts";
import {
  type JiraCopyState,
  JiraCopyFailed,
  JiraCopying,
  JiraCopyReady,
  JiraCopyWaiting,
  JiraFromCopy,
  type JiraIssue,
  JiraIssueDetail,
  JiraKey,
  type JiraLinkOverview,
  JiraProjectKey,
  JiraProjectList,
  type JiraSearchResult,
  JiraStatus,
  JiraStatusCategory,
  isDoneStatus,
  type JiraSuggestion,
  type JiraCopyChanged,
  type JiraUnavailable,
} from "../rpc/jira.ts";
import { type JiraFilter, jiraFilterToJql, type JiraQuery } from "../rpc/jiraFilter.ts";
import { countKeyPrefixes, rankSuggestions, readGitMentions } from "./gitJiraHints.ts";
import { JiraCli, JIRA_SEARCH_LIMIT, type JiraCopiedIssue, orderStatuses } from "./JiraCli.ts";

/** Opening the dialog refreshes a copy older than this. */
const SYNC_WHEN_OLDER_MS = 30_000;
/** Background syncs keep every linked copy at most this stale. */
const BACKGROUND_SYNC_EVERY = "2 minutes";
/** A full re-copy drops items deleted or moved away in Jira; syncs in between only fetch changes. */
const FULL_COPY_EVERY_MS = 24 * 60 * 60 * 1000;
/** Changes are fetched from a little before the last sync, so nothing slips between. */
const SYNC_OVERLAP_MINUTES = 2;
/** The project list changes rarely; a stale one is shown while it refreshes. */
const PROJECTS_STALE_MS = 60 * 60 * 1000;
const LIVE_CACHE_MS = 60_000;
/** Statuses sampled from Jira for a project that isn't copied. */
const STATUSES_STALE_MS = 24 * 60 * 60 * 1000;
/** How long "nothing is assigned to you" is believed before asking Jira again. */
const ACCOUNT_RETRY_MS = 10 * 60 * 1000;
const GIT_HINTS_CACHE_MS = 10 * 60 * 1000;

const IssueJson = Schema.fromJsonString(JiraIssueDetail);
const ProjectListJson = Schema.fromJsonString(JiraProjectList);
const decodeIssueRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ data: IssueJson })),
);
const encodeIssue = Schema.encodeEffect(IssueJson);
const decodeLinkRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      jira_project: JiraProjectKey,
      state: Schema.Literals(["linked", "dismissed"]),
    }),
  ),
);
const SyncRow = Schema.Struct({
  synced_at: Schema.Number,
  full_synced_at: Schema.Number,
  issue_count: Schema.Number,
});
type SyncRow = typeof SyncRow.Type;
const decodeSyncRows = Schema.decodeUnknownEffect(Schema.Array(SyncRow));
const decodeMetaRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ value: Schema.String, updated_at: Schema.Number })),
);
const decodeProjectRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ jira_project: JiraProjectKey })),
);
const decodeNumberRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ n: Schema.Number })),
);
const StatusesJson = Schema.fromJsonString(Schema.Array(JiraStatus));
const decodeStatuses = Schema.decodeUnknownEffect(StatusesJson);
const encodeStatuses = Schema.encodeEffect(StatusesJson);
const decodeStatusRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ name: Schema.String, category: JiraStatusCategory, count: Schema.Number }),
  ),
);
const decodeProjectList = Schema.decodeUnknownEffect(ProjectListJson);
const encodeProjectList = Schema.encodeEffect(ProjectListJson);
const asKey = Schema.decodeUnknownOption(JiraKey);
const asProjectKey = Schema.decodeUnknownOption(JiraProjectKey);

/** `ABC` from `ABC-12`. */
export const jiraProjectOf = (key: JiraKey): Option.Option<JiraProjectKey> =>
  asProjectKey(key.slice(0, key.lastIndexOf("-")));

const summaryOf = (detail: JiraIssueDetail): JiraIssue => ({
  key: detail.key,
  summary: detail.summary,
  status: detail.status,
  statusCategory: detail.statusCategory,
  issueType: detail.issueType,
  assignee: detail.assignee,
  url: detail.url,
});

/** Escapes LIKE wildcards so typed `%` and `_` match themselves. */
const likePattern = (word: string) => `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Our database has no reason to fail; if it does, the app can't go on. */
const orDie = <A>(effect: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError>) =>
  Effect.orDie(effect);

/**
 * At most one run per key at a time: a second caller waits for the running one.
 * Runs in the service's scope, so a caller giving up doesn't stop the work.
 */
const makeFlights = <A, E>(scope: Scope.Scope) =>
  Effect.gen(function* () {
    const running = yield* Ref.make(new Map<string, Deferred.Deferred<A, E>>());
    // Registering and forking happen together or not at all: a key left registered
    // without its fiber would make everyone wait forever.
    const start = (key: string, work: Effect.Effect<A, E>) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const fresh = yield* Deferred.make<A, E>();
          const current = yield* Ref.modify(running, (flights) => {
            const existing = flights.get(key);
            if (Predicate.isNotUndefined(existing)) return [existing, flights];
            return [fresh, new Map(flights).set(key, fresh)];
          });
          if (current !== fresh) return current;
          yield* work.pipe(
            Effect.onExit((exit) =>
              Ref.update(running, (flights) => {
                const next = new Map(flights);
                next.delete(key);
                return next;
              }).pipe(Effect.andThen(Deferred.done(fresh, exit))),
            ),
            Effect.forkIn(scope),
          );
          return fresh;
        }),
      );
    return {
      /** Starts the work unless it is already running; the result is the run's outcome. */
      start,
      run: (key: string, work: Effect.Effect<A, E>) =>
        start(key, work).pipe(Effect.flatMap(Deferred.await)),
      isRunning: (key: string) => Ref.get(running).pipe(Effect.map((flights) => flights.has(key))),
    };
  });

/**
 * A local copy of the Jira projects linked to clankerscode projects, so finding
 * work is a SQLite query instead of a 3-second `acli` round trip.
 *
 * - A clankerscode project links the Jira projects its work comes from. Its
 *   repository's commits and branches suggest them; the top suggestion links
 *   itself while a project has no link decisions yet, and importing from a Jira
 *   project links it. Unlinking sticks: it is never suggested there again.
 * - Each linked Jira project is copied once (open items plus the last 30 days),
 *   then kept current by fetching only what changed, every couple of minutes.
 * - Searches the copy can answer are local; the rest (another project, JQL,
 *   older finished work) go to Jira, with a short cache.
 */
export class JiraMirror extends Context.Service<
  JiraMirror,
  {
    /** Jira projects you can see; cached, refreshed in the background. */
    readonly projects: () => Effect.Effect<JiraProjectList, JiraUnavailable>;
    /** Links and suggestions; also refreshes stale copies, without waiting for them. */
    readonly overview: (projectId: ProjectId) => Effect.Effect<JiraLinkOverview>;
    readonly link: (
      projectId: ProjectId,
      jiraProject: JiraProjectKey,
    ) => Effect.Effect<JiraLinkOverview>;
    readonly unlink: (
      projectId: ProjectId,
      jiraProject: JiraProjectKey,
    ) => Effect.Effect<JiraLinkOverview>;
    /** Syncs the project's links now and waits; failures show in each link's state. */
    readonly sync: (projectId: ProjectId) => Effect.Effect<JiraLinkOverview>;
    /** The statuses a Jira project uses, in workflow order. */
    readonly statuses: (
      jiraProject: JiraProjectKey,
    ) => Effect.Effect<ReadonlyArray<JiraStatus>, JiraUnavailable>;
    readonly find: (query: JiraQuery) => Effect.Effect<JiraSearchResult, JiraUnavailable>;
    readonly get: (key: JiraKey) => Effect.Effect<JiraIssueDetail, JiraUnavailable>;
    /** Links the Jira projects of imported keys, unless the project unlinked them before. */
    readonly noteImported: (
      projectId: ProjectId,
      keys: ReadonlyArray<JiraKey>,
    ) => Effect.Effect<void>;
    /** Each finished or failed sync, for screens showing a copy to refresh. */
    readonly copyChanged: Stream.Stream<JiraCopyChanged>;
  }
>()("clankerscode/server/JiraMirror") {
  /** Needs the shared `SqlClient`; syncs linked projects in the background while built. */
  static readonly layer: Layer.Layer<
    JiraMirror,
    never,
    SqlClient.SqlClient | JiraCli | Orchestrator | ChildProcessSpawner.ChildProcessSpawner
  > = Layer.effect(
    JiraMirror,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const jira = yield* JiraCli;
      const orchestrator = yield* Orchestrator;
      const spawner = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
      const scope = yield* Effect.scope;
      const events = yield* PubSub.unbounded<JiraCopyChanged>();
      const syncs = yield* makeFlights<void, never>(scope);
      const projectFetches = yield* makeFlights<JiraProjectList, JiraUnavailable>(scope);
      const lastErrors = yield* Ref.make(new Map<string, string>());
      /** When each copy last started syncing, so a failing one isn't retried on every look. */
      const lastAttempts = yield* Ref.make(new Map<string, number>());
      const accountMissAt = yield* Ref.make(Number.NEGATIVE_INFINITY);
      const liveCache = yield* Ref.make(
        new Map<string, { readonly at: number; readonly result: JiraSearchResult }>(),
      );
      const gitHints = yield* Ref.make(
        new Map<string, { readonly at: number; readonly counts: ReadonlyMap<string, number> }>(),
      );

      // --- stored rows -------------------------------------------------------

      const readMeta = (key: string) =>
        sql`SELECT value, updated_at FROM jira_meta WHERE key = ${key}`.pipe(
          Effect.flatMap(decodeMetaRows),
          Effect.map((rows) => Option.fromNullishOr(rows[0])),
          orDie,
        );
      const writeMeta = (key: string, value: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          yield* sql`INSERT INTO jira_meta ${sql.insert({ key, value, updated_at: now })}
            ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`;
        }).pipe(orDie);

      const readSync = (jiraProject: JiraProjectKey) =>
        sql`SELECT synced_at, full_synced_at, issue_count FROM jira_sync
            WHERE jira_project = ${jiraProject}`.pipe(
          Effect.flatMap(decodeSyncRows),
          Effect.map((rows) => Option.fromNullishOr(rows[0])),
          orDie,
        );

      const linkRows = (projectId: ProjectId) =>
        sql`SELECT jira_project, state FROM jira_links WHERE project_id = ${projectId}
            ORDER BY rowid`.pipe(Effect.flatMap(decodeLinkRows), orDie);

      const linkedEverywhere = sql`SELECT DISTINCT jira_project FROM jira_links
        WHERE state = 'linked'`.pipe(Effect.flatMap(decodeProjectRows), orDie);

      const isLinkedAnywhere = (jiraProject: JiraProjectKey) =>
        sql`SELECT 1 AS n FROM jira_links
            WHERE jira_project = ${jiraProject} AND state = 'linked' LIMIT 1`.pipe(
          Effect.map((rows) => rows.length > 0),
          orDie,
        );

      const setLink = (
        projectId: ProjectId,
        jiraProject: JiraProjectKey,
        state: "linked" | "dismissed",
      ) =>
        sql`INSERT INTO jira_links ${sql.insert({ project_id: projectId, jira_project: jiraProject, state })}
          ON CONFLICT (project_id, jira_project) DO UPDATE SET state = excluded.state`.pipe(
          Effect.asVoid,
          orDie,
        );

      const issueRows = (statement: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>) =>
        statement.pipe(
          Effect.flatMap(decodeIssueRows),
          Effect.map((rows) => rows.map((row) => row.data)),
          orDie,
        );

      // --- syncing -----------------------------------------------------------

      /** Replaces (full) or updates (incremental) the copy in one transaction. */
      const store = (
        jiraProject: JiraProjectKey,
        issues: ReadonlyArray<JiraCopiedIssue>,
        full: boolean,
        syncedAt: number,
        previous: Option.Option<SyncRow>,
      ) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              // Unlinked while syncing: keep nothing.
              if (!(yield* isLinkedAnywhere(jiraProject))) return;
              // Changes only make sense on top of the copy they were fetched for. Unlinked
              // and relinked meanwhile, that copy is gone: the next sync copies afresh.
              if (!full) {
                const current = yield* readSync(jiraProject);
                const sameCopy =
                  Option.isSome(current) &&
                  Option.isSome(previous) &&
                  current.value.full_synced_at === previous.value.full_synced_at;
                if (!sameCopy) return;
              }
              if (full) yield* sql`DELETE FROM jira_issues WHERE jira_project = ${jiraProject}`;
              // acli can't return `updated`, so rank stands in for it: results arrive
              // newest first, and each sync's results are newer than everything before.
              const [top] = yield* sql`SELECT COALESCE(MAX(rank), 0) AS n FROM jira_issues
                WHERE jira_project = ${jiraProject}`.pipe(Effect.flatMap(decodeNumberRows));
              const base = top?.n ?? 0;
              yield* Effect.forEach(
                issues,
                (issue, index) =>
                  Effect.gen(function* () {
                    const { detail } = issue;
                    yield* sql`INSERT INTO jira_issues ${sql.insert({
                      key: detail.key,
                      jira_project: jiraProject,
                      data: yield* encodeIssue(detail),
                      status: detail.status,
                      status_category: detail.statusCategory,
                      assignee_id: issue.assigneeId,
                      search_text:
                        `${detail.key} ${detail.summary} ${detail.description}`.toLowerCase(),
                      rank: base + issues.length - index,
                    })} ON CONFLICT (key) DO UPDATE SET
                      jira_project = excluded.jira_project, data = excluded.data,
                      status = excluded.status, status_category = excluded.status_category,
                      assignee_id = excluded.assignee_id,
                      search_text = excluded.search_text, rank = excluded.rank`;
                  }),
                { discard: true },
              );
              const [count] = yield* sql`SELECT COUNT(*) AS n FROM jira_issues
                WHERE jira_project = ${jiraProject}`.pipe(Effect.flatMap(decodeNumberRows));
              const fullSyncedAt = full
                ? syncedAt
                : Option.match(previous, {
                    onNone: () => syncedAt,
                    onSome: (row) => row.full_synced_at,
                  });
              yield* sql`INSERT INTO jira_sync ${sql.insert({
                jira_project: jiraProject,
                synced_at: syncedAt,
                full_synced_at: fullSyncedAt,
                issue_count: count?.n ?? 0,
              })} ON CONFLICT (jira_project) DO UPDATE SET synced_at = excluded.synced_at,
                full_synced_at = excluded.full_synced_at, issue_count = excluded.issue_count`;
            }),
          )
          .pipe(orDie);

      const copyProject = (jiraProject: JiraProjectKey) =>
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis;
          yield* Ref.update(lastAttempts, (attempts) =>
            new Map(attempts).set(jiraProject, startedAt),
          );
          const previous = yield* readSync(jiraProject);
          const incrementalSince = Option.filter(
            previous,
            (row) => startedAt - row.full_synced_at < FULL_COPY_EVERY_MS,
          );
          const jql = Option.match(incrementalSince, {
            // Open work, plus what finished lately; older finished work is searched live.
            onNone: () =>
              `project = "${jiraProject}" AND ((status != Done AND statusCategory != Done) OR updated >= -30d) ORDER BY updated DESC`,
            onSome: (row) => {
              const minutes =
                Math.ceil((startedAt - row.synced_at) / 60_000) + SYNC_OVERLAP_MINUTES;
              return `project = "${jiraProject}" AND updated >= -${minutes}m ORDER BY updated DESC`;
            },
          });
          const issues = yield* jira.searchAll(jql);
          yield* store(jiraProject, issues, Option.isNone(incrementalSince), startedAt, previous);
          yield* Ref.update(lastErrors, (errors) => {
            const next = new Map(errors);
            next.delete(jiraProject);
            return next;
          });
          // Kept or dropped (unlinked meanwhile), screens showing the copy look again.
          yield* PubSub.publish(events, { jiraProject });
        }).pipe(
          // A first copy takes ~30s: count freshness from when it ended, not began.
          Effect.ensuring(
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((endedAt) =>
                Ref.update(lastAttempts, (attempts) => new Map(attempts).set(jiraProject, endedAt)),
              ),
            ),
          ),
          Effect.catch((error: JiraUnavailable) =>
            Effect.gen(function* () {
              yield* Ref.update(lastErrors, (errors) =>
                new Map(errors).set(jiraProject, error.message),
              );
              yield* Effect.logWarning(`Jira sync of ${jiraProject} failed: ${error.message}`);
              yield* PubSub.publish(events, { jiraProject });
            }),
          ),
        );

      const startSync = (jiraProject: JiraProjectKey) =>
        syncs.start(jiraProject, copyProject(jiraProject));
      const syncNow = (jiraProject: JiraProjectKey) =>
        syncs.run(jiraProject, copyProject(jiraProject));

      const forgetCopyIfUnused = (jiraProject: JiraProjectKey) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              if (yield* isLinkedAnywhere(jiraProject)) return;
              yield* sql`DELETE FROM jira_issues WHERE jira_project = ${jiraProject}`;
              yield* sql`DELETE FROM jira_sync WHERE jira_project = ${jiraProject}`;
            }),
          )
          .pipe(orDie);

      const copyState = (jiraProject: JiraProjectKey) =>
        Effect.gen(function* () {
          const row = yield* readSync(jiraProject);
          const refreshing = yield* syncs.isRunning(jiraProject);
          const lastError = (yield* Ref.get(lastErrors)).get(jiraProject) ?? null;
          return Option.match(row, {
            onNone: (): JiraCopyState =>
              refreshing
                ? JiraCopying.make({})
                : Predicate.isNull(lastError)
                  ? JiraCopyWaiting.make({})
                  : JiraCopyFailed.make({ message: lastError }),
            onSome: (synced): JiraCopyState =>
              JiraCopyReady.make({
                syncedAt: synced.synced_at,
                issueCount: synced.issue_count,
                refreshing,
                lastError,
              }),
          });
        });

      // --- project list ------------------------------------------------------

      const fetchProjects = jira.projects().pipe(
        Effect.tap((list) =>
          encodeProjectList(list).pipe(
            orDie,
            Effect.flatMap((json) => writeMeta("projects", json)),
          ),
        ),
      );

      const projects = Effect.fn("JiraMirror.projects")(function* () {
        const cached = yield* readMeta("projects");
        if (Option.isNone(cached)) return yield* projectFetches.run("projects", fetchProjects);
        const now = yield* Clock.currentTimeMillis;
        if (now - cached.value.updated_at > PROJECTS_STALE_MS) {
          yield* projectFetches.start("projects", fetchProjects);
        }
        return yield* decodeProjectList(cached.value.value).pipe(
          Effect.catch(() => projectFetches.run("projects", fetchProjects)),
        );
      });

      // --- suggestions ---------------------------------------------------------

      const mentionsIn = (cwd: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const cached = (yield* Ref.get(gitHints)).get(cwd);
          if (Predicate.isNotUndefined(cached) && now - cached.at < GIT_HINTS_CACHE_MS) {
            return cached.counts;
          }
          const counts = countKeyPrefixes(
            yield* readGitMentions(cwd).pipe(Effect.provide(spawner)),
          );
          yield* Ref.update(gitHints, (hints) => new Map(hints).set(cwd, { at: now, counts }));
          return counts;
        });

      const suggestionsFor = (projectId: ProjectId) =>
        Effect.gen(function* () {
          const project = (yield* orchestrator.listProjects()).find((p) => p.id === projectId);
          if (Predicate.isUndefined(project)) return [];
          // Without the project list a suggestion can't be told from a look-alike word.
          const list = yield* projects().pipe(Effect.option);
          if (Option.isNone(list)) return [];
          const known = new Set(list.value.all.map((p) => p.key));
          return rankSuggestions(yield* mentionsIn(project.cwd), known);
        });

      // --- links ---------------------------------------------------------------

      const overview = Effect.fn("JiraMirror.overview")(function* (projectId: ProjectId) {
        let rows = yield* linkRows(projectId);
        let suggestions: ReadonlyArray<JiraSuggestion> = yield* suggestionsFor(projectId);
        const top = suggestions[0];
        // Never decided anything here yet: the repository's main Jira project links itself.
        if (rows.length === 0 && Predicate.isNotUndefined(top)) {
          yield* setLink(projectId, top.jiraProject, "linked");
          rows = yield* linkRows(projectId);
        }
        const decided = new Set<string>(rows.map((row) => row.jira_project));
        suggestions = suggestions.filter((s) => !decided.has(s.jiraProject));
        const linked = rows.filter((row) => row.state === "linked").map((r) => r.jira_project);
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.forEach(
          linked,
          (jiraProject) =>
            Effect.gen(function* () {
              const row = yield* readSync(jiraProject);
              const attempted = (yield* Ref.get(lastAttempts)).get(jiraProject) ?? 0;
              const synced = Option.match(row, {
                onNone: () => 0,
                onSome: (r) => r.synced_at,
              });
              if (now - Math.max(synced, attempted) > SYNC_WHEN_OLDER_MS) {
                yield* startSync(jiraProject);
              }
            }),
          { discard: true },
        );
        const links = yield* Effect.forEach(linked, (jiraProject) =>
          copyState(jiraProject).pipe(Effect.map((copy) => ({ jiraProject, copy }))),
        );
        return { projectId, links, suggestions };
      });

      const link = Effect.fn("JiraMirror.link")(function* (
        projectId: ProjectId,
        jiraProject: JiraProjectKey,
      ) {
        yield* setLink(projectId, jiraProject, "linked");
        return yield* overview(projectId);
      });

      const unlink = Effect.fn("JiraMirror.unlink")(function* (
        projectId: ProjectId,
        jiraProject: JiraProjectKey,
      ) {
        yield* setLink(projectId, jiraProject, "dismissed");
        yield* forgetCopyIfUnused(jiraProject);
        return yield* overview(projectId);
      });

      const sync = Effect.fn("JiraMirror.sync")(function* (projectId: ProjectId) {
        const rows = yield* linkRows(projectId);
        yield* Effect.forEach(
          rows.filter((row) => row.state === "linked"),
          (row) => syncNow(row.jira_project),
          { concurrency: 2, discard: true },
        );
        return yield* overview(projectId);
      });

      const noteImported = Effect.fn("JiraMirror.noteImported")(function* (
        projectId: ProjectId,
        keys: ReadonlyArray<JiraKey>,
      ) {
        const decided = new Set<string>((yield* linkRows(projectId)).map((r) => r.jira_project));
        const fresh = new Set(keys.flatMap((key) => Option.toArray(jiraProjectOf(key))));
        yield* Effect.forEach(
          [...fresh].filter((jiraProject) => !decided.has(jiraProject)),
          (jiraProject) =>
            setLink(projectId, jiraProject, "linked").pipe(Effect.andThen(startSync(jiraProject))),
          { discard: true },
        );
      });

      // --- statuses --------------------------------------------------------------

      const copiedStatuses = (jiraProject: JiraProjectKey) =>
        sql`SELECT status AS name, status_category AS category, COUNT(*) AS count
            FROM jira_issues WHERE jira_project = ${jiraProject}
            GROUP BY status, status_category`.pipe(
          Effect.flatMap(decodeStatusRows),
          Effect.map((rows) =>
            orderStatuses(
              rows.map((row) => ({
                status: { name: row.name, category: row.category },
                count: row.count,
              })),
            ),
          ),
          orDie,
        );

      const statuses = Effect.fn("JiraMirror.statuses")(function* (jiraProject: JiraProjectKey) {
        if (Option.isSome(yield* readSync(jiraProject))) {
          const copied = yield* copiedStatuses(jiraProject);
          if (copied.length > 0) return copied;
        }
        const metaKey = `statuses:${jiraProject}`;
        const cached = yield* readMeta(metaKey);
        const now = yield* Clock.currentTimeMillis;
        if (Option.isSome(cached) && now - cached.value.updated_at < STATUSES_STALE_MS) {
          const decoded = yield* decodeStatuses(cached.value.value).pipe(Effect.option);
          if (Option.isSome(decoded)) return decoded.value;
        }
        const sampled = yield* jira.statuses(jiraProject);
        yield* encodeStatuses(sampled).pipe(
          orDie,
          Effect.flatMap((json) => writeMeta(metaKey, json)),
        );
        return sampled;
      });

      // --- finding work --------------------------------------------------------

      const myAccountId = Effect.gen(function* () {
        const cached = yield* readMeta("my_account_id");
        if (Option.isSome(cached)) return Option.some(cached.value.value);
        // Nothing assigned to you yet: don't ask acli again on every search.
        const now = yield* Clock.currentTimeMillis;
        if (now - (yield* Ref.get(accountMissAt)) < ACCOUNT_RETRY_MS) {
          return Option.none<string>();
        }
        const found = yield* jira
          .myAccountId()
          .pipe(Effect.orElseSucceed(() => Option.none<string>()));
        if (Option.isSome(found)) yield* writeMeta("my_account_id", found.value);
        else yield* Ref.set(accountMissAt, now);
        return found;
      });

      const fromCopy = (
        jql: string,
        issues: ReadonlyArray<JiraIssueDetail>,
        synced: SyncRow,
      ): JiraSearchResult => ({
        jql,
        issues: issues.slice(0, JIRA_SEARCH_LIMIT).map(summaryOf),
        truncated: issues.length > JIRA_SEARCH_LIMIT,
        source: JiraFromCopy.make({ syncedAt: synced.synced_at }),
      });

      /** The search from the local copy, if the copy can answer it fully. */
      const findInCopy = (filter: JiraFilter) =>
        Effect.gen(function* () {
          const jql = jiraFilterToJql(filter);
          const text = filter.text.trim();
          const key = asKey(text.toUpperCase());
          if (Option.isSome(key)) {
            const synced = yield* Option.match(jiraProjectOf(key.value), {
              onNone: () => Effect.succeedNone,
              onSome: readSync,
            });
            if (Option.isNone(synced)) return Option.none<JiraSearchResult>();
            const found = yield* issueRows(
              sql`SELECT data FROM jira_issues WHERE key = ${key.value}`,
            );
            // Not in the copy may still be in Jira (e.g. finished long ago).
            if (found.length === 0) return Option.none<JiraSearchResult>();
            return Option.some(fromCopy(jql, found, synced.value));
          }
          // Another project isn't copied.
          if (Predicate.isNull(filter.project)) return Option.none<JiraSearchResult>();
          const synced = yield* readSync(filter.project);
          if (Option.isNone(synced)) return Option.none<JiraSearchResult>();
          // Finished work is only copied for 30 days; older is in Jira alone.
          const copied = yield* copiedStatuses(filter.project);
          const status = Match.value(filter.status).pipe(
            Match.tagsExhaustive({
              NotDone: () =>
                Option.some(sql`lower(status) <> 'done' AND status_category <> 'done'`),
              Any: () => Option.none(),
              Named: ({ names }) =>
                copied.some((s) => names.includes(s.name) && isDoneStatus(s))
                  ? Option.none()
                  : Option.some(sql.in("status", names)),
            }),
          );
          if (Option.isNone(status)) return Option.none<JiraSearchResult>();
          const assignee = yield* Match.value(filter.assignee).pipe(
            Match.when("unassigned", () => Effect.succeedSome(sql`assignee_id IS NULL`)),
            Match.when("anyone", () => Effect.succeedSome(sql`1 = 1`)),
            Match.when("mine", () =>
              myAccountId.pipe(Effect.map(Option.map((id) => sql`assignee_id = ${id}`))),
            ),
            Match.exhaustive,
          );
          // Nothing assigned to you anywhere yet: Jira knows who you are, we don't.
          if (Option.isNone(assignee)) return Option.none<JiraSearchResult>();
          const words = text
            .toLowerCase()
            .split(/\s+/)
            .filter((word) => word.length > 0);
          const found = yield* issueRows(
            sql`SELECT data FROM jira_issues WHERE ${sql.and([
              sql`jira_project = ${filter.project}`,
              status.value,
              assignee.value,
              ...words.map((word) => sql`search_text LIKE ${likePattern(word)} ESCAPE '\\'`),
            ])} ORDER BY rank DESC LIMIT ${JIRA_SEARCH_LIMIT + 1}`,
          );
          return Option.some(fromCopy(jql, found, synced.value));
        });

      const searchLive = (jql: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const cached = (yield* Ref.get(liveCache)).get(jql);
          if (Predicate.isNotUndefined(cached) && now - cached.at < LIVE_CACHE_MS) {
            return cached.result;
          }
          const result = yield* jira.search(jql);
          yield* Ref.update(liveCache, (entries) => {
            const kept = [...entries].filter(([, entry]) => now - entry.at < LIVE_CACHE_MS);
            return new Map(kept).set(jql, { at: now, result });
          });
          return result;
        });

      const find = Effect.fn("JiraMirror.find")(function* (query: JiraQuery) {
        return yield* Match.value(query).pipe(
          Match.tagsExhaustive({
            Jql: ({ jql }) => searchLive(jql.trim()),
            Filter: ({ filter }) =>
              findInCopy(filter).pipe(
                Effect.flatMap(
                  Option.match({
                    onNone: () => searchLive(jiraFilterToJql(filter)),
                    onSome: Effect.succeed,
                  }),
                ),
              ),
          }),
        );
      });

      const get = Effect.fn("JiraMirror.get")(function* (key: JiraKey) {
        const [copied] = yield* issueRows(sql`SELECT data FROM jira_issues WHERE key = ${key}`);
        return Predicate.isUndefined(copied) ? yield* jira.view(key) : copied;
      });

      // Catch up after a restart, then keep every linked copy fresh.
      yield* linkedEverywhere.pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(rows, (row) => syncNow(row.jira_project), {
            concurrency: 2,
            discard: true,
          }),
        ),
        // One bad round must not end syncing for good.
        Effect.catchCause((cause) => Effect.logError("Background Jira sync failed", cause)),
        Effect.repeat(Schedule.spaced(BACKGROUND_SYNC_EVERY)),
        Effect.forkScoped,
      );

      return JiraMirror.of({
        projects,
        overview,
        link,
        unlink,
        sync,
        statuses,
        find,
        get,
        noteImported,
        copyChanged: Stream.fromPubSub(events),
      });
    }),
  );
}
