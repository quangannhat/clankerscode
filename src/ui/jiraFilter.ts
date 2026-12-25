import { Match, Option, Predicate, Schema } from "effect";
import { JiraKey, JiraProjectKey } from "../rpc/jira.ts";

/** Whose work to show. Unassigned is the default: that's where work to pick up lives. */
export const JiraAssigneeFilter = Schema.Literals(["unassigned", "mine", "anyone"]);
export type JiraAssigneeFilter = typeof JiraAssigneeFilter.Type;

/** By status name: `statusCategory` is unreliable across Jira sites, "Done" is not. */
export const JiraStatusFilter = Schema.Literals(["open", "done", "any"]);
export type JiraStatusFilter = typeof JiraStatusFilter.Type;

/** A search a person can set with clicks; `jiraFilterToJql` turns it into JQL. */
export const JiraFilter = Schema.Struct({
  /** Null searches every project you can see. */
  project: Schema.NullOr(JiraProjectKey),
  assignee: JiraAssigneeFilter,
  status: JiraStatusFilter,
  /** Words to look for, or a work item key such as `ABC-123`. */
  text: Schema.String,
});
export type JiraFilter = typeof JiraFilter.Type;

export const defaultJiraFilter = (project: JiraProjectKey | null): JiraFilter => ({
  project,
  assignee: "unassigned",
  status: "open",
  text: "",
});

const asKey = Schema.decodeUnknownOption(JiraKey);

/** Characters JQL's text search treats as operators; as words they only cause errors. */
const RESERVED = /[+\-&|!(){}[\]^~*?\\:"']/g;

/**
 * JQL for a filter, newest activity first. A typed key finds that item alone,
 * whoever has it. Jira refuses a search with no restriction at all, so an
 * empty filter looks at the last 90 days.
 */
export const jiraFilterToJql = (filter: JiraFilter): string => {
  const text = filter.text.trim();
  const key = asKey(text.toUpperCase());
  if (Option.isSome(key)) return `key = ${key.value}`;
  const words = text.replace(RESERVED, " ").replace(/\s+/g, " ").trim();
  const clauses = [
    Predicate.isNull(filter.project) ? null : `project = "${filter.project}"`,
    Match.value(filter.assignee).pipe(
      Match.when("unassigned", () => "assignee is EMPTY"),
      Match.when("mine", () => "assignee = currentUser()"),
      Match.when("anyone", () => null),
      Match.exhaustive,
    ),
    Match.value(filter.status).pipe(
      Match.when("open", () => "status != Done"),
      Match.when("done", () => "status = Done"),
      Match.when("any", () => null),
      Match.exhaustive,
    ),
    words.length > 0 ? `text ~ "${words}"` : null,
  ].filter(Predicate.isNotNull);
  const where = clauses.length > 0 ? clauses.join(" AND ") : "updated >= -90d";
  return `${where} ORDER BY updated DESC`;
};
