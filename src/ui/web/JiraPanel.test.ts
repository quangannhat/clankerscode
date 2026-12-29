import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, Schedule, Schema, type Scope, Stream } from "effect";
import { RpcTest } from "effect/rpc";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlPlay, HtmlScene } from "effect/ui/html/testing";
import { type Locator, TestHost } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { NonBlankString } from "../../harness/schema.ts";
import { HarnessAdapter } from "../../harness/HarnessAdapter.ts";
import { HarnessInfo } from "../../harness/HarnessInfo.ts";
import { Orchestrator } from "../../orchestrator/Orchestrator.ts";
import { OrchestratorStore } from "../../orchestrator/Store.ts";
import { ProjectConfig, ProjectId } from "../../orchestrator/schema.ts";
import { OrchestratorRpcs } from "../../rpc/OrchestratorRpc.ts";
import { OrchestratorRpcHandlersLayer } from "../../rpc/OrchestratorRpcHandlers.ts";
import { fakeJiraMirror, makeFakeJiraState } from "../../testing/fakeJira.ts";
import { fakeRoutines } from "../../testing/fakeRoutines.ts";
import { OrchestratorClient } from "../OrchestratorClient.ts";
import { JiraKey, type JiraLinkOverview, JiraProjectKey } from "../../rpc/jira.ts";
import { defaultJiraFilter, type JiraFilter } from "../../rpc/jiraFilter.ts";
import {
  JiraPanel,
  JiraPanelEvents,
  JiraPanelLayer,
  JiraPanelMessage,
  LinkJiraProject,
  RefreshJira,
  SyncJiraCopies,
  UnlinkJiraProject,
} from "./JiraPanel.ts";

const projectId = Schema.decodeUnknownSync(ProjectId)("proj-main");
const key = Schema.decodeUnknownSync(JiraKey);
const projectKey = Schema.decodeUnknownSync(JiraProjectKey);
const [abc, xyz, qqq] = [projectKey("ABC"), projectKey("XYZ"), projectKey("QQQ")];

const props = {
  projectId,
  picked: [],
  imported: ["ABC-1"],
  importing: false,
  note: null,
  remembered: null,
};

const issue = (id: string) => ({
  key: key(id),
  summary: `Work ${id}`,
  status: "To Do",
  statusCategory: "new" as const,
  issueType: "Bug",
  assignee: null,
  url: null,
});

const found = (...keys: ReadonlyArray<string>) => ({
  jql: "x",
  issues: keys.map(issue),
  truncated: false,
  source: { _tag: "Local" as const, syncedAt: 0 },
});

const syncing = (...projects: ReadonlyArray<JiraProjectKey>): JiraLinkOverview => ({
  projectId,
  links: projects.map((jiraProject) => ({
    jiraProject,
    copy: { _tag: "Ready", syncedAt: 0, issueCount: 12, refreshing: false, lastError: null },
  })),
  suggestions: [{ jiraProject: qqq, mentions: 4 }],
});

const statuses = [
  { name: "To Do", category: "new" as const },
  { name: "In Review", category: "indeterminate" as const },
  { name: "Done", category: "done" as const },
];

const projects = {
  recent: [{ key: abc, name: "Alphabet" }],
  all: [
    { key: abc, name: "Alphabet" },
    { key: qqq, name: "Queues" },
    { key: xyz, name: "Last letters" },
  ],
};

const textWithin = (node: Locator.Node): string =>
  (node.text ?? "") + (node.children ?? []).map(textWithin).join("");

const { role } = HtmlLocator;
const picker = role("combobox", { name: "Jira project" });
const linkPicker = role("combobox", { name: "Sync another project" });
const searchButton = role("button", { name: "Search" });
const results = role("region", { name: "Results" });
const remembers = (project: JiraProjectKey, change: Partial<JiraFilter> = {}) =>
  JiraPanelEvents.Searched({ filter: { ...defaultJiraFilter(project), ...change } });

const run = <A>(test: Effect.Effect<A, never, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(test));

/** The filter being searched, or undefined while nothing is. */
const searching = (s: { readonly queryInfo: ReadonlyArray<{ name: string; args: unknown }> }) =>
  s.queryInfo.find((q) => q.name === "results")?.args;

describe("JiraPanel", () => {
  it("searches synced projects only, starting with the one you just linked", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(JiraPanel, props);
        // Not knowing what's synced, there's nothing to search, just a retry
        s.loaded("projects", projects).loadFailed("links", "db");
        expect(textWithin(s.get(role("alert")))).toContain("db");
        s.expect(searchButton).toBeDisabled();
        s.expect(linkPicker).toBeDisabled();
        s.click(role("button", { name: "Retry" })).expectExact(
          RefreshJira.make({ projectId, shown: null }),
        );
        s.resolve(RefreshJira, Component.noop).loaded("links", syncing());
        expect(textWithin(s.get(results))).toContain("Nothing synced yet");
        expect(searching(s)).toBeUndefined();
        // What the repository mentions comes first, and nothing is offered twice
        expect(textWithin(s.get(linkPicker))).toBe(
          "Choose a Jira project…Queues (QQQ) · 4×Alphabet (ABC)Last letters (XYZ)",
        );

        // Syncing a project shows it straight away
        s.change(linkPicker, "XYZ")
          .expectExact(LinkJiraProject)
          .loaded("links", syncing(abc, xyz))
          .keepPending("statuses")
          .keepPending("results")
          .resolve(LinkJiraProject, syncing(abc, xyz))
          .emitted(remembers(xyz));
        s.expect(picker).toHaveValue("XYZ");
        expect(searching(s)).toMatchObject({ filter: defaultJiraFilter(xyz) });
        s.loaded("statuses", statuses).loaded("results", found());

        // A link that fails says so, and stays where it was
        s.change(linkPicker, "QQQ")
          .fail(LinkJiraProject, "nope")
          .emitted(JiraPanelEvents.Failed({ message: "Couldn't change Jira links: nope" }));
        s.expect(picker).toHaveValue("XYZ");

        // Unlinking the shown project moves on to another synced one
        s.click(role("button", { name: "Unlink" }))
          .expectExact(UnlinkJiraProject)
          .loaded("links", syncing(abc))
          .keepPending("statuses")
          .keepPending("results")
          .resolve(UnlinkJiraProject, syncing(abc));
        s.expect(picker).toHaveValue("ABC");
        expect(searching(s)).toMatchObject({ filter: defaultJiraFilter(abc) });
        s.loaded("statuses", statuses).loaded("results", found());

        // A refresh that fails keeps the links already shown
        s.click(role("button", { name: "Refresh" }))
          .fail(SyncJiraCopies, "offline")
          .emitted(JiraPanelEvents.Failed({ message: "Couldn't refresh Jira links: offline" }));
        s.loadFailed("links", "db").emitted(
          JiraPanelEvents.Failed({ message: "Couldn't refresh Jira links: db" }),
        );
        s.expect(picker).toHaveValue("ABC");
      }),
    ));

  it("filters, previews and picks", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(JiraPanel, props);
        s.loaded("projects", projects)
          .loaded("links", syncing(abc, xyz))
          .loaded("statuses", statuses)
          .loaded("results", found("ABC-1", "ABC-2", "ABC-3"));
        s.expect(picker).toHaveValue("ABC");
        s.expect(role("radio", { name: "Nobody" })).toBeChecked();
        expect(textWithin(s.get(role("paragraph", { name: "Sync" })))).toMatch(
          /ABC synced .* · 12 items/,
        );
        expect(textWithin(s.get(results))).toContain("From your copy, synced");

        // The project's own statuses, unfinished ones ticked; unticking one names the rest
        s.expect(role("checkbox", { name: "To Do" })).toBeChecked();
        s.expect(role("checkbox", { name: "Done" })).toBeChecked(false);
        const named = { _tag: "Named" as const, names: ["To Do"] as const };
        s.click(role("checkbox", { name: "In Review" })).emitted(remembers(abc, { status: named }));
        s.loaded("results", found("ABC-1", "ABC-2", "ABC-3"));

        // Already a task here: listed, but nothing to pick, alone or with the rest
        s.expect(role("checkbox", { name: "Pick ABC-1" })).toBeAbsent();
        s.click(role("button", { name: "Pick all listed" })).emitted(
          JiraPanelEvents.Picked({ keys: [key("ABC-2"), key("ABC-3")] }),
        );
        s.props({ ...props, picked: [key("ABC-9"), key("ABC-2"), key("ABC-3")] });
        s.click(role("button", { name: "Unpick listed" })).emitted(
          JiraPanelEvents.Picked({ keys: [key("ABC-9")] }),
        );
        s.click(role("button", { name: "Unpick ABC-9" })).emitted(
          JiraPanelEvents.Picked({ keys: [key("ABC-2"), key("ABC-3")] }),
        );
        s.click(role("button", { name: "Import 3 as tasks" })).emitted(JiraPanelEvents.Submitted());
        s.props(props);

        // Read one before picking it
        s.click(role("button", { name: /Work ABC-2/ }));
        s.loaded("preview", {
          ...issue("ABC-2"),
          url: Schema.decodeUnknownSync(NonBlankString)("https://acme.example/browse/ABC-2"),
          description: "It leaks.",
        });
        expect(textWithin(s.get(role("region", { name: "Preview" })))).toContain("It leaks.");
        s.expect(role("link", { name: "Open in Jira ↗" })).toExist();
        s.click(role("button", { name: "Pick this one" })).emitted(
          JiraPanelEvents.Picked({ keys: [key("ABC-2")] }),
        );

        // Words wait for Enter, or for the next filter change
        s.type(role("searchbox"), "lock");
        expect(searching(s)).toMatchObject({ filter: { text: "" } });
        s.click(role("radio", { name: "Me" })).emitted(
          remembers(abc, { status: named, assignee: "mine", text: "lock" }),
        );
        s.loadFailed("results", "not logged in");
        expect(textWithin(s.get(results))).toContain("not logged in");

        // Searching the same again is a new search
        const before = searching(s);
        s.click(searchButton).emitted(
          remembers(abc, { status: named, assignee: "mine", text: "lock" }),
        );
        expect(searching(s)).not.toEqual(before);
        expect(textWithin(s.get(results))).toContain("Searching Jira…");
        s.loaded("results", found("ABC-2"));

        // Another project has other statuses: back to "not done"
        s.change(picker, "XYZ").emitted(remembers(xyz, { assignee: "mine", text: "lock" }));
        s.loaded("statuses", []).loaded("results", found("XYZ-1"));
        s.expect(role("radio", { name: "Not done" })).toBeChecked();
        s.click(role("button", { name: "Cancel" })).emitted(JiraPanelEvents.Cancelled());
      }),
    ));

  it("picks up the last filter where that project is synced, and follows its copy", () =>
    run(
      Effect.gen(function* () {
        const status = { _tag: "Any" as const };
        const remembered = { ...defaultJiraFilter(xyz), status, text: "lock" };
        const s = yield* HtmlScene.make(JiraPanel, { ...props, remembered });
        s.loaded("projects", projects).loaded("links", syncing(abc, xyz));
        expect(searching(s)).toMatchObject({ filter: remembered });
        s.loaded("statuses", statuses).loaded("results", found("XYZ-1"));

        // A finished sync refreshes what's shown of that project, and only that
        const changed = (jiraProject: JiraProjectKey) =>
          s.subscription("jira-copies", JiraPanelMessage.ChangedCopy({ jiraProject }));
        changed(qqq).expectNone();
        changed(abc).expectExact(RefreshJira.make({ projectId, shown: null }));
        s.resolve(RefreshJira, Component.noop);
        changed(xyz).expectExact(RefreshJira.make({ projectId, shown: xyz }));
        s.resolve(RefreshJira, Component.noop);
        // The refresh failing keeps what's listed
        s.loadFailed("results", "offline");
        expect(textWithin(s.get(results))).toContain("Work XYZ-1");

        // Where it isn't synced, its statuses don't apply either
        const other = yield* HtmlScene.make(JiraPanel, { ...props, remembered });
        other.loaded("projects", projects).loaded("links", syncing(abc));
        expect(searching(other)).toMatchObject({
          filter: { ...defaultJiraFilter(abc), text: "lock" },
        });
        other.loaded("statuses", []).loaded("results", found());
      }),
    ));

  it("follows a real server: links, syncs, searches the copy and unlinks", () => {
    const server = OrchestratorRpcHandlersLayer.pipe(
      Layer.provide(fakeRoutines()),
      Layer.provide(fakeJiraMirror(makeFakeJiraState())),
      Layer.provide(HarnessInfo.layerTest()),
      Layer.provideMerge(Orchestrator.layer),
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(Layer.succeed(HarnessAdapter, { runTurn: () => Stream.empty })),
      Layer.provide(NodeServices.layer),
    );
    const app = JiraPanelLayer.pipe(
      Layer.provideMerge(Layer.effect(OrchestratorClient, RpcTest.makeClient(OrchestratorRpcs))),
      Layer.provideMerge(server),
      Layer.provideMerge(TestHost.layer()),
    );
    return run(
      Effect.gen(function* () {
        const project = Schema.decodeUnknownSync(ProjectConfig)({
          id: projectId,
          name: "main",
          cwd: "/tmp/main",
        });
        yield* (yield* Orchestrator).registerProject(project);
        const play = yield* HtmlPlay.make(JiraPanel, props);
        // The server does real work (git, SQLite), so wait for what it brings.
        const shows = (text: RegExp) =>
          Effect.andThen(
            TestHost.settle,
            Effect.suspend(() =>
              text.test(play.root.text()) ? Effect.void : Effect.fail("later"),
            ),
          ).pipe(Effect.retry(Schedule.spaced("5 millis")));
        yield* shows(/Nothing synced yet/);
        yield* play.change(linkPicker, "XYZ");
        // The copy lands on its own, and the search runs against it
        yield* shows(/XYZ synced.*Nothing matches/);
        yield* play.expect(picker).toHaveValue("XYZ");
        yield* play.click(role("button", { name: "Unlink" }));
        yield* shows(/Nothing synced yet/);
        expect(play.root.emitted).toEqual([remembers(xyz)]);
      }).pipe(Effect.provide(app), Effect.orDie),
    );
  });
});
