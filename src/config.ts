import { Context, Cron, DateTime, Effect, FileSystem, Layer, Path, Result, Schema } from "effect";
import { NonBlankString } from "./domain/common.ts";
import { JiraProjectKey, RepoTarget } from "./domain/ticket.ts";

/** A five-field cron expression, read in this machine's time zone. */
export const parseLocalCron = (expression: string) =>
  Cron.parse(expression, DateTime.zoneMakeLocal());

const CronExpression = NonBlankString.pipe(
  Schema.check(
    Schema.makeFilter((value: string) =>
      Result.isSuccess(parseLocalCron(value)) ? undefined : "a valid cron expression",
    ),
  ),
);

const TicketsConfig = Schema.Struct({
  /** e.g. `https://acme.atlassian.net` */
  jiraSite: NonBlankString,
  /** Every match is picked up without asking, so keep it opt-in, for example with a label. */
  jql: NonBlankString,
  scanCron: CronExpression,
  /** Status a picked-up ticket moves to. */
  inProgressStatus: NonBlankString,
  /** A scan starts no more agents once this many are working. */
  maxActive: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
  repositories: Schema.Array(Schema.Struct({ jiraProject: JiraProjectKey, target: RepoTarget })),
});

const RecapsConfig = Schema.Struct({
  model: NonBlankString,
  azure: Schema.Struct({ organization: NonBlankString, project: NonBlankString }),
  /** Whose PRs to list, as Azure DevOps knows them. */
  userEmail: NonBlankString,
  /** Matched against commit authors by `git log --author`. */
  gitAuthor: NonBlankString,
  /** Folder whose direct children are the git clones to read. */
  workReposRoot: NonBlankString,
  friday: Schema.Struct({
    cron: CronExpression,
    projectName: NonBlankString,
    customer: NonBlankString,
    department: NonBlankString,
    owner: NonBlankString,
  }),
  monthly: Schema.Struct({ cron: CronExpression, projectName: NonBlankString }),
});
export type RecapsConfig = typeof RecapsConfig.Type;

export const AppConfigSchema = Schema.Struct({
  /** The `t3` command, with any leading arguments it needs. */
  t3Command: Schema.NonEmptyArray(NonBlankString),
  desktopNotifications: Schema.Boolean,
  tickets: TicketsConfig,
  recaps: RecapsConfig,
});

export class AppConfigError extends Schema.TaggedError<AppConfigError>()("AppConfigError", {
  message: Schema.String,
}) {}

const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(AppConfigSchema));

export class AppConfig extends Context.Service<AppConfig, typeof AppConfigSchema.Type>()(
  "clankerscode/AppConfig",
) {
  static readonly layerFile = (file: string) =>
    Layer.effect(
      AppConfig,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const text = yield* fs.readFileString(file).pipe(
          Effect.mapError(
            () =>
              new AppConfigError({
                message: `No config at ${path.resolve(file)}. Copy config.example.json there and edit it.`,
              }),
          ),
        );
        return yield* decodeConfig(text).pipe(
          Effect.mapError(
            (cause) => new AppConfigError({ message: `${path.resolve(file)}: ${cause.message}` }),
          ),
        );
      }),
    );
}
