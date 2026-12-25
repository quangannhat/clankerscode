import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import { JiraProjectKey, type JiraStatus } from "./jira.ts";
import {
  defaultJiraFilter,
  type JiraFilter,
  jiraFilterToJql,
  tickedStatuses,
  toggleStatus,
} from "./jiraFilter.ts";

const ANY = { _tag: "Any" } as const;
const NOT_DONE = { _tag: "NotDone" } as const;

const project = Schema.decodeUnknownSync(JiraProjectKey)("ABC");

describe("jiraFilterToJql", () => {
  it("defaults to open, unassigned work in the chosen project", () => {
    expect(jiraFilterToJql(defaultJiraFilter(project))).toBe(
      'project = "ABC" AND assignee is EMPTY AND status != Done AND statusCategory != Done ORDER BY updated DESC',
    );
  });

  it("maps each choice to its clause", () => {
    const base = defaultJiraFilter(null);
    expect(
      jiraFilterToJql({
        ...base,
        project,
        assignee: "mine",
        status: { _tag: "Named", names: ["In Review", 'Say "hi"'] },
      }),
    ).toBe(
      'project = "ABC" AND assignee = currentUser() AND status in ("In Review", "Say \\"hi\\"") ORDER BY updated DESC',
    );
    expect(jiraFilterToJql({ ...base, assignee: "anyone", status: ANY, text: "x" })).toBe(
      'text ~ "x" ORDER BY updated DESC',
    );
  });

  it("searches words, strips JQL operators, and jumps straight to a typed key", () => {
    const base: JiraFilter = { ...defaultJiraFilter(null), assignee: "anyone", status: ANY };
    expect(jiraFilterToJql({ ...base, text: '  sync-down "batch" (edge)* ' })).toBe(
      'text ~ "sync down batch edge" ORDER BY updated DESC',
    );
    // a key finds that item whatever the other filters say
    expect(jiraFilterToJql({ ...defaultJiraFilter(project), text: " abc-12 " })).toBe(
      "key = ABC-12",
    );
    expect(jiraFilterToJql({ ...base, text: '"' })).toBe("updated >= -90d ORDER BY updated DESC");
  });

  it("keeps a filter with nothing set bounded, since Jira refuses unbounded searches", () => {
    expect(jiraFilterToJql({ project: null, assignee: "anyone", status: ANY, text: "" })).toBe(
      "updated >= -90d ORDER BY updated DESC",
    );
  });
});

describe("status chips", () => {
  const statuses: ReadonlyArray<JiraStatus> = [
    { name: "To Do", category: "new" },
    { name: "In Progress", category: "indeterminate" },
    // filed under "in progress" by some sites, still finished work
    { name: "Done", category: "indeterminate" },
    { name: "Won't Do", category: "done" },
  ];

  it("ticks the unfinished statuses by default", () => {
    expect(tickedStatuses(NOT_DONE, statuses)).toEqual(["To Do", "In Progress"]);
    expect(tickedStatuses(ANY, statuses)).toHaveLength(4);
  });

  it("names exactly what's ticked, and folds back to not done or any", () => {
    const onlyTodo = toggleStatus(NOT_DONE, statuses, "In Progress");
    expect(onlyTodo).toEqual({ _tag: "Named", names: ["To Do"] });
    expect(toggleStatus(onlyTodo, statuses, "In Progress")).toEqual(NOT_DONE);
    // unticking the last one goes back to the default rather than matching nothing
    expect(toggleStatus(onlyTodo, statuses, "To Do")).toEqual(NOT_DONE);
    const withDone = toggleStatus(NOT_DONE, statuses, "Done");
    expect(withDone).toEqual({ _tag: "Named", names: ["To Do", "In Progress", "Done"] });
    expect(toggleStatus(withDone, statuses, "Won't Do")).toEqual(ANY);
  });
});
