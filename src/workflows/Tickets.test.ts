import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { IssueKey } from "../domain/ticket.ts";
import { ReadModel } from "../runtime/ReadModel.ts";
import { until, useTestApp } from "../testing/app.ts";
import { idleThread, issueKey, proof } from "../testing/world.ts";
import { Tickets } from "./Tickets.ts";

const app = useTestApp();
const issue = (key: string) => ({
  key: IssueKey.make(key),
  summary: key,
  status: "To Do",
  statusCategory: "new" as const,
  issueType: "Task",
  assignee: null,
  assigneeEmail: null,
});
const scan = Effect.flatMap(Tickets, (tickets) => tickets.scan);
const syncJira = Effect.flatMap(Tickets, (tickets) => tickets.syncJira);

describe("Tickets.scan", () => {
  it("starts what it can and says why it skipped the rest", async () => {
    app.world.issues = [issue("EMS-1"), issue("OPS-1"), issue("EMS-2"), issue("EMS-3")];
    const report = await app.run(scan);
    expect(report).toMatchObject({
      _tag: "ScanCompleted",
      found: 4,
      started: ["EMS-1", "EMS-2"],
      skipped: [
        { issueKey: "OPS-1", reason: "No repository is configured for OPS" },
        { issueKey: "EMS-3", reason: "Waiting for a free slot (2 at a time)" },
      ],
    });
  });

  it("picks each ticket up once, even when scans overlap", async () => {
    const reports = await app.run(Effect.all([scan, scan], { concurrency: "unbounded" }));
    const started = reports.flatMap((report) =>
      report._tag === "ScanCompleted" ? report.started : [],
    );
    expect(started).toEqual(["EMS-7"]);
    expect(await app.run(scan)).toMatchObject({ started: [], skipped: [] });
  });

  it("frees the slot once the agent is done, while CI still runs", async () => {
    app.world.issues = [issue("EMS-1"), issue("EMS-2"), issue("EMS-3")];
    await app.run(
      Effect.gen(function* () {
        const readModel = yield* ReadModel;
        yield* scan;
        app.world.thread = idleThread("run-1", proof);
        yield* until(
          Effect.map(readModel.tickets, (runs) =>
            runs.every((run) => run.stage._tag === "CiRunning"),
          ),
          "both PRs",
        );
        expect(yield* scan).toMatchObject({ started: ["EMS-3"] });
      }),
    );
  });

  it("reports a Jira failure and keeps it for the dashboard", async () => {
    app.world.jiraError = "Not signed in";
    await app.run(
      Effect.gen(function* () {
        expect(yield* scan).toMatchObject({ _tag: "ScanFailed", error: "Not signed in" });
        const last = yield* Effect.flatMap(ReadModel, (readModel) => readModel.lastScan);
        expect(last).toMatchObject({ value: { _tag: "ScanFailed" } });
      }),
    );
  });
});

describe("Tickets Jira projects", () => {
  it("picks a project unsynced, syncs it on demand, and removes its cache cleanly", async () => {
    app.world.issues = [issue("EMS-1"), issue("EMS-2")];
    await app.run(
      Effect.gen(function* () {
        const tickets = yield* Tickets;
        const readModel = yield* ReadModel;
        const ems = app.world.projects[0]!.key;

        yield* tickets.refreshJiraProjects;
        expect(yield* readModel.jiraCatalog).toEqual([{ key: ems, name: "Energy Management" }]);

        yield* tickets.pickJiraProject(ems, "Energy Management");
        expect(yield* readModel.pickedJiraProjects).toEqual([
          { key: ems, name: "Energy Management", sync: { _tag: "NotSynced" } },
        ]);
        expect(yield* readModel.jiraIssues).toEqual([]);

        const syncState = yield* tickets.syncJiraProject(ems);
        expect(syncState).toMatchObject({ _tag: "Synced", issueCount: 2, error: null });
        expect((yield* readModel.jiraIssues).map((item) => item.key)).toEqual(["EMS-1", "EMS-2"]);

        yield* tickets.removeJiraProject(ems);
        expect(yield* readModel.pickedJiraProjects).toEqual([]);
        expect(yield* readModel.jiraIssues).toEqual([]);
      }),
    );
  });
});

describe("Tickets.syncJira", () => {
  it("caches Jira issues in SQLite without starting agents", async () => {
    app.world.issues = [issue("EMS-1"), issue("EMS-2")];
    await app.run(
      Effect.gen(function* () {
        const readModel = yield* ReadModel;
        const state = yield* syncJira;
        expect(state).toMatchObject({ _tag: "Synced", issueCount: 2, error: null });
        const cached = yield* readModel.jiraIssues;
        expect(cached.map((item) => item.key)).toEqual(["EMS-1", "EMS-2"]);
        expect(yield* readModel.tickets).toEqual([]);
      }),
    );
  });

  it("keeps the last cached issues when a later refresh fails", async () => {
    app.world.issues = [issue("EMS-1")];
    await app.run(syncJira);
    app.world.jiraError = "Offline";
    await app.run(
      Effect.gen(function* () {
        const readModel = yield* ReadModel;
        const state = yield* syncJira;
        expect(state).toMatchObject({ _tag: "Synced", issueCount: 1, error: "Offline" });
        expect((yield* readModel.jiraIssues).map((item) => item.key)).toEqual(["EMS-1"]);
      }),
    );
  });
});

describe("Tickets actions", () => {
  const rejection = (effect: (tickets: Tickets["Service"]) => Effect.Effect<void, Error>) =>
    app.run(Effect.map(Effect.flip(Effect.flatMap(Tickets, effect)), (error) => error.message));

  it("refuses what doesn't apply", async () => {
    expect(await rejection((tickets) => tickets.retry(issueKey))).toBe("EMS-7 has no run");
    expect(await rejection((tickets) => tickets.start(IssueKey.make("OPS-1")))).toBe(
      "No repository is configured for OPS",
    );
    expect(await rejection((tickets) => tickets.start(IssueKey.make("EMS-404")))).toBe(
      "EMS-404 does not exist",
    );
    await app.run(Effect.flatMap(Tickets, (tickets) => tickets.start(issueKey)));
    expect(await rejection((tickets) => tickets.forwardCiFailure(issueKey))).toBe(
      "EMS-7 has no CI failure to send",
    );
    expect(await rejection((tickets) => tickets.retry(issueKey))).toBe(
      "EMS-7 has nothing to retry",
    );
  });
});
