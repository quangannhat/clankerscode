import { DateTime, Effect, Layer, Stream, SubscriptionRef } from "effect";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { NonBlankString } from "../domain/common.ts";
import {
  type Dashboard,
  type DashboardAction,
  NotificationId,
  type RecapView,
} from "../domain/dashboard.ts";
import { type RecapRun, RecapRunId } from "../domain/recap.ts";
import {
  IssueKey,
  type JiraIssue,
  JiraProjectKey,
  PrId,
  ThreadId,
  type TicketRun,
  type TicketStage,
} from "../domain/ticket.ts";
import { check, proof } from "../testing/world.ts";
import { DashboardNoDeps } from "./DashboardApp.ts";
import { Act, ActResult, WatchDashboard } from "./dashboardState.ts";
import { DashboardRoute } from "./routes.ts";
import { ticketStatus } from "./ticketStatus.ts";

const text = (value: string) => NonBlankString.make(value);
const at = DateTime.makeUnsafe("2026-12-24T08:00:00Z");
const button = (name: string) => HtmlLocator.role("button", { name });
const link = (name: string) => HtmlLocator.role("link", { name });

const thread = { threadId: ThreadId.make("thread-1"), url: text("https://t3.test/thread-1") };
const pr = { prId: PrId.make(42), url: text("https://azure.test/pr/42") };
const failed: TicketStage = {
  _tag: "CiFailed",
  thread,
  proof,
  pr,
  checks: [check("build", "failed", "exit code 2"), check("lint", "passed")],
  round: 0,
};
const ticket = (key: string, stage: TicketStage): TicketRun => ({
  issueKey: IssueKey.make(key),
  executionId: text(`run-${key}`),
  summary: `Summary of ${key}`,
  issueUrl: text(`https://jira.test/browse/${key}`),
  stage,
  startedAt: at,
  updatedAt: at,
});
const recap = (overrides: Partial<RecapView> = {}): RecapView => ({
  recapId: "friday-recap",
  name: "Friday recap",
  description: "Weekly rows",
  schedule: { id: "friday-recap", cron: "0 17 * * 5", state: { _tag: "Active", nextRunAt: at } },
  latestRun: null,
  latestSuccess: null,
  ...overrides,
});
const jiraIssue = (overrides: Partial<JiraIssue> = {}): JiraIssue => ({
  key: IssueKey.make("EMS-7"),
  summary: "Fix the export",
  status: "To Do",
  statusCategory: "new",
  issueType: "Bug",
  assignee: null,
  assigneeEmail: null,
  url: text("https://jira.test/browse/EMS-7"),
  ...overrides,
});
const dashboard = (overrides: Partial<Dashboard> = {}): Dashboard => ({
  jiraAvailableProjects: [{ key: JiraProjectKey.make("EMS"), name: "Energy Management" }],
  jiraCatalogError: null,
  pickedJiraProjects: [],
  jiraProjects: [JiraProjectKey.make("EMS")],
  jiraUserEmail: "dev@acme.test",
  jiraIssues: [],
  jiraSync: null,
  ticketScan: { id: "ticket-scan", cron: "*/15 * * * *", state: { _tag: "Paused" } },
  lastScan: null,
  tickets: [],
  notifications: [],
  recaps: [recap()],
  ...overrides,
});

interface Harness {
  readonly play: HtmlPlay.HtmlPlay<null, never, never, { readonly route: DashboardRoute }>;
  readonly actions: Array<DashboardAction>;
  readonly setState: (state: Dashboard) => Effect.Effect<void>;
}

const runApp = <A, E>(
  initial: Dashboard,
  url: string,
  body: (harness: Harness) => Effect.Effect<A, E>,
  onAction?: (action: DashboardAction) => Effect.Effect<ActResult>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const ref = yield* SubscriptionRef.make(initial);
        const actions: Array<DashboardAction> = [];
        const layer = Layer.mergeAll(
          Router.memory({ routes: DashboardRoute, url }),
          WatchDashboard.toLayer(() => SubscriptionRef.changes(ref)),
          Act.toLayer(({ action }) => {
            actions.push(action);
            return onAction ? onAction(action) : Effect.succeed(ActResult.SucceededAct({ action }));
          }),
        ).pipe(Layer.provideMerge(TestHost.layer()));

        return yield* Effect.gen(function* () {
          const play = yield* HtmlPlay.make(DashboardNoDeps, Router.props(DashboardRoute));
          return yield* body({
            play,
            actions,
            setState: (state) => SubscriptionRef.set(ref, state),
          });
        }).pipe(Effect.provide(layer));
      }),
    ),
  );

describe("jira view", () => {
  it("starts with no project picked, lets you pick, sync, then check a synced project to list tickets", async () => {
    const ems = JiraProjectKey.make("EMS");
    const issues = [
      jiraIssue({
        key: IssueKey.make("EMS-1"),
        summary: "Unassigned bug",
        status: "To Do",
        assignee: null,
      }),
      jiraIssue({
        key: IssueKey.make("EMS-2"),
        summary: "My task",
        status: "In Progress",
        statusCategory: "indeterminate",
        assignee: "Dev",
        assigneeEmail: "dev@acme.test",
      }),
      jiraIssue({
        key: IssueKey.make("EMS-3"),
        summary: "Already done",
        status: "Done",
        statusCategory: "indeterminate",
      }),
    ];

    await runApp(dashboard(), DashboardRoute.Jira.href(), ({ play, actions, setState }) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text("No projects picked yet", { exact: false })).toExist();
        yield* play.click(button("Pick project"));
        expect(actions).toEqual([
          { _tag: "PickJiraProject", project: ems, name: "Energy Management" },
        ]);

        yield* setState(
          dashboard({
            pickedJiraProjects: [
              { key: ems, name: "Energy Management", sync: { _tag: "NotSynced" } },
            ],
          }),
        );
        yield* play.expect(Locator.text("Not synced")).toExist();
        yield* play.click(button("Sync"));
        expect(actions.at(-1)).toEqual({ _tag: "SyncJiraProject", project: ems });

        yield* setState(
          dashboard({
            pickedJiraProjects: [
              {
                key: ems,
                name: "Energy Management",
                sync: { _tag: "Synced", at, issueCount: 3, error: null },
              },
            ],
            jiraIssues: issues,
          }),
        );
        yield* play
          .expect(Locator.text("Check a synced project above", { exact: false }))
          .toExist();
        yield* play.click(HtmlLocator.role("checkbox"));
        yield* play.expect(Locator.text("Unassigned bug")).toExist();
        yield* play.expect(Locator.text("My task")).toExist();
        yield* play.expect(Locator.text("Already done")).toBeAbsent();

        yield* play.click(button("Mine"));
        yield* play.expect(Locator.text("My task")).toExist();
        yield* play.expect(Locator.text("Unassigned bug")).toBeAbsent();

        yield* play.click(button("Anyone"));
        yield* play.click(button("All statuses"));
        yield* play.expect(Locator.text("Already done")).toExist();
      }),
    );
  });
});

describe("pipeline view", () => {
  it("shows connecting until the stream delivers, then invites a first ticket", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const layer = Layer.mergeAll(
            Router.memory({ routes: DashboardRoute, url: DashboardRoute.Pipeline.href() }),
            WatchDashboard.toLayer(() => Stream.never),
            Act.toLayer(({ action }) => Effect.succeed(ActResult.SucceededAct({ action }))),
          ).pipe(Layer.provideMerge(TestHost.layer()));

          yield* Effect.gen(function* () {
            const play = yield* HtmlPlay.make(DashboardNoDeps, Router.props(DashboardRoute));
            yield* play.expect(Locator.text("Connecting…")).toExist();
          }).pipe(Effect.provide(layer));
        }),
      ),
    );

    await runApp(dashboard(), DashboardRoute.Pipeline.href(), ({ play }) =>
      play.expect(Locator.text("No tickets yet.", { exact: false })).toExist(),
    );
  });

  it("puts what needs the user first, with links, proof and the fix action", async () => {
    const state = dashboard({
      tickets: [
        ticket("EMS-1", { _tag: "CiPassed", thread, proof, pr, checks: [] }),
        ticket("EMS-2", failed),
        ticket("EMS-3", { _tag: "AgentWorking", thread, pr: null }),
      ],
    });

    await runApp(state, DashboardRoute.Pipeline.href(), ({ play, actions }) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text("Needs you (1)")).toExist();
        yield* play.expect(Locator.text("In progress (1)")).toExist();
        yield* play.expect(Locator.text("Finished (1)")).toExist();
        yield* play.click(button("Send CI failure to T3 thread"));
        expect(actions).toEqual([{ _tag: "ForwardCiFailure", issueKey: IssueKey.make("EMS-2") }]);
      }),
    );
  });

  it("opens an AlertDialog before cancelling a ticket", async () => {
    const state = dashboard({
      tickets: [ticket("EMS-7", { _tag: "AgentWorking", thread, pr: null })],
    });

    await runApp(state, DashboardRoute.Pipeline.href(), ({ play, actions }) =>
      Effect.gen(function* () {
        yield* play.click(button("Cancel"));
        yield* play.expect(HtmlLocator.role("alertdialog")).toExist();
        yield* play.click(button("Keep"));
        yield* play.expect(HtmlLocator.role("alertdialog")).toBeAbsent();
        expect(actions).toEqual([]);

        yield* play.click(button("Cancel"));
        yield* play.click(button("Yes, cancel"));
        expect(actions).toEqual([{ _tag: "CancelTicket", issueKey: IssueKey.make("EMS-7") }]);
      }),
    );
  });

  it("starts a typed ticket, and shows an inline Field error if the key is invalid", async () => {
    await runApp(dashboard(), DashboardRoute.Pipeline.href(), ({ play, actions }) =>
      Effect.gen(function* () {
        const input = HtmlLocator.role("textbox", { name: "Jira ticket" });
        yield* play.type(input, "not-a-key");
        yield* play.click(button("Start ticket"));
        yield* play.expect(Locator.text("Enter a ticket key like PROJ-123")).toExist();
        expect(actions).toEqual([]);

        yield* play.type(input, "ems-7");
        yield* play.click(button("Start ticket"));
        expect(actions).toEqual([{ _tag: "StartTicket", issueKey: IssueKey.make("EMS-7") }]);
      }),
    );
  });

  it("shows a toast when an action fails", async () => {
    await runApp(
      dashboard(),
      DashboardRoute.Pipeline.href(),
      ({ play }) =>
        Effect.gen(function* () {
          yield* play.click(button("Scan Jira now"));
          yield* play.expect(Locator.text("Jira unavailable")).toExist();
        }),
      () => Effect.succeed(ActResult.FailedAct({ reason: "Jira unavailable" })),
    );
  });
});

describe("notifications view", () => {
  it("shows persisted notifications, marks read, and navigates to Pipeline via Router", async () => {
    const firstId = NotificationId.make("EMS-7/pr");
    const state = dashboard({
      notifications: [
        {
          id: firstId,
          issueKey: IssueKey.make("EMS-7"),
          kind: "info",
          title: "EMS-7: PR #42 is open",
          body: "Fixed the export.\n\nPR: https://azure.test/pr/42",
          at,
          read: false,
        },
      ],
    });

    await runApp(state, DashboardRoute.Notifications.href(), ({ play, actions }) =>
      Effect.gen(function* () {
        yield* play.expect(link("Notifications 1")).toHaveAttribute("aria-current", "page");
        yield* play.expect(Locator.text("1 unread")).toExist();
        yield* play.expect(Locator.text("EMS-7: PR #42 is open")).toExist();

        yield* play.click(button("Mark read"));
        expect(actions).toEqual([{ _tag: "MarkNotificationRead", id: firstId }]);

        yield* play.click(button("View in Pipeline"));
        yield* play.expect(Locator.text("No tickets yet.", { exact: false })).toExist();
        yield* play.expect(link("Pipeline")).toHaveAttribute("aria-current", "page");
      }),
    );
  });
});

describe("recaps view", () => {
  const run = (state: RecapRun["state"]): RecapRun => ({
    runId: RecapRunId.make("r1"),
    recapId: "friday-recap",
    startedAt: at,
    state,
  });

  it("runs a recap and pauses its schedule", async () => {
    await runApp(dashboard(), DashboardRoute.Recaps.href(), ({ play, actions }) =>
      Effect.gen(function* () {
        yield* play.click(button("Run now"));
        yield* play.click(button("Pause"));
        expect(actions).toEqual([
          { _tag: "RunRecap", recapId: "friday-recap" },
          { _tag: "SetPaused", scheduleId: "friday-recap", paused: true },
        ]);
      }),
    );
  });

  it("can't start a second run", async () => {
    await runApp(
      dashboard({ recaps: [recap({ latestRun: run({ _tag: "Gathering" }) })] }),
      DashboardRoute.Recaps.href(),
      ({ play }) => play.expect(button("Running…")).toBeDisabled(),
    );
  });

  it("collapses recap rows by default and expands them on demand", async () => {
    const succeeded = run({
      _tag: "Succeeded",
      finishedAt: at,
      output: { tsv: "col1\tcol2\nval1\tval2", warnings: [] },
    });
    await runApp(
      dashboard({ recaps: [recap({ latestRun: succeeded, latestSuccess: succeeded })] }),
      DashboardRoute.Recaps.href(),
      ({ play }) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text("val1")).toBeAbsent();
          yield* play.expect(button("Copy TSV")).toExist();
          yield* play.click(button("Show rows (2)"));
          yield* play.expect(Locator.text("val1")).toExist();
          yield* play.click(button("Hide rows"));
          yield* play.expect(Locator.text("val1")).toBeAbsent();
        }),
    );
  });
});

describe("ticketStatus", () => {
  const status = (stage: TicketStage) => ticketStatus(ticket("EMS-7", stage));

  it("names the failing checks", () => {
    expect(status(failed)).toMatchObject({ tone: "attention", label: "CI failed" });
    expect(status(failed).detail).toBe("build");
  });

  it("offers a retry of the step that failed", () => {
    const stage: TicketStage = {
      _tag: "StepFailed",
      step: { _tag: "OpeningPr", thread, proof },
      attempt: 0,
      round: 0,
      error: "TF401398",
    };
    expect(status(stage)).toMatchObject({
      detail: "TF401398",
      buttons: [{ label: "Retry", action: { _tag: "RetryTicket", issueKey: "EMS-7" } }],
    });
  });

  it("tells a first run from a CI fix, and a PR without CI from a green one", () => {
    expect(status({ _tag: "AgentWorking", thread, pr: null }).label).toBe("Agent working");
    expect(status({ _tag: "AgentWorking", thread, pr }).label).toBe("Agent fixing CI");
    expect(status({ _tag: "CiPassed", thread, proof, pr, checks: [] }).detail).toBe(
      "No CI checks ran on this PR",
    );
  });
});
