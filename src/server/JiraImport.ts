import { Clock, Effect, Predicate } from "effect";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { ExternalTaskSource, UserActor, type WorkTask } from "../orchestrator/schema.ts";
import type {
  ImportJiraIssuesInput,
  JiraImportResult,
  JiraIssueDetail,
  JiraKey,
} from "../rpc/jira.ts";
import { JiraMirror } from "./JiraMirror.ts";

const jiraKeyOf = (task: WorkTask): string | null =>
  task.source._tag === "External" && task.source.provider === "jira"
    ? task.source.externalKey
    : null;

const sourceOf = (issue: JiraIssueDetail, syncedAt: number) =>
  Predicate.isNull(issue.url)
    ? ExternalTaskSource.make({ provider: "jira", externalKey: issue.key, syncedAt })
    : ExternalTaskSource.make({
        provider: "jira",
        externalKey: issue.key,
        url: issue.url,
        syncedAt,
      });

/**
 * Turns Jira work items into `todo` tasks of a project, one per key. Keys the
 * project already has a task for are skipped, so importing twice is harmless.
 * Every item is fetched before any task is created: one bad key imports nothing.
 * Importing from a Jira project links it, so it's kept synced from then on.
 */
export const importJiraIssues = Effect.fn("importJiraIssues")(function* (
  input: ImportJiraIssuesInput,
) {
  const orch = yield* Orchestrator;
  const jira = yield* JiraMirror;
  const existing = new Set(
    (yield* orch.listWorkTasks())
      .filter((task) => task.projectId === input.projectId)
      .map(jiraKeyOf)
      .filter(Predicate.isNotNull),
  );
  const keys: ReadonlyArray<JiraKey> = [...new Set(input.keys)];
  const fresh = keys.filter((key) => !existing.has(key));
  const details = yield* Effect.forEach(fresh, (key) => jira.get(key), { concurrency: 4 });
  const syncedAt = yield* Clock.currentTimeMillis;
  const imported = yield* Effect.forEach(details, (issue) =>
    orch.createWorkTask(
      {
        projectId: input.projectId,
        title: issue.summary.trim().length > 0 ? issue.summary : issue.key,
        description: issue.description,
        source: sourceOf(issue, syncedAt),
      },
      UserActor.make({}),
    ),
  );
  yield* jira.noteImported(input.projectId, keys);
  const result: JiraImportResult = {
    imported,
    alreadyImported: keys.filter((key) => existing.has(key)),
  };
  return result;
});
