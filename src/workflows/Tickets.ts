import { Context, DateTime, Effect, Layer, Option, Schema, Semaphore } from "effect";
import { DurableDeferred, WorkflowEngine } from "effect/workflow";
import { AppConfig } from "../config.ts";
import { NonBlankString } from "../domain/common.ts";
import { ActionRejected } from "../domain/dashboard.ts";
import {
  type IssueKey,
  isOpen,
  type JiraIssue,
  type JiraProjectKey,
  type JiraProjectSyncState,
  type JiraSyncState,
  occupiesAgent,
  projectOf,
  type RepoTarget,
  type ScanReport,
  type TicketRun,
} from "../domain/ticket.ts";
import { JiraClient } from "../integrations/JiraClient.ts";
import { ReadModel } from "../runtime/ReadModel.ts";
import { ciDecision, JiraTicketWorkflow, retryStep } from "./JiraTicketWorkflow.ts";

const SCAN_LIMIT = 50;
const CACHE_LIMIT = 200;

/** Everything a person or a schedule can do to tickets. */
export class Tickets extends Context.Service<
  Tickets,
  {
    /** Fetches the user's Jira project list from acli and stores it in SQLite. */
    readonly refreshJiraProjects: Effect.Effect<void>;
    /** Picks a Jira project without syncing it yet. */
    readonly pickJiraProject: (project: JiraProjectKey, name: string) => Effect.Effect<void>;
    /** Removes a picked Jira project and its cached issues. */
    readonly removeJiraProject: (project: JiraProjectKey) => Effect.Effect<void>;
    /** Syncs one picked Jira project's issues into the local SQLite cache. */
    readonly syncJiraProject: (project: JiraProjectKey) => Effect.Effect<JiraProjectSyncState>;
    /** Refreshes the local SQLite Jira cache for already-synced projects without starting agents. */
    readonly syncJira: Effect.Effect<JiraSyncState>;
    /** Finds tickets in Jira and starts those that have a repository and a free slot. */
    readonly scan: Effect.Effect<ScanReport>;
    readonly start: (key: IssueKey) => Effect.Effect<void, ActionRejected>;
    readonly forwardCiFailure: (key: IssueKey) => Effect.Effect<void, ActionRejected>;
    /** Runs a failed step again, or looks at a failed CI again. */
    readonly retry: (key: IssueKey) => Effect.Effect<void, ActionRejected>;
    /** Stops the pipeline. The T3 thread, branch and PR stay as they are. */
    readonly cancel: (key: IssueKey) => Effect.Effect<void, ActionRejected>;
  }
>()("clankerscode/workflows/Tickets") {
  static readonly layer = Layer.effect(
    Tickets,
    Effect.gen(function* () {
      const { tickets: config } = yield* AppConfig;
      const jira = yield* JiraClient;
      const readModel = yield* ReadModel;
      const engine = yield* WorkflowEngine.WorkflowEngine;
      const scanLock = yield* Semaphore.make(1);
      const syncLock = yield* Semaphore.make(1);

      const targetFor = (key: IssueKey): Option.Option<RepoTarget> =>
        Option.fromUndefinedOr(
          config.repositories.find(({ jiraProject }) => jiraProject === projectOf(key))?.target,
        );
      const noTarget = (key: IssueKey) => `No repository is configured for ${projectOf(key)}`;

      const launch = Effect.fnUntraced(
        function* (issue: JiraIssue, target: RepoTarget) {
          // The workflow is stored first and also adds the row itself, so a crash in between
          // loses nothing. Adding it here too makes it count for the next scan right away.
          const executionId = yield* JiraTicketWorkflow.execute(
            {
              issueKey: issue.key,
              summary: issue.summary,
              issueUrl: issue.url,
              issueType: issue.issueType,
              target,
            },
            { discard: true },
          );
          const now = yield* DateTime.now;
          yield* readModel.addTicket({
            issueKey: issue.key,
            executionId: NonBlankString.make(executionId),
            summary: issue.summary,
            issueUrl: issue.url,
            stage: { _tag: "PickingUp" },
            startedAt: now,
            updatedAt: now,
          });
        },
        Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
      );

      const refreshJiraProjects = Effect.gen(function* () {
        yield* jira.listProjects.pipe(
          Effect.flatMap((projects) => readModel.saveJiraCatalog(projects, null)),
          Effect.catch(({ message }) => readModel.saveJiraCatalog([], message)),
        );
      }).pipe(Effect.withSpan("Tickets.refreshJiraProjects"));

      const pickJiraProject = Effect.fn("Tickets.pickJiraProject")(function* (
        project: JiraProjectKey,
        name: string,
      ) {
        yield* readModel.pickJiraProject(project, name);
      });

      const removeJiraProject = Effect.fn("Tickets.removeJiraProject")(function* (
        project: JiraProjectKey,
      ) {
        yield* readModel.removeJiraProject(project);
      });

      const syncJiraProject = Effect.fn("Tickets.syncJiraProject")(function* (
        project: JiraProjectKey,
      ) {
        return yield* syncLock.withPermits(1)(
          Effect.gen(function* () {
            const at = yield* DateTime.now;
            const jql = `project = "${project}" ORDER BY updated DESC`;
            const previous = (yield* readModel.pickedJiraProjects).find(
              (item) => item.key === project,
            )?.sync;
            const state: JiraProjectSyncState = yield* jira.search(jql, CACHE_LIMIT).pipe(
              Effect.flatMap((issues) =>
                readModel.replaceProjectJiraIssues(project, issues).pipe(
                  Effect.as<JiraProjectSyncState>({
                    _tag: "Synced",
                    at,
                    issueCount: issues.length,
                    error: null,
                  }),
                ),
              ),
              Effect.catch(({ message }) =>
                Effect.succeed<JiraProjectSyncState>(
                  previous?._tag === "Synced"
                    ? { ...previous, error: message }
                    : { _tag: "SyncFailed", at, error: message },
                ),
              ),
            );
            yield* readModel.setJiraProjectSync(project, state);
            return state;
          }),
        );
      });

      const syncJira = Effect.gen(function* () {
        const at = yield* DateTime.now;
        const picked = yield* readModel.pickedJiraProjects;
        const syncedProjects = picked.filter((item) => item.sync._tag === "Synced");
        if (syncedProjects.length > 0) {
          let total = 0;
          let lastError: string | null = null;
          for (const item of syncedProjects) {
            const result = yield* syncJiraProject(item.key);
            if (result._tag === "Synced") {
              total += result.issueCount;
              if (result.error !== null) lastError = result.error;
            } else if (result._tag === "SyncFailed") {
              lastError = result.error;
            }
          }
          const state: JiraSyncState = {
            _tag: "Synced",
            at,
            issueCount: total,
            error: lastError,
          };
          yield* readModel.saveJiraSync(state);
          return state;
        }
        const projects = config.repositories.map(({ jiraProject }) => jiraProject);
        const jql =
          projects.length > 0
            ? `project in (${projects.map((p) => `"${p}"`).join(", ")}) ORDER BY updated DESC`
            : config.jql;
        const state: JiraSyncState = yield* jira.search(jql, CACHE_LIMIT).pipe(
          Effect.flatMap((issues) =>
            readModel.replaceJiraIssues(issues).pipe(
              Effect.as<JiraSyncState>({
                _tag: "Synced",
                at,
                issueCount: issues.length,
                error: null,
              }),
            ),
          ),
          Effect.catch(({ message }) =>
            Effect.flatMap(readModel.jiraSync, (previous) =>
              Effect.succeed<JiraSyncState>(
                Option.isSome(previous) && previous.value._tag === "Synced"
                  ? { ...previous.value, error: message }
                  : { _tag: "SyncFailed", at, error: message },
              ),
            ),
          ),
        );
        yield* readModel.saveJiraSync(state);
        return state;
      }).pipe(Effect.withSpan("Tickets.syncJira"));

      const scan = Effect.gen(function* () {
        const at = yield* DateTime.now;
        const report = yield* Effect.gen(function* () {
          const issues = yield* jira.search(config.jql, SCAN_LIMIT);
          let active = (yield* readModel.tickets).filter((run) => occupiesAgent(run.stage)).length;
          const started: Array<IssueKey> = [];
          const skipped: Array<{ issueKey: IssueKey; reason: string }> = [];
          for (const issue of issues) {
            if (yield* readModel.isTracked(issue.key)) continue;
            const target = targetFor(issue.key);
            if (Option.isNone(target)) {
              skipped.push({ issueKey: issue.key, reason: noTarget(issue.key) });
            } else if (active >= config.maxActive) {
              skipped.push({
                issueKey: issue.key,
                reason: `Waiting for a free slot (${config.maxActive} at a time)`,
              });
            } else {
              yield* launch(issue, target.value);
              started.push(issue.key);
              active++;
            }
          }
          return { _tag: "ScanCompleted", at, found: issues.length, started, skipped } as const;
        }).pipe(
          Effect.catch(({ message }) =>
            Effect.succeed({ _tag: "ScanFailed", at, error: message } as const),
          ),
        );
        yield* readModel.saveScan(report);
        return report;
      }).pipe(scanLock.withPermits(1), Effect.withSpan("Tickets.scan"));

      const start = Effect.fn("Tickets.start")(function* (key: IssueKey) {
        if (yield* readModel.isTracked(key)) {
          return yield* new ActionRejected({ message: `${key} was already picked up` });
        }
        const target = targetFor(key);
        if (Option.isNone(target)) return yield* new ActionRejected({ message: noTarget(key) });
        const issue = yield* jira
          .get(key)
          .pipe(Effect.mapError(({ message }) => new ActionRejected({ message })));
        yield* launch(issue, target.value);
      });

      const find = Effect.fnUntraced(function* (key: IssueKey) {
        const run = yield* readModel.ticket(key);
        return yield* Option.match(run, {
          onNone: () => Effect.fail(new ActionRejected({ message: `${key} has no run` })),
          onSome: Effect.succeed,
        });
      });

      const complete = <S extends Schema.Constraint>(
        run: TicketRun,
        deferred: DurableDeferred.DurableDeferred<S>,
        value: S["Type"],
      ) =>
        DurableDeferred.succeed(deferred, {
          token: DurableDeferred.tokenFromExecutionId(deferred, {
            workflow: JiraTicketWorkflow,
            executionId: run.executionId,
          }),
          value,
        }).pipe(Effect.provideService(WorkflowEngine.WorkflowEngine, engine));

      const forwardCiFailure = Effect.fn("Tickets.forwardCiFailure")(function* (key: IssueKey) {
        const run = yield* find(key);
        if (run.stage._tag !== "CiFailed") {
          return yield* new ActionRejected({ message: `${key} has no CI failure to send` });
        }
        yield* complete(run, ciDecision(run.stage.round), "forward");
      });

      const retry = Effect.fn("Tickets.retry")(function* (key: IssueKey) {
        const run = yield* find(key);
        const { stage } = run;
        if (stage._tag === "StepFailed") {
          return yield* complete(
            run,
            retryStep(stage.step._tag, stage.round, stage.attempt),
            undefined,
          );
        }
        if (stage._tag === "CiFailed") {
          return yield* complete(run, ciDecision(stage.round), "recheck");
        }
        return yield* new ActionRejected({ message: `${key} has nothing to retry` });
      });

      const cancel = Effect.fn("Tickets.cancel")(function* (key: IssueKey) {
        const run = yield* find(key);
        const { stage } = run;
        if (!isOpen(stage)) {
          return yield* new ActionRejected({ message: `${key} is already finished` });
        }
        // The interrupt is stored before the row closes: a crash in between leaves a stopped
        // run that can be cancelled again, never a running one that looks cancelled.
        yield* engine.interrupt(JiraTicketWorkflow, run.executionId);
        yield* readModel.setStage(key, { _tag: "Cancelled", during: stage });
      });

      return Tickets.of({
        refreshJiraProjects,
        pickJiraProject,
        removeJiraProject,
        syncJiraProject,
        syncJira,
        scan,
        start,
        forwardCiFailure,
        retry,
        cancel,
      });
    }),
  );
}
