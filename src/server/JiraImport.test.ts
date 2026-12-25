import { describe, expect, it } from "vitest";
import { Effect, Layer, Schema, Stream } from "effect";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import { NonBlankString } from "../harness/schema.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { ProjectConfig } from "../orchestrator/schema.ts";
import { OrchestratorStore } from "../orchestrator/Store.ts";
import { type JiraIssueDetail, JiraKey, JiraUnavailable } from "../rpc/jira.ts";
import { JiraCli } from "./JiraCli.ts";
import { importJiraIssues } from "./JiraImport.ts";

const key = Schema.decodeUnknownSync(JiraKey);
const text = Schema.decodeUnknownSync(NonBlankString);
const project = Schema.decodeUnknownSync(ProjectConfig)({ id: "p1", name: "p1", cwd: "/tmp/p1" });
const other = Schema.decodeUnknownSync(ProjectConfig)({ id: "p2", name: "p2", cwd: "/tmp/p2" });

const issues: ReadonlyMap<string, JiraIssueDetail> = new Map([
  [
    "ABC-1",
    {
      key: key("ABC-1"),
      summary: "Fix the flux capacitor",
      status: "In Progress",
      issueType: "Bug",
      assignee: null,
      url: text("https://acme.atlassian.net/browse/ABC-1"),
      description: "## Problem\n\nIt leaks.",
    },
  ],
  [
    "ABC-2",
    {
      key: key("ABC-2"),
      summary: "  ",
      status: "To Do",
      issueType: "Task",
      assignee: "Ana",
      url: null,
      description: "",
    },
  ],
]);

const viewed: Array<string> = [];
const fakeJira = Layer.succeed(
  JiraCli,
  JiraCli.of({
    search: () => Effect.die("not used"),
    projects: () => Effect.die("not used"),
    view: (k) => {
      viewed.push(k);
      const issue = issues.get(k);
      return issue === undefined
        ? Effect.fail(new JiraUnavailable({ message: `${k} does not exist` }))
        : Effect.succeed(issue);
    },
  }),
);

const run = <A, E>(body: Effect.Effect<A, E, Orchestrator | JiraCli>) =>
  Effect.runPromise(
    body.pipe(
      Effect.provide(
        Layer.mergeAll(
          Orchestrator.layer.pipe(
            Layer.provide(OrchestratorStore.layerMemory),
            Layer.provide(Layer.succeed(HarnessAdapter, { runTurn: () => Stream.empty })),
          ),
          fakeJira,
        ),
      ),
    ),
  );

describe("importJiraIssues", () => {
  it("creates todo tasks linked to Jira, once per key per project", async () => {
    viewed.length = 0;
    const outcome = await run(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(project);
        yield* orch.registerProject(other);
        const first = yield* importJiraIssues({
          projectId: project.id,
          keys: [key("ABC-1"), key("ABC-2"), key("ABC-1")],
        });
        const again = yield* importJiraIssues({
          projectId: project.id,
          keys: [key("ABC-2"), key("ABC-1")],
        });
        const elsewhere = yield* importJiraIssues({ projectId: other.id, keys: [key("ABC-1")] });
        return { first, again, elsewhere };
      }),
    );
    const [one, two] = outcome.first.imported;
    expect(outcome.first.imported).toHaveLength(2);
    expect(one).toMatchObject({
      projectId: "p1",
      title: "Fix the flux capacitor",
      description: "## Problem\n\nIt leaks.",
      status: "todo",
      source: {
        _tag: "External",
        provider: "jira",
        externalKey: "ABC-1",
        url: "https://acme.atlassian.net/browse/ABC-1",
      },
    });
    // a blank summary falls back to the key; a missing site leaves no url
    expect(two?.title).toBe("ABC-2");
    expect(two?.source).not.toHaveProperty("url");
    expect(outcome.again).toEqual({ imported: [], alreadyImported: ["ABC-2", "ABC-1"] });
    // another project is its own list
    expect(outcome.elsewhere.imported.map((t) => t.projectId)).toEqual(["p2"]);
    // already-imported keys are not even fetched
    expect(viewed).toEqual(["ABC-1", "ABC-2", "ABC-1"]);
  });

  it("only accepts real Jira keys, so nothing flag-like reaches acli", () => {
    expect(Schema.is(JiraKey)("ABC-12")).toBe(true);
    expect(Schema.is(JiraKey)("MITS11CLHN-653")).toBe(true);
    for (const bad of ["--help", "abc-1", "ABC-0", "ABC", "-ABC-1", "ABC-1 --web"]) {
      expect(Schema.is(JiraKey)(bad)).toBe(false);
    }
  });

  it("imports nothing when any key can't be read", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(project);
        const failure = yield* importJiraIssues({
          projectId: project.id,
          keys: [key("ABC-1"), key("NOPE-9")],
        }).pipe(Effect.flip);
        return { failure, tasks: yield* orch.listWorkTasks() };
      }),
    );
    expect(outcome.failure).toMatchObject({
      _tag: "JiraUnavailable",
      message: "NOPE-9 does not exist",
    });
    expect(outcome.tasks).toEqual([]);
  });
});
