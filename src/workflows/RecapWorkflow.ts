import { DateTime, Effect, FileSystem, Option, Path, Schema } from "effect";
import { Activity, Workflow } from "effect/workflow";
import { AppConfig } from "../config.ts";
import { Timestamp } from "../domain/common.ts";
import { RecapId, RecapOutput, RecapRunId, type RecapState } from "../domain/recap.ts";
import { HeadlessLlm } from "../harness/HeadlessLlm.ts";
import { AzureDevOpsClient, type PullRequestSummary } from "../integrations/AzureDevOpsClient.ts";
import { GitClient } from "../integrations/GitClient.ts";
import { JiraClient } from "../integrations/JiraClient.ts";
import { ReadModel } from "../runtime/ReadModel.ts";
import { cleanTsv, RECAPS } from "./recaps.ts";

/** Gathers recent work, then has a model turn it into rows to paste into Excel. */
export const RecapWorkflow = Workflow.make("RecapWorkflow", {
  payload: {
    recapId: RecapId,
    runId: RecapRunId,
    /** End of the period covered: the scheduled time, even when the run starts late. */
    at: Timestamp,
  },
  idempotencyKey: ({ runId }) => runId,
});

class RecapError extends Schema.TaggedError<RecapError>()("RecapError", {
  message: Schema.String,
}) {}

const GatheredWork = Schema.Struct({
  text: Schema.String,
  warnings: Schema.Array(Schema.String),
});

interface Source {
  readonly title: string;
  readonly lines: Effect.Effect<ReadonlyArray<string>, { readonly message: string }>;
}

const prLine = (pr: PullRequestSummary): string => {
  const date = DateTime.formatIsoDate(Option.getOrElse(pr.closed, () => pr.created));
  return `- #${pr.prId} [${pr.status}] (${pr.repository}, ${date}) ${pr.title}`;
};

const gather = Effect.fn("RecapWorkflow.gather")(function* (recapId: RecapId, at: DateTime.Utc) {
  const { recaps: config } = yield* AppConfig;
  const jira = yield* JiraClient;
  const azure = yield* AzureDevOpsClient;
  const git = yield* GitClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const { lookbackDays } = RECAPS[recapId];
  const local = DateTime.setZone(at, DateTime.zoneMakeLocal());
  const cutoff = DateTime.subtract(local, { days: lookbackDays });
  const since = DateTime.formatIsoDate(cutoff);

  const pullRequests = (role: "creator" | "reviewer") =>
    azure
      .listPullRequests({ ...config.azure, role, email: config.userEmail })
      .pipe(
        Effect.map((prs) =>
          prs
            .filter(
              (pr) =>
                pr.status === "active" ||
                DateTime.isGreaterThanOrEqualTo(pr.created, cutoff) ||
                Option.exists(pr.closed, (closed) =>
                  DateTime.isGreaterThanOrEqualTo(closed, cutoff),
                ),
            )
            .map(prLine),
        ),
      );

  const commits = Effect.gen(function* () {
    const names = (yield* fs.readDirectory(config.workReposRoot)).toSorted();
    // The same commit shows up in every worktree and clone of a repository.
    const seen = new Set<string>();
    const sections: Array<string> = [];
    for (const name of names) {
      const repositoryPath = path.join(config.workReposRoot, name);
      if (!(yield* fs.exists(path.join(repositoryPath, ".git")))) continue;
      const lines = yield* git.commitsSince({ repositoryPath, author: config.gitAuthor, since });
      const fresh = lines.filter((line) => {
        const hash = line.split("|", 1)[0] ?? line;
        return !seen.has(hash) && seen.add(hash);
      });
      if (fresh.length > 0) sections.push(`### ${name}`, ...fresh.map((line) => `- ${line}`));
    }
    return sections;
  });

  const sources: ReadonlyArray<Source> = [
    {
      title: "Jira tickets assigned to me",
      lines: jira
        .search(`assignee = currentUser() AND updated >= "${since}" ORDER BY updated DESC`, 100)
        .pipe(
          Effect.map((issues) =>
            issues.map((issue) => `- ${issue.key} [${issue.status}] ${issue.summary}`),
          ),
        ),
    },
    { title: "Pull requests authored", lines: pullRequests("creator") },
    { title: "Pull requests reviewed", lines: pullRequests("reviewer") },
    { title: "Git commits", lines: commits },
  ];

  const results = yield* Effect.forEach(
    sources,
    ({ title, lines }) =>
      lines.pipe(
        Effect.map((found) => ({
          section: `## ${title}\n${found.length > 0 ? found.join("\n") : "(none)"}`,
          warnings: [],
        })),
        Effect.catch((error) =>
          Effect.succeed({
            section: `## ${title}\n(unavailable)`,
            warnings: [`${title}: ${error.message}`],
          }),
        ),
      ),
    { concurrency: "unbounded" },
  );
  const warnings = results.flatMap((result): ReadonlyArray<string> => result.warnings);
  if (warnings.length === sources.length) {
    return yield* new RecapError({ message: `No source could be read. ${warnings.join("; ")}` });
  }
  return {
    text: [
      `# Raw activity, ${since} to ${DateTime.formatIsoDate(local)}`,
      ...results.map((result) => result.section),
    ].join("\n\n"),
    warnings,
  };
});

export const RecapWorkflowLayer = RecapWorkflow.toLayer(
  Effect.fnUntraced(function* ({ recapId, runId, at }) {
    const { recaps: config } = yield* AppConfig;
    const readModel = yield* ReadModel;
    const llm = yield* HeadlessLlm;
    const definition = RECAPS[recapId];
    const save = (state: RecapState) =>
      readModel.saveRecap({ runId, recapId, startedAt: at, state });

    yield* Effect.gen(function* () {
      const work = yield* Activity.make({
        name: "gather",
        success: GatheredWork,
        error: RecapError,
        execute: save({ _tag: "Gathering" }).pipe(Effect.andThen(gather(recapId, at))),
      });
      yield* Activity.make({
        name: "format",
        error: RecapError,
        execute: Effect.gen(function* () {
          yield* save({ _tag: "Formatting" });
          const answer = yield* llm.complete({
            model: config.model,
            instructions: definition.instructions(
              config,
              DateTime.setZone(at, DateTime.zoneMakeLocal()),
            ),
            input: work.text,
          });
          const { tsv, warnings } = cleanTsv(definition, answer);
          if (tsv.length === 0) {
            return yield* new RecapError({ message: "The model returned no rows" });
          }
          yield* save({
            _tag: "Succeeded",
            output: RecapOutput.make({ tsv, warnings: [...work.warnings, ...warnings] }),
            finishedAt: yield* DateTime.now,
          });
        }).pipe(Effect.mapError(({ message }) => new RecapError({ message }))),
      });
    }).pipe(
      Effect.catch(({ message }) =>
        Activity.make({
          name: "fail",
          execute: Effect.flatMap(DateTime.now, (finishedAt) =>
            save({ _tag: "Failed", error: message, finishedAt }),
          ),
        }),
      ),
    );
  }),
);
