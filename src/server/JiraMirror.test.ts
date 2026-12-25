import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from "effect";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { ProjectConfig } from "../orchestrator/schema.ts";
import { OrchestratorStore } from "../orchestrator/Store.ts";
import { type JiraIssueDetail, JiraKey, JiraProjectKey } from "../rpc/jira.ts";
import { defaultJiraFilter, type JiraFilter } from "../rpc/jiraFilter.ts";
import { fakeJiraMirror, type FakeJiraState, makeFakeJiraState } from "../testing/fakeJira.ts";
import { countKeyPrefixes, rankSuggestions } from "./gitJiraHints.ts";
import type { JiraCopiedIssue } from "./JiraCli.ts";
import { JiraMirror } from "./JiraMirror.ts";

const key = Schema.decodeUnknownSync(JiraKey);
const projectKey = Schema.decodeUnknownSync(JiraProjectKey);
const ABC = projectKey("ABC");
const XYZ = projectKey("XYZ");

const repo = mkdtempSync(join(tmpdir(), "jira-mirror-"));
afterAll(() => rmSync(repo, { recursive: true, force: true }));
const git = (...args: Array<string>) =>
  execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
git("init", "-q", "-b", "main");
git(
  "-c",
  "user.name=t",
  "-c",
  "user.email=t@t",
  "commit",
  "-q",
  "--allow-empty",
  "-m",
  "ABC-1 one",
);
for (const message of ["ABC-2 two", "ABC-3 three", "XYZ-1 a", "XYZ-2 b", "fix UTF-8 x"]) {
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", message);
}
git("branch", "feature/XYZ-3-c");
git("branch", "feature/UTF-8-d");
git("branch", "UTF-8");

const project = Schema.decodeUnknownSync(ProjectConfig)({ id: "p1", name: "p1", cwd: repo });
const other = Schema.decodeUnknownSync(ProjectConfig)({ id: "p2", name: "p2", cwd: "/nowhere" });

const issue = (
  k: string,
  summary: string,
  fields: Partial<JiraIssueDetail> = {},
  assigneeId: string | null = null,
): JiraCopiedIssue => ({
  detail: {
    key: key(k),
    summary,
    status: "To Do",
    statusCategory: "new",
    issueType: "Task",
    assignee: null,
    url: null,
    description: "",
    ...fields,
  },
  assigneeId,
});

const projectList = {
  recent: [{ key: ABC, name: "Alpha" }],
  all: [
    { key: ABC, name: "Alpha" },
    { key: XYZ, name: "Xylo" },
  ],
};

const OrchestratorLive = Orchestrator.layer.pipe(
  Layer.provide(OrchestratorStore.layerMemory),
  Layer.provide(Layer.succeed(HarnessAdapter, { runTurn: () => Stream.empty })),
);

const run = <A, E>(state: FakeJiraState, body: Effect.Effect<A, E, Orchestrator | JiraMirror>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const orch = yield* Orchestrator;
      yield* orch.registerProject(project);
      yield* orch.registerProject(other);
      return yield* body;
    }).pipe(Effect.provide(fakeJiraMirror(state).pipe(Layer.provideMerge(OrchestratorLive)))),
  );

const filter = (overrides: Partial<JiraFilter>): JiraFilter => ({
  ...defaultJiraFilter(ABC),
  ...overrides,
});

describe("git hints", () => {
  it("counts key prefixes and keeps the Jira projects you can see", () => {
    const counts = countKeyPrefixes("ABC-1 ABC-2\nfix UTF-8 and ABC-3\nXYZ-9 XYZ-8 XYZ-7 ABC-0");
    expect(Object.fromEntries(counts)).toEqual({ ABC: 3, UTF: 1, XYZ: 3 });
    expect(rankSuggestions(counts, new Set(["ABC", "XYZ"]))).toEqual([
      { jiraProject: "ABC", mentions: 3 },
      { jiraProject: "XYZ", mentions: 3 },
    ]);
    // a couple of stray mentions is not a suggestion
    expect(rankSuggestions(new Map([["ABC", 2]]), new Set(["ABC"]))).toEqual([]);
  });
});

describe("JiraMirror", () => {
  it("links the repository's main Jira project, suggests the rest, and unlinking sticks", async () => {
    const state = makeFakeJiraState({
      projectList,
      copy: (jql) => (jql.includes('"ABC"') ? [issue("ABC-1", "One")] : []),
    });
    const outcome = await run(
      state,
      Effect.gen(function* () {
        const jira = yield* JiraMirror;
        const first = yield* jira.overview(project.id);
        const synced = yield* jira.sync(project.id);
        const nothingHere = yield* jira.overview(other.id);
        const unlinked = yield* jira.unlink(project.id, ABC);
        const later = yield* jira.overview(project.id);
        const linkedXyz = yield* jira.link(project.id, XYZ);
        return { first, synced, nothingHere, unlinked, later, linkedXyz };
      }),
    );
    expect(outcome.first.links.map((l) => l.jiraProject)).toEqual(["ABC"]);
    expect(outcome.first.suggestions).toEqual([{ jiraProject: "XYZ", mentions: 3 }]);
    expect(outcome.synced.links[0]?.copy).toMatchObject({
      _tag: "Ready",
      issueCount: 1,
      refreshing: false,
      lastError: null,
    });
    // no repository, no mentions: nothing is linked for you
    expect(outcome.nothingHere).toEqual({ projectId: "p2", links: [], suggestions: [] });
    expect(outcome.unlinked.links).toEqual([]);
    expect(outcome.later.links).toEqual([]);
    // ABC was turned down here, so it's not offered again
    expect(outcome.later.suggestions.map((s) => s.jiraProject)).toEqual(["XYZ"]);
    expect(outcome.linkedXyz.links.map((l) => l.jiraProject)).toEqual(["XYZ"]);
    expect(outcome.linkedXyz.suggestions).toEqual([]);
    // the first copy fetches open work plus what finished lately, in one paginated call
    expect(state.calls).toContain(
      'searchAll project = "ABC" AND ((status != Done AND statusCategory != Done) OR updated >= -30d) ORDER BY updated DESC',
    );
  });

  it("answers searches from the copy, and goes to Jira for what it doesn't hold", async () => {
    let changed = false;
    const state = makeFakeJiraState({
      projectList,
      accountId: Option.some("me-123"),
      copy: (jql) =>
        jql.includes("OR updated >= -30d")
          ? [
              issue("ABC-3", "Newest unassigned flux"),
              issue("ABC-2", "Mine", { assignee: "Me" }, "me-123"),
              issue("ABC-1", "Old flux 100%"),
              issue("ABC-4", "Finished flux", { status: "Done", statusCategory: "done" }),
              issue("ABC-5", "Reviewing", { status: "In Review", statusCategory: "indeterminate" }),
            ]
          : // later syncs only bring what changed: ABC-1 gets touched
            changed
            ? [issue("ABC-1", "Old flux 100% (edited)")]
            : [],
    });
    const outcome = await run(
      state,
      Effect.gen(function* () {
        const jira = yield* JiraMirror;
        yield* jira.link(project.id, ABC);
        yield* jira.sync(project.id);
        const unassigned = yield* jira.find({ _tag: "Filter", filter: filter({}) });
        const mine = yield* jira.find({ _tag: "Filter", filter: filter({ assignee: "mine" }) });
        const words = yield* jira.find({
          _tag: "Filter",
          filter: filter({ assignee: "anyone", text: "FLUX 100%" }),
        });
        const byKey = yield* jira.find({ _tag: "Filter", filter: filter({ text: "abc-4" }) });
        changed = true;
        yield* jira.sync(project.id);
        const afterChange = yield* jira.find({ _tag: "Filter", filter: filter({}) });
        const anyStatus = yield* jira.find({
          _tag: "Filter",
          filter: filter({ status: { _tag: "Any" } }),
        });
        const named = yield* jira.find({
          _tag: "Filter",
          filter: filter({ assignee: "anyone", status: { _tag: "Named", names: ["In Review"] } }),
        });
        const namedDone = yield* jira.find({
          _tag: "Filter",
          filter: filter({ status: { _tag: "Named", names: ["To Do", "Done"] } }),
        });
        const statuses = yield* jira.statuses(ABC);
        const jql = yield* jira.find({ _tag: "Jql", jql: "project = ABC" });
        const jqlAgain = yield* jira.find({ _tag: "Jql", jql: " project = ABC " });
        const elsewhere = yield* jira.find({ _tag: "Filter", filter: filter({ project: XYZ }) });
        const detail = yield* jira.get(key("ABC-2"));
        return {
          unassigned,
          mine,
          words,
          byKey,
          afterChange,
          anyStatus,
          named,
          namedDone,
          statuses,
          jql,
          jqlAgain,
          elsewhere,
          detail,
        };
      }),
    );
    const keys = (result: { issues: ReadonlyArray<{ key: string }> }) =>
      result.issues.map((i) => i.key);
    expect(outcome.unassigned.source._tag).toBe("Local");
    expect(outcome.unassigned.jql).toBe(
      'project = "ABC" AND assignee is EMPTY AND status != Done AND statusCategory != Done ORDER BY updated DESC',
    );
    expect(keys(outcome.unassigned)).toEqual(["ABC-3", "ABC-1", "ABC-5"]);
    expect(keys(outcome.mine)).toEqual(["ABC-2"]);
    // every word must appear; % is a character, not a wildcard
    expect(keys(outcome.words)).toEqual(["ABC-1"]);
    // a typed key finds that item even when other filters would hide it
    expect(keys(outcome.byKey)).toEqual(["ABC-4"]);
    expect(outcome.byKey.source._tag).toBe("Local");
    // what changed since the last sync is the newest
    expect(keys(outcome.afterChange)).toEqual(["ABC-1", "ABC-3", "ABC-5"]);
    expect(outcome.afterChange.issues[0]?.summary).toBe("Old flux 100% (edited)");
    expect(state.calls.filter((c) => c.startsWith("searchAll")).at(-1)).toMatch(
      /^searchAll project = "ABC" AND updated >= -\d+m ORDER BY updated DESC$/,
    );
    // the project's own statuses, from the copy, in workflow order
    expect(outcome.statuses).toEqual([
      { name: "To Do", category: "new" },
      { name: "In Review", category: "indeterminate" },
      { name: "Done", category: "done" },
    ]);
    expect(keys(outcome.named)).toEqual(["ABC-5"]);
    expect(outcome.named.source._tag).toBe("Local");
    // finished work is only partly copied, so asking for it goes to Jira
    for (const live of [outcome.anyStatus, outcome.namedDone, outcome.jql, outcome.elsewhere]) {
      expect(live.source._tag).toBe("Live");
    }
    // the same live search within a minute is answered from memory
    expect(state.calls.filter((c) => c === "search project = ABC")).toHaveLength(1);
    expect(outcome.jqlAgain).toEqual(outcome.jql);
    expect(outcome.detail.summary).toBe("Mine");
    expect(state.calls.filter((c) => c.startsWith("view"))).toEqual([]);
  });

  it("samples statuses from Jira for a project that isn't copied, once", async () => {
    const statuses = [{ name: "Open", category: "new" as const }];
    const state = makeFakeJiraState({ projectList, statuses });
    const outcome = await run(
      state,
      Effect.gen(function* () {
        const jira = yield* JiraMirror;
        return [yield* jira.statuses(XYZ), yield* jira.statuses(XYZ)];
      }),
    );
    expect(outcome).toEqual([statuses, statuses]);
    expect(state.calls.filter((c) => c === "statuses XYZ")).toHaveLength(1);
  });

  it("goes to Jira for your work until it knows who you are", async () => {
    const state = makeFakeJiraState({ projectList, copy: () => [issue("ABC-1", "One")] });
    const outcome = await run(
      state,
      Effect.gen(function* () {
        const jira = yield* JiraMirror;
        yield* jira.link(project.id, ABC);
        yield* jira.sync(project.id);
        return yield* jira.find({ _tag: "Filter", filter: filter({ assignee: "mine" }) });
      }),
    );
    expect(outcome.source._tag).toBe("Live");
    expect(state.calls).toContain("myAccountId");
  });

  it("links the Jira projects you import from, unless you unlinked them", async () => {
    const state = makeFakeJiraState({ projectList });
    const outcome = await run(
      state,
      Effect.gen(function* () {
        const jira = yield* JiraMirror;
        yield* jira.unlink(other.id, ABC);
        yield* jira.noteImported(other.id, [key("ABC-1"), key("XYZ-2"), key("XYZ-3")]);
        return yield* jira.overview(other.id);
      }),
    );
    expect(outcome.links.map((l) => l.jiraProject)).toEqual(["XYZ"]);
  });

  it("keeps the last good copy when a sync fails", async () => {
    const state = makeFakeJiraState({ projectList, copy: () => [issue("ABC-1", "One")] });
    const outcome = await run(
      state,
      Effect.gen(function* () {
        const jira = yield* JiraMirror;
        yield* jira.link(project.id, ABC);
        yield* jira.sync(project.id);
        state.copyError = "Jira is down";
        const failed = yield* jira.sync(project.id);
        const found = yield* jira.find({ _tag: "Filter", filter: filter({}) });
        return { failed, found };
      }),
    );
    expect(outcome.failed.links[0]?.copy).toMatchObject({
      _tag: "Ready",
      issueCount: 1,
      lastError: "Jira is down",
    });
    expect(outcome.found.source._tag).toBe("Local");
    expect(outcome.found.issues.map((i) => i.key)).toEqual(["ABC-1"]);
  });

  it("doesn't build on a copy that was dropped while a sync was running", async () => {
    const state = makeFakeJiraState({
      projectList,
      copy: (jql) =>
        jql.includes("-30d")
          ? [issue("ABC-1", "One"), issue("ABC-2", "Two"), issue("ABC-3", "Three")]
          : [issue("ABC-3", "Three, changed")],
    });
    const outcome = await run(
      state,
      Effect.gen(function* () {
        const jira = yield* JiraMirror;
        yield* jira.link(project.id, ABC);
        yield* jira.sync(project.id);
        // Hold the next (incremental) sync until the copy has been dropped and relinked
        const gate = yield* Deferred.make<void>();
        state.beforeCopy = Deferred.await(gate);
        const changes = yield* jira.copyChanged.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        const before = state.calls.length;
        const syncing = yield* Effect.forkChild(jira.sync(project.id));
        // wait for the held sync's fetch (not one the background loop made earlier)
        while (!state.calls.slice(before).some((c) => c.startsWith("searchAll"))) {
          yield* Effect.yieldNow;
        }
        yield* jira.unlink(project.id, ABC);
        yield* jira.link(project.id, ABC);
        state.beforeCopy = Effect.void;
        yield* Deferred.succeed(gate, undefined);
        const afterRace = yield* Fiber.join(syncing);
        const searched = yield* jira.find({ _tag: "Filter", filter: filter({}) });
        const notified = yield* Fiber.join(changes);
        const resynced = yield* jira.sync(project.id);
        return { afterRace, searched, notified, resynced };
      }),
    );
    // the one changed item is never passed off as the whole project; at most a fresh
    // full copy (the background sync may start one) is used
    expect(outcome.afterRace.links[0]?.copy).not.toMatchObject({ issueCount: 1 });
    expect(outcome.searched.source._tag === "Live" || outcome.searched.issues.length === 3).toBe(
      true,
    );
    expect(outcome.notified).toHaveLength(1);
    // the next sync copies the project afresh
    expect(outcome.resynced.links[0]?.copy).toMatchObject({ _tag: "Ready", issueCount: 3 });
  });

  it("reports a first copy that failed", async () => {
    const state = makeFakeJiraState({ projectList, copyError: "no access" });
    const outcome = await run(
      state,
      Effect.gen(function* () {
        const jira = yield* JiraMirror;
        yield* jira.link(project.id, ABC);
        return yield* jira.sync(project.id);
      }),
    );
    expect(outcome.links[0]?.copy).toEqual({ _tag: "CopyFailed", message: "no access" });
  });
});
