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

/** Jira's grouping of statuses: to do, in progress, done. Sites don't always use it well. */
export const JiraStatusCategory = Schema.Literals(["new", "indeterminate", "done", "unknown"]);
export type JiraStatusCategory = typeof JiraStatusCategory.Type;

/** A status a Jira project's work items use. */
export const JiraStatus = Schema.Struct({ name: Schema.String, category: JiraStatusCategory });
export type JiraStatus = typeof JiraStatus.Type;

/**
 * Finished work, by Jira's category or by the name "Done": some sites keep
 * "Done" in the in-progress category.
 */
export const isDoneStatus = (status: JiraStatus): boolean =>
  status.category === "done" || status.name.trim().toLowerCase() === "done";

/**
 * Browser-safe contract for pulling Jira work items into a project. The server
 * talks to Jira through the Atlassian CLI (`acli`) the user is signed in to.
 */
export const JiraIssue = Schema.Struct({
  key: JiraKey,
  summary: Schema.String,
  /** Jira's own status name, shown as-is; imported tasks always start as `todo`. */
  status: Schema.String,
  statusCategory: JiraStatusCategory,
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

/** Where a result came from: this machine's copy of a linked project, or Jira itself. */
export const JiraFromCopy = Schema.TaggedStruct("Local", {
  /** Epoch milliseconds of the copy's last sync. */
  syncedAt: Schema.Number,
});
export const JiraFromJira = Schema.TaggedStruct("Live", {});
export const JiraResultSource = Schema.Union([JiraFromCopy, JiraFromJira]);
export type JiraResultSource = typeof JiraResultSource.Type;

export const JiraSearchResult = Schema.Struct({
  /** The JQL the search stands for in Jira; live searches are cached by it. */
  jql: Schema.String,
  issues: Schema.Array(JiraIssue),
  /** The search hit the result limit, so there may be more. */
  truncated: Schema.Boolean,
  source: JiraResultSource,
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

/**
 * The local copy of one Jira project's work items. Only projects linked to a
 * clankerscode project are copied.
 */
export const JiraCopyWaiting = Schema.TaggedStruct("Waiting", {});
/** The first copy is being made; searches go to Jira until it lands. */
export const JiraCopying = Schema.TaggedStruct("Copying", {});
export const JiraCopyFailed = Schema.TaggedStruct("CopyFailed", { message: Schema.String });
export const JiraCopyReady = Schema.TaggedStruct("Ready", {
  /** Epoch milliseconds. */
  syncedAt: Schema.Number,
  issueCount: Schema.Number,
  /** A sync is running now. */
  refreshing: Schema.Boolean,
  /** Why the latest sync failed; the copy from `syncedAt` is still used. */
  lastError: Schema.NullOr(Schema.String),
});
export const JiraCopyState = Schema.Union([
  JiraCopyWaiting,
  JiraCopying,
  JiraCopyFailed,
  JiraCopyReady,
]);
export type JiraCopyState = typeof JiraCopyState.Type;

export const JiraLink = Schema.Struct({ jiraProject: JiraProjectKey, copy: JiraCopyState });
export type JiraLink = typeof JiraLink.Type;

/** A Jira project the repository's commits and branches mention. */
export const JiraSuggestion = Schema.Struct({
  jiraProject: JiraProjectKey,
  mentions: Schema.Number,
});
export type JiraSuggestion = typeof JiraSuggestion.Type;

/** Which Jira projects a clankerscode project keeps synced, and which it might. */
export const JiraLinkOverview = Schema.Struct({
  projectId: ProjectId,
  links: Schema.Array(JiraLink),
  /** Not linked and never unlinked here, most mentioned first. */
  suggestions: Schema.Array(JiraSuggestion),
});
export type JiraLinkOverview = typeof JiraLinkOverview.Type;

export const JiraLinkInput = Schema.Struct({ projectId: ProjectId, jiraProject: JiraProjectKey });
export type JiraLinkInput = typeof JiraLinkInput.Type;

/** A copy finished syncing, or failed to: screens showing it should look again. */
export const JiraCopyChanged = Schema.Struct({ jiraProject: JiraProjectKey });
export type JiraCopyChanged = typeof JiraCopyChanged.Type;

/** `acli` is missing, signed out, or rejected the request (bad JQL, unknown key). */
export class JiraUnavailable extends Schema.TaggedError<JiraUnavailable>()("JiraUnavailable", {
  message: Schema.String,
}) {}
