import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, Option, Predicate } from "effect";
import { sqliteDatabase } from "../orchestrator/Store.ts";
import {
  JiraFromJira,
  type JiraIssueDetail,
  type JiraProjectList,
  type JiraSearchResult,
  type JiraStatus,
  JiraUnavailable,
} from "../rpc/jira.ts";
import { JiraCli, type JiraCopiedIssue } from "../server/JiraCli.ts";
import { JiraMirror } from "../server/JiraMirror.ts";

/** What the fake `acli` knows, and every call it was asked to make. */
export interface FakeJiraState {
  /** Work items `view` can find. */
  issues: Map<string, JiraIssueDetail>;
  /** Answers `searchAll`, by JQL. */
  copy: (jql: string) => ReadonlyArray<JiraCopiedIssue>;
  /** Runs before `searchAll` answers: a test can hold a sync mid-flight with it. */
  beforeCopy: Effect.Effect<void>;
  /** Set to make `searchAll` fail with this message. */
  copyError: string | null;
  search: (jql: string) => JiraSearchResult;
  projectList: JiraProjectList;
  accountId: Option.Option<string>;
  /** Answers `statuses` for projects that aren't copied. */
  statuses: ReadonlyArray<JiraStatus>;
  calls: Array<string>;
}

export const makeFakeJiraState = (overrides: Partial<FakeJiraState> = {}): FakeJiraState => ({
  issues: new Map(),
  copy: () => [],
  beforeCopy: Effect.void,
  copyError: null,
  search: (jql) => ({ jql, issues: [], truncated: false, source: JiraFromJira.make({}) }),
  projectList: { recent: [], all: [] },
  accountId: Option.none(),
  statuses: [],
  calls: [],
  ...overrides,
});

export const fakeJiraCli = (state: FakeJiraState) =>
  Layer.succeed(
    JiraCli,
    JiraCli.of({
      search: (jql) =>
        Effect.sync(() => {
          state.calls.push(`search ${jql}`);
          return state.search(jql);
        }),
      view: (key) =>
        Effect.suspend(() => {
          state.calls.push(`view ${key}`);
          const issue = state.issues.get(key);
          return Predicate.isUndefined(issue)
            ? Effect.fail(new JiraUnavailable({ message: `${key} does not exist` }))
            : Effect.succeed(issue);
        }),
      projects: () =>
        Effect.sync(() => {
          state.calls.push("projects");
          return state.projectList;
        }),
      searchAll: (jql) =>
        Effect.suspend(() => {
          state.calls.push(`searchAll ${jql}`);
          return state.beforeCopy;
        }).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              Predicate.isNull(state.copyError)
                ? Effect.succeed(state.copy(jql))
                : Effect.fail(new JiraUnavailable({ message: state.copyError })),
            ),
          ),
        ),
      statuses: (jiraProject) =>
        Effect.sync(() => {
          state.calls.push(`statuses ${jiraProject}`);
          return state.statuses;
        }),
      myAccountId: () =>
        Effect.sync(() => {
          state.calls.push("myAccountId");
          return state.accountId;
        }),
    }),
  );

/** The real mirror over a fake `acli` and a fresh in-memory database. Needs an `Orchestrator`. */
export const fakeJiraMirror = (state: FakeJiraState) =>
  JiraMirror.layer.pipe(
    Layer.provideMerge(fakeJiraCli(state)),
    Layer.provide(sqliteDatabase(":memory:")),
    Layer.provide(NodeServices.layer),
  );
