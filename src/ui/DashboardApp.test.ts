import { DateTime } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { type Dashboard, NotificationId, type RecapView } from "../domain/dashboard.ts";
import { NonBlankString } from "../domain/common.ts";
import { RecapRunId } from "../domain/recap.ts";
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
import { Act, CopyTsv, DashboardMessage, DashboardNoDeps } from "./DashboardApp.ts";
import { ticketStatus } from "./ticketStatus.ts";

const text = (value: string) => NonBlankString.make(value);
const at = DateTime.makeUnsafe("2026-12-24T08:00:00Z");
const button = (name: string) => HtmlLocator.role("button", { name });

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

const open = (state: Dashboard) => HtmlScene.start(DashboardNoDeps, {}).loaded("dashboard", state);
const openPipeline = (state: Dashboard) => open(state).click("Pipeline");

describe("jira view", () => {
  it("starts with no project picked, lets you pick, sync, then check a synced project to list tickets", () => {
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

    // 1. Starts with no project picked
    const scene = open(dashboard());
    scene
      .expect(Locator.text("No projects picked yet", { exact: false }))
      .toExist()
      .click(button("Pick project"))
      .expectExact(
        Act.make({
          action: { _tag: "PickJiraProject", project: ems, name: "Energy Management" },
        }),
      )
      .resolve(
        Act,
        DashboardMessage.SucceededAct({
          action: { _tag: "PickJiraProject", project: ems, name: "Energy Management" },
        }),
      );

    // 2. Picked but not synced yet — user decides whether to sync
    const pickedScene = open(
      dashboard({
        pickedJiraProjects: [{ key: ems, name: "Energy Management", sync: { _tag: "NotSynced" } }],
      }),
    );
    pickedScene
      .expect(Locator.text("Not synced"))
      .toExist()
      .click(button("Sync"))
      .expectExact(Act.make({ action: { _tag: "SyncJiraProject", project: ems } }))
      .resolve(
        Act,
        DashboardMessage.SucceededAct({ action: { _tag: "SyncJiraProject", project: ems } }),
      );

    // 3. Once synced — checkbox lists tickets only after checking the project
    const syncedScene = open(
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
    syncedScene
      .expect(Locator.text("Check a synced project above to list its tickets."))
      .toExist()
      .expect(Locator.text("Unassigned bug"))
      .toBeAbsent()
      .click(HtmlLocator.role("checkbox"))
      .expect(Locator.text("Jira issues (2 of 3)"))
      .toExist()
      .expect(Locator.text("Already done"))
      .toBeAbsent()
      .click(button("Mine"))
      .expect(Locator.text("Jira issues (1 of 3)"))
      .toExist()
      .expect(Locator.text("My task"))
      .toExist()
      .click(button("Unassigned"))
      .expect(Locator.text("Unassigned bug"))
      .toExist()
      .click(button("Pick up"))
      .expectExact(Act.make({ action: { _tag: "StartTicket", issueKey: IssueKey.make("EMS-1") } }))
      .resolve(
        Act,
        DashboardMessage.SucceededAct({
          action: { _tag: "StartTicket", issueKey: IssueKey.make("EMS-1") },
        }),
      );
  });
});

describe("tickets view", () => {
  it("says it is connecting, then invites a first ticket", () => {
    const scene = HtmlScene.start(DashboardNoDeps, {});
    scene.expect(Locator.text("Connecting…")).toExist();
    scene
      .loaded("dashboard", dashboard())
      .click("Pipeline")
      .expect(Locator.text("No tickets yet", { exact: false }))
      .toExist();
  });

  it("puts what needs the user first, with links, proof and the fix action", () => {
    const failedTicket = ticket("EMS-7", failed);
    const scene = openPipeline(
      dashboard({
        tickets: [
          ticket("EMS-1", { _tag: "PickingUp" }),
          failedTicket,
          ticket("EMS-2", { _tag: "Cancelled", during: { _tag: "PickingUp" } }),
        ],
      }),
    );
    expect(scene.all(Locator.tag("h2")).map(Locator.textOf)).toEqual([
      "Needs you (1)",
      "In progress (1)",
      "Finished (1)",
    ]);
    const row = Locator.inside(HtmlLocator.role("region", { name: "Needs you" }));
    const linkTo = (name: string) => row(HtmlLocator.role("link", { name }));
    scene
      .expect(linkTo("Jira"))
      .toHaveAttribute("href", "https://jira.test/browse/EMS-7")
      .expect(linkTo("T3 thread"))
      .toHaveAttribute("href", "https://t3.test/thread-1")
      .expect(linkTo("PR #42"))
      .toHaveAttribute("href", "https://azure.test/pr/42")
      .expect(Locator.text("Fixed the export."))
      .toExist()
      .expect(Locator.tag("img").pipe(Locator.and(Locator.attr("loading"))))
      .toHaveAttribute("src", "/proof/EMS-7/0");

    const action = { _tag: "ForwardCiFailure", issueKey: failedTicket.issueKey } as const;
    scene
      .click(button("Send CI failure to T3 thread"))
      .expectExact(Act.make({ action }))
      .expect(button("Send CI failure to T3 thread"))
      .toBeDisabled()
      .resolve(Act, DashboardMessage.FailedAct({ reason: "EMS-7 has no CI failure to send" }))
      .expect(HtmlLocator.role("alert"))
      .toHaveText(/EMS-7 has no CI failure to send/)
      .click("Dismiss")
      .expect(HtmlLocator.role("alert"))
      .toBeAbsent();
  });

  it("asks before it cancels", () => {
    const run = ticket("EMS-7", failed);
    const action = { _tag: "CancelTicket", issueKey: run.issueKey } as const;
    openPipeline(dashboard({ tickets: [run] }))
      .click("Cancel")
      .click("Keep")
      .click("Cancel")
      .click("Yes, cancel")
      .expectExact(Act.make({ action }))
      .resolve(Act, DashboardMessage.SucceededAct({ action }))
      .expect(button("Yes, cancel"))
      .toBeAbsent();
  });

  it("starts a typed ticket, and checks the key first", () => {
    const input = HtmlLocator.role("textbox", { name: "Jira ticket" });
    const action = { _tag: "StartTicket", issueKey: IssueKey.make("EMS-9") } as const;
    openPipeline(dashboard())
      .expect(button("Start ticket"))
      .toBeDisabled()
      .type(input, "nope")
      .submit(input)
      .expect(HtmlLocator.role("alert"))
      .toHaveText(/like PROJ-123/)
      .type(input, " ems-9 ")
      .submit(input)
      .expectExact(Act.make({ action }))
      .resolve(Act, DashboardMessage.SucceededAct({ action }))
      .expect(input)
      .toHaveValue("");
  });

  it("scans, resumes the schedule, and shows the last scan", () => {
    const lastScan = {
      _tag: "ScanCompleted",
      at,
      found: 2,
      started: [IssueKey.make("EMS-7")],
      skipped: [
        { issueKey: IssueKey.make("OPS-1"), reason: "No repository is configured for OPS" },
      ],
    } as const;
    const resume = { _tag: "SetPaused", scheduleId: "ticket-scan", paused: false } as const;
    openPipeline(dashboard({ lastScan }))
      .expect(Locator.text("OPS-1 skipped. No repository is configured for OPS"))
      .toExist()
      .click("Scan Jira now")
      .expectExact(Act.make({ action: { _tag: "ScanTickets" } }))
      .resolve(Act, DashboardMessage.SucceededAct({ action: { _tag: "ScanTickets" } }))
      .click("Resume")
      .expectExact(Act.make({ action: resume }))
      .resolve(Act, DashboardMessage.SucceededAct({ action: resume }));
  });
});

describe("recaps view", () => {
  const run = (state: NonNullable<RecapView["latestRun"]>["state"]) => ({
    runId: RecapRunId.make("run"),
    recapId: "friday-recap" as const,
    startedAt: at,
    state,
  });
  const good = run({
    _tag: "Succeeded",
    output: { tsv: text("a\tb\nc\td"), warnings: ["Git commits: offline"] },
    finishedAt: at,
  });

  it("runs a recap and pauses its schedule", () => {
    const runNow = { _tag: "RunRecap", recapId: "friday-recap" } as const;
    const pause = { _tag: "SetPaused", scheduleId: "friday-recap", paused: true } as const;
    openPipeline(dashboard())
      .click("Recaps")
      .expect(Locator.text("Never ran"))
      .toExist()
      .click("Run now")
      .expectExact(Act.make({ action: runNow }))
      .resolve(Act, DashboardMessage.SucceededAct({ action: runNow }))
      .click("Pause")
      .expectExact(Act.make({ action: pause }))
      .resolve(Act, DashboardMessage.SucceededAct({ action: pause }));
  });

  it("copies the last good rows, also after a later failure", () => {
    const latestRun = run({ _tag: "Failed", error: "Usage limit reached", finishedAt: at });
    const scene = open(dashboard({ recaps: [recap({ latestRun, latestSuccess: good })] }));
    scene
      .click("Recaps")
      .expect(Locator.text("Usage limit reached"))
      .toExist()
      .expect(Locator.text("Incomplete. Git commits: offline"))
      .toExist()
      .expect(Locator.tag("td"))
      .toHaveCount(4)
      .click("Copy TSV")
      .expectExact(CopyTsv.make({ recapId: "friday-recap", tsv: "a\tb\nc\td" }))
      .resolve(CopyTsv, DashboardMessage.SucceededCopy({ recapId: "friday-recap" }))
      .expect(button("Copied"))
      .toExist();
  });

  it("can't start a second run", () => {
    open(dashboard({ recaps: [recap({ latestRun: run({ _tag: "Gathering" }) })] }))
      .click("Recaps")
      .expect(button("Running…"))
      .toBeDisabled();
  });
});

describe("notifications view", () => {
  it("shows persisted notifications, lets you mark read, and jumps to Pipeline", () => {
    const firstId = NotificationId.make("EMS-7/pr");
    const scene = open(
      dashboard({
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
      }),
    );

    scene
      .click(button("Notifications 1"))
      .expect(Locator.text("1 unread"))
      .toExist()
      .expect(Locator.text("EMS-7: PR #42 is open"))
      .toExist()
      .click(button("Mark read"))
      .expectExact(Act.make({ action: { _tag: "MarkNotificationRead", id: firstId } }))
      .resolve(
        Act,
        DashboardMessage.SucceededAct({ action: { _tag: "MarkNotificationRead", id: firstId } }),
      )
      .click(button("View in Pipeline"))
      .expectExact(Act.make({ action: { _tag: "MarkNotificationRead", id: firstId } }))
      .resolve(
        Act,
        DashboardMessage.SucceededAct({ action: { _tag: "MarkNotificationRead", id: firstId } }),
      )
      .expect(Locator.text("No tickets yet."))
      .toExist();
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
