import { Match, Option, Predicate, Schema } from "effect";
import { isDoneStatus, JiraKey, JiraProjectKey, type JiraStatus } from "./jira.ts";

/** Whose work to show. Unassigned is the default: that's where work to pick up lives. */
export const JiraAssigneeFilter = Schema.Literals(["unassigned", "mine", "anyone"]);
export type JiraAssigneeFilter = typeof JiraAssigneeFilter.Type;

/** Work that isn't finished: the default, whatever the project calls its statuses. */
export const JiraNotDone = Schema.TaggedStruct("NotDone", {});
export const JiraAnyStatus = Schema.TaggedStruct("Any", {});
/** Exactly these statuses of the chosen project. */
export const JiraNamedStatuses = Schema.TaggedStruct("Named", {
  names: Schema.NonEmptyArray(Schema.String),
});
export const JiraStatusFilter = Schema.Union([JiraNotDone, JiraAnyStatus, JiraNamedStatuses]);
export type JiraStatusFilter = typeof JiraStatusFilter.Type;

/** The statuses a filter shows ticked, out of the project's own. */
export const tickedStatuses = (
  filter: JiraStatusFilter,
  statuses: ReadonlyArray<JiraStatus>,
): ReadonlyArray<string> =>
  Match.value(filter).pipe(
    Match.tagsExhaustive({
      NotDone: () => statuses.filter((s) => !isDoneStatus(s)).map((s) => s.name),
      Any: () => statuses.map((s) => s.name),
      Named: ({ names }) => names,
    }),
  );

/**
 * The filter after ticking or unticking one status. Ticking every unfinished
 * status is "not done", ticking all is "any", and unticking the last one goes
 * back to "not done".
 */
export const toggleStatus = (
  filter: JiraStatusFilter,
  statuses: ReadonlyArray<JiraStatus>,
  name: string,
): JiraStatusFilter => {
  const ticked = tickedStatuses(filter, statuses);
  const next = ticked.includes(name) ? ticked.filter((n) => n !== name) : [...ticked, name];
  const ordered = statuses.map((s) => s.name).filter((n) => next.includes(n));
  const sameAs = (names: ReadonlyArray<string>) =>
    names.length === ordered.length && names.every((n) => ordered.includes(n));
  const [first, ...rest] = ordered;
  if (Predicate.isUndefined(first) || sameAs(tickedStatuses(JiraNotDone.make({}), statuses))) {
    return JiraNotDone.make({});
  }
  if (sameAs(statuses.map((s) => s.name))) return JiraAnyStatus.make({});
  return JiraNamedStatuses.make({ names: [first, ...rest] });
};

const quoted = (text: string) => `"${text.replace(/["\\]/g, (c) => `\\${c}`)}"`;

/**
 * A search a person sets with clicks, always within one Jira project;
 * `jiraFilterToJql` turns it into JQL.
 */
export const JiraFilter = Schema.Struct({
  project: JiraProjectKey,
  assignee: JiraAssigneeFilter,
  status: JiraStatusFilter,
  /** Words to look for, or a work item key such as `ABC-123`. */
  text: Schema.String,
});
export type JiraFilter = typeof JiraFilter.Type;

export const defaultJiraFilter = (project: JiraProjectKey): JiraFilter => ({
  project,
  assignee: "unassigned",
  status: JiraNotDone.make({}),
  text: "",
});

const asKey = Schema.decodeUnknownOption(JiraKey);

/** Characters JQL's text search treats as operators; as words they only cause errors. */
const RESERVED = /[+\-&|!(){}[\]^~*?\\:"']/g;

/**
 * JQL for a filter, newest activity first. A typed key finds that item alone,
 * whoever has it, as long as it's in the filter's project.
 */
export const jiraFilterToJql = (filter: JiraFilter): string => {
  const project = `project = ${quoted(filter.project)}`;
  const text = filter.text.trim();
  const key = asKey(text.toUpperCase());
  if (Option.isSome(key)) return `${project} AND key = ${key.value}`;
  const words = text.replace(RESERVED, " ").replace(/\s+/g, " ").trim();
  const clauses = [
    project,
    Match.value(filter.assignee).pipe(
      Match.when("unassigned", () => "assignee is EMPTY"),
      Match.when("mine", () => "assignee = currentUser()"),
      Match.when("anyone", () => null),
      Match.exhaustive,
    ),
    Match.value(filter.status).pipe(
      Match.tagsExhaustive({
        // Both: some sites file "Done" under the in-progress category.
        NotDone: () => "status != Done AND statusCategory != Done",
        Any: () => null,
        Named: ({ names }) => `status in (${names.map(quoted).join(", ")})`,
      }),
    ),
    words.length > 0 ? `text ~ "${words}"` : null,
  ].filter(Predicate.isNotNull);
  return `${clauses.join(" AND ")} ORDER BY updated DESC`;
};
