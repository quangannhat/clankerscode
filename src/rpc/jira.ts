import { Schema } from "effect";
import { NonBlankString } from "../harness/schema.ts";
import { ProjectId, WorkTask } from "../orchestrator/schema.ts";

/**
 * A Jira work item key such as `ABC-123`. The pattern also keeps a key from
 * ever reaching `acli` as something it would read as a flag.
 */
export const JiraKey = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/)),
  Schema.brand("JiraKey"),
);
export type JiraKey = typeof JiraKey.Type;

/** A Jira project key such as `ABC`. */
export const JiraProjectKey = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[A-Z][A-Z0-9_]*$/)),
  Schema.brand("JiraProjectKey"),
);
export type JiraProjectKey = typeof JiraProjectKey.Type;

export const JiraProject = Schema.Struct({ key: JiraProjectKey, name: Schema.String });
export type JiraProject = typeof JiraProject.Type;

export const JiraProjectList = Schema.Struct({
  /** The ones you looked at lately in Jira, most recent first. */
  recent: Schema.Array(JiraProject),
  /** Every project you can see, by name. */
  all: Schema.Array(JiraProject),
});
export type JiraProjectList = typeof JiraProjectList.Type;

/**
 * Browser-safe contract for pulling Jira work items into a project. The server
 * talks to Jira through the Atlassian CLI (`acli`) the user is signed in to.
 */
export const JiraIssue = Schema.Struct({
  key: JiraKey,
  summary: Schema.String,
  /** Jira's own status name, shown as-is; imported tasks always start as `todo`. */
  status: Schema.String,
  issueType: Schema.String,
  /** Display name; null when nobody has it yet. */
  assignee: Schema.NullOr(Schema.String),
  /** Null when the Jira site could not be determined. */
  url: Schema.NullOr(NonBlankString),
});
export type JiraIssue = typeof JiraIssue.Type;

/** A work item with its description, for previewing and importing. */
export const JiraIssueDetail = Schema.Struct({
  ...JiraIssue.fields,
  /** Markdown-ish text converted from Jira's rich text. */
  description: Schema.String,
});
export type JiraIssueDetail = typeof JiraIssueDetail.Type;

export const JiraSearchResult = Schema.Struct({
  jql: Schema.String,
  issues: Schema.Array(JiraIssue),
  /** The search hit the result limit, so there may be more. */
  truncated: Schema.Boolean,
});
export type JiraSearchResult = typeof JiraSearchResult.Type;

export const ImportJiraIssuesInput = Schema.Struct({
  projectId: ProjectId,
  keys: Schema.NonEmptyArray(JiraKey),
});
export type ImportJiraIssuesInput = typeof ImportJiraIssuesInput.Type;

export const JiraImportResult = Schema.Struct({
  /** New tasks, in the order their keys were given. */
  imported: Schema.Array(WorkTask),
  /** Keys this project already had a task for, left untouched. */
  alreadyImported: Schema.Array(JiraKey),
});
export type JiraImportResult = typeof JiraImportResult.Type;

/** `acli` is missing, signed out, or rejected the request (bad JQL, unknown key). */
export class JiraUnavailable extends Schema.TaggedError<JiraUnavailable>()("JiraUnavailable", {
  message: Schema.String,
}) {}
