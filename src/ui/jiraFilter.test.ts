import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import { JiraProjectKey } from "../rpc/jira.ts";
import { defaultJiraFilter, type JiraFilter, jiraFilterToJql } from "./jiraFilter.ts";

const project = Schema.decodeUnknownSync(JiraProjectKey)("ABC");

describe("jiraFilterToJql", () => {
  it("defaults to open, unassigned work in the chosen project", () => {
    expect(jiraFilterToJql(defaultJiraFilter(project))).toBe(
      'project = "ABC" AND assignee is EMPTY AND status != Done ORDER BY updated DESC',
    );
  });

  it("maps each choice to its clause", () => {
    const base = defaultJiraFilter(null);
    expect(jiraFilterToJql({ ...base, assignee: "mine", status: "done" })).toBe(
      "assignee = currentUser() AND status = Done ORDER BY updated DESC",
    );
    expect(jiraFilterToJql({ ...base, assignee: "anyone", status: "any", text: "x" })).toBe(
      'text ~ "x" ORDER BY updated DESC',
    );
  });

  it("searches words, strips JQL operators, and jumps straight to a typed key", () => {
    const base: JiraFilter = { ...defaultJiraFilter(null), assignee: "anyone", status: "any" };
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
    expect(jiraFilterToJql({ project: null, assignee: "anyone", status: "any", text: "" })).toBe(
      "updated >= -90d ORDER BY updated DESC",
    );
  });
});
