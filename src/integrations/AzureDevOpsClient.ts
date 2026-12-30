import { Context, DateTime, Effect, Layer, Option, Predicate, Schema } from "effect";
import { type AzureRepository, type CiCheck, PrId, type PullRequestRef } from "../domain/ticket.ts";
import { CommandRunner, decodeOutput, type IntegrationError } from "./CommandRunner.ts";

/** Azure DevOps rejects a longer PR description. */
const MAX_DESCRIPTION_CHARS = 4000;

export interface PullRequestStatus {
  readonly state: "active" | "completed" | "abandoned";
  readonly checks: ReadonlyArray<CiCheck>;
}

export interface PullRequestSummary {
  readonly prId: PrId;
  readonly title: string;
  readonly status: string;
  readonly repository: string;
  readonly created: DateTime.Utc;
  readonly closed: Option.Option<DateTime.Utc>;
}

const Instant = Schema.DateTimeUtcFromString;
const AzPr = Schema.Struct({ pullRequestId: PrId });
const AzPrState = Schema.Struct({ status: Schema.Literals(["active", "completed", "abandoned"]) });
const AzPrListItem = Schema.Struct({
  pullRequestId: PrId,
  title: Schema.String,
  status: Schema.String,
  creationDate: Instant,
  closedDate: Schema.optionalKey(Schema.NullOr(Instant)),
  repository: Schema.Struct({ name: Schema.String }),
});
const AzBuild = Schema.Struct({
  id: Schema.Int,
  status: Schema.String,
  result: Schema.NullOr(Schema.String),
  queueTime: Instant,
  definition: Schema.Struct({ name: Schema.String }),
});
type AzBuild = typeof AzBuild.Type;
const AzStatus = Schema.Struct({
  id: Schema.Int,
  state: Schema.String,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  targetUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  creationDate: Instant,
  context: Schema.Struct({
    name: Schema.String,
    genre: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
});
type AzStatus = typeof AzStatus.Type;
const AzTimeline = Schema.Struct({
  records: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      name: Schema.String,
      result: Schema.optionalKey(Schema.NullOr(Schema.String)),
      issues: Schema.optionalKey(
        Schema.NullOr(
          Schema.Array(
            Schema.Struct({
              type: Schema.String,
              message: Schema.optionalKey(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
      ),
    }),
  ),
});

const decodePr = decodeOutput("az", AzPr);
const decodePrs = decodeOutput("az", Schema.Array(AzPr));
const decodePrState = decodeOutput("az", AzPrState);
const decodePrList = decodeOutput("az", Schema.Array(AzPrListItem));
const decodeBuilds = decodeOutput("az", Schema.Array(AzBuild));
const decodeStatuses = decodeOutput("az", Schema.Struct({ value: Schema.Array(AzStatus) }));
const decodeTimeline = decodeOutput("az", AzTimeline);

const buildState = (build: AzBuild): CiCheck["state"] => {
  if (build.status !== "completed") return "pending";
  return build.result === "succeeded" || build.result === "partiallySucceeded"
    ? "passed"
    : "failed";
};

/** `notApplicable` and `notSet` say nothing about the PR, so they are not checks. */
const statusState = (status: AzStatus): Option.Option<CiCheck["state"]> => {
  switch (status.state) {
    case "pending":
      return Option.some("pending");
    case "succeeded":
      return Option.some("passed");
    case "failed":
    case "error":
      return Option.some("failed");
    default:
      return Option.none();
  }
};

/** Re-runs add rows with a higher id, so only the newest row of each check counts. */
const newestPer = <A extends { readonly id: number }>(
  rows: ReadonlyArray<A>,
  name: (row: A) => string,
): ReadonlyArray<A> => {
  const newest = new Map<string, A>();
  for (const row of rows) {
    const current = newest.get(name(row));
    if (Predicate.isUndefined(current) || current.id < row.id) newest.set(name(row), row);
  }
  return [...newest.values()];
};

const statusName = (status: AzStatus): string =>
  Predicate.isString(status.context.genre)
    ? `${status.context.genre}/${status.context.name}`
    : status.context.name;

export class AzureDevOpsClient extends Context.Service<
  AzureDevOpsClient,
  {
    /** Adopts the branch's active PR when there is one, so repeating never opens a second. */
    readonly openPullRequest: (options: {
      readonly repository: AzureRepository;
      readonly sourceBranch: string;
      readonly targetBranch: string;
      readonly title: string;
      readonly description: string;
    }) => Effect.Effect<PullRequestRef, IntegrationError>;
    /**
     * PR state and its checks: Azure PR builds plus statuses other CI systems post on the PR.
     * `since` leaves out results from before the last push.
     */
    readonly pullRequestStatus: (
      repository: AzureRepository,
      prId: PrId,
      since: Option.Option<DateTime.Utc>,
    ) => Effect.Effect<PullRequestStatus, IntegrationError>;
    readonly listPullRequests: (options: {
      readonly organization: string;
      readonly project: string;
      readonly role: "creator" | "reviewer";
      readonly email: string;
    }) => Effect.Effect<ReadonlyArray<PullRequestSummary>, IntegrationError>;
  }
>()("clankerscode/integrations/AzureDevOpsClient") {
  static readonly layer = Layer.effect(
    AzureDevOpsClient,
    Effect.gen(function* () {
      const runner = yield* CommandRunner;
      const az = (organization: string, ...args: ReadonlyArray<string>) =>
        runner.run({ command: "az", args: [...args, "--org", organization, "-o", "json"] });

      const webUrl = (repository: AzureRepository, path: string) =>
        `${repository.organization.replace(/\/+$/, "")}/${encodeURIComponent(repository.project)}/${path}`;
      const toRef = (repository: AzureRepository, prId: PrId): PullRequestRef => ({
        prId,
        url: webUrl(
          repository,
          `_git/${encodeURIComponent(repository.repository)}/pullrequest/${prId}`,
        ),
      });

      const openPullRequest = Effect.fn("AzureDevOpsClient.openPullRequest")(function* (options: {
        readonly repository: AzureRepository;
        readonly sourceBranch: string;
        readonly targetBranch: string;
        readonly title: string;
        readonly description: string;
      }) {
        const { repository } = options;
        const scope = ["--project", repository.project, "--repository", repository.repository];
        const [existing] = yield* az(
          repository.organization,
          "repos",
          "pr",
          "list",
          ...scope,
          "--source-branch",
          options.sourceBranch,
          "--status",
          "active",
        ).pipe(Effect.flatMap(decodePrs));
        if (Predicate.isNotUndefined(existing)) return toRef(repository, existing.pullRequestId);
        const created = yield* az(
          repository.organization,
          "repos",
          "pr",
          "create",
          ...scope,
          "--source-branch",
          options.sourceBranch,
          "--target-branch",
          options.targetBranch,
          "--title",
          options.title,
          "--description",
          options.description.slice(0, MAX_DESCRIPTION_CHARS),
        ).pipe(Effect.flatMap(decodePr));
        return toRef(repository, created.pullRequestId);
      });

      /** The failed tasks and their error lines, which is what an agent needs to start fixing. */
      const failedTasks = (repository: AzureRepository, buildId: number) =>
        az(
          repository.organization,
          "devops",
          "invoke",
          "--area",
          "build",
          "--resource",
          "Timeline",
          "--route-parameters",
          `project=${repository.project}`,
          `buildId=${buildId}`,
          "--api-version",
          "7.1",
        ).pipe(
          Effect.flatMap(decodeTimeline),
          Effect.map(({ records }) =>
            records
              .filter((record) => record.type === "Task" && record.result === "failed")
              .map((record) => {
                const errors = (record.issues ?? [])
                  .filter((issue) => issue.type === "error")
                  .map((issue) => issue.message ?? "");
                return [record.name, ...errors].join(": ");
              })
              .join("\n"),
          ),
          Effect.orElseSucceed(() => "The build log could not be read."),
        );

      const pullRequestStatus = Effect.fn("AzureDevOpsClient.pullRequestStatus")(function* (
        repository: AzureRepository,
        prId: PrId,
        since: Option.Option<DateTime.Utc>,
      ) {
        const { organization, project } = repository;
        const [pr, builds, statuses] = yield* Effect.all(
          [
            az(organization, "repos", "pr", "show", "--id", String(prId)).pipe(
              Effect.flatMap(decodePrState),
            ),
            az(
              organization,
              "pipelines",
              "runs",
              "list",
              "--project",
              project,
              "--branch",
              `refs/pull/${prId}/merge`,
            ).pipe(Effect.flatMap(decodeBuilds)),
            az(
              organization,
              "devops",
              "invoke",
              "--area",
              "git",
              "--resource",
              "pullRequestStatuses",
              "--route-parameters",
              `project=${project}`,
              `repositoryId=${repository.repository}`,
              `pullRequestId=${prId}`,
              "--api-version",
              "7.1",
            ).pipe(Effect.flatMap(decodeStatuses)),
          ],
          { concurrency: "unbounded" },
        );
        const isCurrent = (at: DateTime.Utc) =>
          Option.match(since, {
            onNone: () => true,
            onSome: (cutoff) => DateTime.isGreaterThanOrEqualTo(at, cutoff),
          });
        const buildChecks = yield* Effect.forEach(
          newestPer(
            builds.filter((build) => isCurrent(build.queueTime)),
            (build) => build.definition.name,
          ),
          (build) => {
            const state = buildState(build);
            const check = {
              name: build.definition.name,
              state,
              url: webUrl(repository, `_build/results?buildId=${build.id}`),
            };
            return state === "failed"
              ? Effect.map(failedTasks(repository, build.id), (details) => ({ ...check, details }))
              : Effect.succeed({ ...check, details: build.result ?? build.status });
          },
        );
        const statusChecks = newestPer(
          statuses.value.filter((status) => isCurrent(status.creationDate)),
          statusName,
        ).flatMap((status) =>
          Option.match(statusState(status), {
            onNone: () => [],
            onSome: (state) => [
              {
                name: statusName(status),
                state,
                url: status.targetUrl ?? null,
                details: status.description ?? "",
              },
            ],
          }),
        );
        return { state: pr.status, checks: [...buildChecks, ...statusChecks] };
      });

      const listPullRequests = Effect.fn("AzureDevOpsClient.listPullRequests")(function* (options: {
        readonly organization: string;
        readonly project: string;
        readonly role: "creator" | "reviewer";
        readonly email: string;
      }) {
        const rows = yield* az(
          options.organization,
          "repos",
          "pr",
          "list",
          "--project",
          options.project,
          `--${options.role}`,
          options.email,
          "--status",
          "all",
          "--top",
          "100",
        ).pipe(Effect.flatMap(decodePrList));
        return rows.map((row) => ({
          prId: row.pullRequestId,
          title: row.title,
          status: row.status,
          repository: row.repository.name,
          created: row.creationDate,
          closed: Option.fromNullishOr(row.closedDate),
        }));
      });

      return AzureDevOpsClient.of({ openPullRequest, pullRequestStatus, listPullRequests });
    }),
  );
}
