import { Context, Effect, Layer, Schema } from "effect";
import { AppConfig } from "../config.ts";
import { IssueKey, JiraIssue, JiraProjectInfo, JiraProjectKey } from "../domain/ticket.ts";
import { CommandRunner, decodeOutput, IntegrationError } from "./CommandRunner.ts";

const FIELDS = "key,summary,status,issuetype,assignee";

const AcliProject = Schema.Struct({
  key: JiraProjectKey,
  name: Schema.String,
});
const decodeProjects = decodeOutput("acli", Schema.Array(AcliProject));

const toStatusCategory = (key: string | null | undefined) => {
  switch (key) {
    case "new":
    case "indeterminate":
    case "done":
      return key;
    default:
      return "unknown" as const;
  }
};

const AcliIssue = Schema.Struct({
  key: IssueKey,
  fields: Schema.Struct({
    summary: Schema.NullOr(Schema.String),
    status: Schema.Struct({
      name: Schema.String,
      statusCategory: Schema.optionalKey(
        Schema.NullOr(Schema.Struct({ key: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
      ),
    }),
    issuetype: Schema.optionalKey(Schema.NullOr(Schema.Struct({ name: Schema.String }))),
    assignee: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          displayName: Schema.optionalKey(Schema.NullOr(Schema.String)),
          emailAddress: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  }),
});
const decodeIssues = decodeOutput("acli", Schema.Array(AcliIssue));
const decodeIssue = decodeOutput("acli", AcliIssue);

/** Jira through the Atlassian CLI the user is already signed in to. */
export class JiraClient extends Context.Service<
  JiraClient,
  {
    readonly listProjects: Effect.Effect<ReadonlyArray<JiraProjectInfo>, IntegrationError>;
    readonly search: (
      jql: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<JiraIssue>, IntegrationError>;
    readonly get: (key: IssueKey) => Effect.Effect<JiraIssue, IntegrationError>;
    /** Assigns the ticket to the signed-in user and moves it to in progress. Safe to repeat. */
    readonly pickUp: (key: IssueKey) => Effect.Effect<void, IntegrationError>;
  }
>()("clankerscode/integrations/JiraClient") {
  static readonly layer = Layer.effect(
    JiraClient,
    Effect.gen(function* () {
      const { tickets } = yield* AppConfig;
      const runner = yield* CommandRunner;
      const workitem = (...args: ReadonlyArray<string>) =>
        runner.run({ command: "acli", args: ["jira", "workitem", ...args] });

      const toIssue = (raw: typeof AcliIssue.Type): JiraIssue => ({
        key: raw.key,
        summary: raw.fields.summary?.trim() ?? "",
        status: raw.fields.status.name,
        statusCategory: toStatusCategory(raw.fields.status.statusCategory?.key),
        issueType: raw.fields.issuetype?.name ?? "Task",
        assignee: raw.fields.assignee?.displayName?.trim() || null,
        assigneeEmail: raw.fields.assignee?.emailAddress?.trim() || null,
        url: `${tickets.jiraSite.replace(/\/+$/, "")}/browse/${raw.key}`,
      });

      const listProjects = Effect.fn("JiraClient.listProjects")(function* () {
        const stdout = yield* runner.run({
          command: "acli",
          args: ["jira", "project", "list", "--paginate", "--json"],
        });
        const decoded = yield* decodeProjects(stdout);
        return [...decoded].sort((a, b) => a.key.localeCompare(b.key));
      })();

      const search = Effect.fn("JiraClient.search")(function* (jql: string, limit: number) {
        const stdout = yield* workitem(
          "search",
          "--jql",
          jql,
          "--fields",
          FIELDS,
          "--limit",
          String(limit),
          "--json",
        );
        return (yield* decodeIssues(stdout)).map(toIssue);
      });

      const get = Effect.fn("JiraClient.get")(function* (key: IssueKey) {
        const stdout = yield* workitem("view", key, "--fields", FIELDS, "--json");
        return toIssue(yield* decodeIssue(stdout));
      });

      const pickUp = Effect.fn("JiraClient.pickUp")(function* (key: IssueKey) {
        const status = tickets.inProgressStatus;
        const isThere = (issue: JiraIssue) => issue.status.toLowerCase() === status.toLowerCase();
        yield* workitem("assign", "--key", key, "--assignee", "@me", "--yes");
        if (isThere(yield* get(key))) return;
        yield* workitem("transition", "--key", key, "--status", status, "--yes");
        // acli can report a refused transition and still exit 0.
        const after = yield* get(key);
        if (!isThere(after)) {
          return yield* new IntegrationError({
            tool: "acli",
            message: `${key} is still "${after.status}" after moving it to "${status}"`,
          });
        }
      });

      return JiraClient.of({ listProjects, search, get, pickUp });
    }),
  );
}
