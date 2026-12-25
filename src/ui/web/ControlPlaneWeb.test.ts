import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import type { Locator } from "effect/ui/testing";
import { NonBlankString, SessionId } from "../../harness/schema.ts";
import { JiraKey, JiraProjectKey } from "../../rpc/jira.ts";
import { getBotRolePreset } from "../../orchestrator/roles.ts";
import {
  ApprovalId,
  BotConfig,
  ExternalTaskSource,
  LocalTaskSource,
  ProjectConfig,
  TaskId,
  TaskRecord,
  UserActor,
  WorkTask,
  WorkTaskCreatedActivity,
  WorkTaskId,
} from "../../orchestrator/schema.ts";
import {
  ControlPlaneMessage,
  DelegateTask,
  ImportJiraIssues,
  LinkJiraProject,
  LoadJiraLinks,
  LoadJiraProjects,
  LoadJiraStatuses,
  LoadSnapshot,
  PreviewJiraIssue,
  RegisterBot,
  ResolveApproval,
  SearchJira,
  UnlinkJiraProject,
} from "../ControlPlaneLogic.ts";
import { ControlPlaneWeb } from "./ControlPlaneWeb.ts";

const decodeProject = Schema.decodeUnknownSync(ProjectConfig);
const decodeBot = Schema.decodeUnknownSync(BotConfig);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeApprovalId = Schema.decodeUnknownSync(ApprovalId);
const decodeSessionId = Schema.decodeUnknownSync(SessionId);
const decodeWorkTaskId = Schema.decodeUnknownSync(WorkTaskId);
const decodeRegisterBotArgs = Schema.decodeUnknownEffect(Schema.Struct({ bot: BotConfig }));

const mainProject = decodeProject({
  id: "proj-main",
  name: "clankerscode",
  cwd: "/tmp/project",
});

const claudeBot = decodeBot({
  id: "bot-claude",
  projectId: mainProject.id,
  name: "Claude Bot",
  target: { _tag: "Claude", model: "claude-sonnet-4-6" },
  mode: "default",
});

const geminiBot = decodeBot({
  id: "bot-gemini",
  projectId: mainProject.id,
  name: "Gemini Bot",
  target: { _tag: "Gemini", model: "gemini-4-neon" },
  mode: "plan",
});

/** Every class name used anywhere under a rendered node. */
const classesWithin = (node: Locator.Node): ReadonlyArray<string> => [
  ...(node.attrs?.["class"]?.split(" ") ?? []),
  ...(node.children ?? []).flatMap(classesWithin),
];

/** All text under a rendered node. */
const textWithin = (node: Locator.Node): string =>
  (node.text ?? "") + (node.children ?? []).map(textWithin).join("");

describe("ControlPlaneWeb", () => {
  it("renders bots, switches active bot, and submits prompt via HtmlScene", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            projects: [mainProject],
            bots: [claudeBot, geminiBot],
            workTasks: [],
            tasks: [],
          }),
        );

        const promptInput = HtmlLocator.role("textbox", { name: "Prompt" });
        const sendButton = HtmlLocator.role("button", { name: "Send" });
        const geminiBtn = HtmlLocator.role("button", { name: "Gemini Bot (Gemini)" });

        s.click(geminiBtn)
          .type(promptInput, "Audit module")
          .click(sendButton)
          .expectExact(DelegateTask);

        expect(s.pending[0]?.command.args).toEqual({
          botId: geminiBot.id,
          prompt: "Audit module",
        });
        s.resolve(DelegateTask, ControlPlaneMessage.CommandFailed({ message: "Offline" }));
        s.expect(HtmlLocator.role("alert")).toHaveText("Offline");
      }).pipe(Effect.scoped),
    );
  });

  it("renders WaitingApproval actions and dispatches ResolveApproval", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        const taskId = decodeTaskId("task-1");
        const approvalId = decodeApprovalId("approval-1");

        const waitingTask = TaskRecord.make({
          id: taskId,
          state: {
            _tag: "WaitingApproval",
            assignedBotId: claudeBot.id,
            prompt: "Edit file",
            approvals: [
              {
                id: approvalId,
                taskId,
                botId: claudeBot.id,
                toolName: "Edit",
                input: {},
              },
            ],
          },
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            projects: [mainProject],
            bots: [claudeBot],
            workTasks: [],
            tasks: [waitingTask],
          }),
        );

        s.click(HtmlLocator.role("button", { name: "Allow" }))
          .expectExact(ResolveApproval)
          .resolve(ResolveApproval, ControlPlaneMessage.CommandSucceeded());
      }).pipe(Effect.scoped),
    );
  });

  it("switches to Tasks tab, opens and closes Task Details drawer, and creates a bot", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        const taskId = decodeTaskId("task-99");
        const doneTask = TaskRecord.make({
          id: taskId,
          state: {
            _tag: "Done",
            assignedBotId: claudeBot.id,
            prompt: "Build MCP server",
            output: "Implemented MCP server successfully.",
            sessionId: decodeSessionId("sess-99"),
          },
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            projects: [mainProject],
            bots: [claudeBot],
            workTasks: [],
            tasks: [doneTask],
          }),
        );

        s.click(HtmlLocator.role("button", { name: "View details →" }));
        s.expect(HtmlLocator.role("complementary", { name: "Task Details" })).toExist();
        s.click(HtmlLocator.role("button", { name: "Close task details" }));

        s.click(HtmlLocator.role("button", { name: "Tasks (0)" }));
        s.expect(HtmlLocator.role("textbox", { name: "Prompt" })).toBeAbsent();

        s.click(HtmlLocator.role("button", { name: "Bots (1)" }))
          .click(HtmlLocator.role("button", { name: "+ Bot in clankerscode" }))
          .type(HtmlLocator.role("textbox", { name: "Bot name" }), "@reviewer")
          .type(
            HtmlLocator.role("textbox", { name: "Role instructions" }),
            "Enforce discriminated unions.",
          );

        // Pick a face, shuffle (which drops the pick from the old batch), pick again
        const checkedOf = (name: string) =>
          HtmlLocator.checked(s.get(HtmlLocator.role("radio", { name })));
        expect(checkedOf("Automatic face")).toBe(true);
        s.click(HtmlLocator.role("radio", { name: "Face 2" }));
        expect(checkedOf("Face 2")).toBe(true);
        expect(checkedOf("Automatic face")).toBe(false);
        s.click(HtmlLocator.role("button", { name: "Shuffle faces" }));
        expect(checkedOf("Automatic face")).toBe(true);
        s.click(HtmlLocator.role("radio", { name: "Face 1" }))
          .click(HtmlLocator.role("button", { name: "Create Bot" }))
          .expectExact(RegisterBot);

        const createdBot = (yield* decodeRegisterBotArgs(s.pending[0]?.command.args)).bot;
        // Faces are unique to this form (project + bot count), one shuffle in: round 1
        expect(createdBot.avatarSeed).toBe("face.proj-main.1.1.0");
        expect(String(createdBot.id)).toBe("proj-main-reviewer");
        expect(createdBot.projectId).toBe(mainProject.id);
        expect(createdBot.systemPrompt).toBe("Enforce discriminated unions.");
        s.resolve(RegisterBot, ControlPlaneMessage.BotRegistered({ bot: createdBot }));
        s.expect(HtmlLocator.role("button", { name: "@reviewer (Claude)" })).toExist();
      }).pipe(Effect.scoped),
    );
  });

  it("finds Jira work in a dialog, previews it, and imports picks", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        const key = Schema.decodeUnknownSync(JiraKey);
        const text = Schema.decodeUnknownSync(NonBlankString);
        const projectKey = Schema.decodeUnknownSync(JiraProjectKey);
        const imported = WorkTask.make({
          id: decodeWorkTaskId("wt-1"),
          projectId: mainProject.id,
          title: "Already here",
          description: "",
          status: "todo",
          source: ExternalTaskSource.make({ provider: "jira", externalKey: key("ABC-1") }),
          details: "",
          activity: [],
          updatedAt: 1,
        });
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            projects: [mainProject],
            bots: [],
            workTasks: [imported],
            tasks: [],
          }),
        );
        s.click(HtmlLocator.role("button", { name: "Tasks (1)" })).click(
          HtmlLocator.role("button", { name: "Find Jira work for clankerscode" }),
        );
        s.expect(HtmlLocator.role("dialog", { name: "Find Jira work for clankerscode" })).toExist();
        // Without the links nothing is known to be synced: no search, just a retry
        s.resolve(
          LoadJiraLinks,
          ControlPlaneMessage.JiraLinksLoadFailed({ projectId: mainProject.id, message: "db" }),
        ).keepPending(LoadJiraProjects);
        expect(textWithin(s.get(HtmlLocator.role("alert")))).toContain("db");
        s.click(HtmlLocator.role("button", { name: "Retry" })).expectExact(
          LoadJiraProjects,
          LoadJiraLinks,
        );
        s.resolve(
          LoadJiraLinks,
          ControlPlaneMessage.LoadedJiraLinks({
            overview: {
              projectId: mainProject.id,
              links: [
                {
                  jiraProject: projectKey("ABC"),
                  copy: {
                    _tag: "Ready",
                    syncedAt: 0,
                    issueCount: 12,
                    refreshing: false,
                    lastError: null,
                  },
                },
              ],
              suggestions: [{ jiraProject: projectKey("XYZ"), mentions: 4 }],
            },
          }),
        );
        s.resolve(
          LoadJiraProjects,
          ControlPlaneMessage.LoadedJiraProjects({
            list: {
              recent: [{ key: projectKey("ABC"), name: "Alphabet" }],
              all: [
                { key: projectKey("ABC"), name: "Alphabet" },
                { key: projectKey("XYZ"), name: "Last letters" },
              ],
            },
          }),
        );
        expect(
          HtmlLocator.value(s.get(HtmlLocator.role("combobox", { name: "Jira project" }))),
        ).toBe("ABC");
        expect(HtmlLocator.checked(s.get(HtmlLocator.role("radio", { name: "Nobody" })))).toBe(
          true,
        );
        // The synced copy and what else the repository mentions
        const sync = textWithin(s.get(HtmlLocator.role("paragraph", { name: "Sync" })));
        expect(sync).toMatch(/ABC synced .* · 12 items/);
        s.expect(HtmlLocator.role("button", { name: "Refresh" })).toExist();
        // Only synced projects are searched; the rest wait in "Sync another project",
        // what the repository mentions first
        const picker = HtmlLocator.role("combobox", { name: "Jira project" });
        expect(textWithin(s.get(picker))).toBe("Alphabet (ABC)");
        expect(
          textWithin(s.get(HtmlLocator.role("combobox", { name: "Sync another project" }))),
        ).toContain("Last letters (XYZ) · 4×");
        // The project's own statuses, unfinished ones ticked
        s.resolve(
          LoadJiraStatuses,
          ControlPlaneMessage.LoadedJiraStatuses({
            jiraProject: projectKey("ABC"),
            statuses: [
              { name: "To Do", category: "new" },
              { name: "In Review", category: "indeterminate" },
              { name: "Done", category: "done" },
            ],
          }),
        );
        expect(HtmlLocator.checked(s.get(HtmlLocator.role("checkbox", { name: "To Do" })))).toBe(
          true,
        );
        expect(HtmlLocator.checked(s.get(HtmlLocator.role("checkbox", { name: "Done" })))).toBe(
          false,
        );
        s.resolve(
          SearchJira,
          ControlPlaneMessage.LoadedJiraIssues({
            result: {
              jql: "x",
              issues: [
                {
                  key: key("ABC-1"),
                  summary: "Already here",
                  status: "To Do",
                  statusCategory: "new",
                  issueType: "Task",
                  assignee: null,
                  url: null,
                },
                {
                  key: key("ABC-2"),
                  summary: "Fresh work",
                  status: "To Do",
                  statusCategory: "new",
                  issueType: "Bug",
                  assignee: null,
                  url: null,
                },
              ],
              truncated: false,
              source: { _tag: "Local", syncedAt: 0 },
            },
            filter: {
              project: projectKey("ABC"),
              assignee: "unassigned",
              status: { _tag: "NotDone" },
              text: "",
            },
          }),
        );
        expect(textWithin(s.get(HtmlLocator.role("region", { name: "Results" })))).toContain(
          "From your copy, synced",
        );
        s.click(HtmlLocator.role("button", { name: "Unlink" })).expectExact(UnlinkJiraProject);
        s.resolve(UnlinkJiraProject, ControlPlaneMessage.JiraLinkChangeFailed({ message: "x" }));
        s.change(HtmlLocator.role("combobox", { name: "Sync another project" }), "XYZ").expectExact(
          LinkJiraProject.make({
            input: { projectId: mainProject.id, jiraProject: projectKey("XYZ") },
          }),
        );
        s.resolve(LinkJiraProject, ControlPlaneMessage.JiraLinkChangeFailed({ message: "x" }));

        // Already a task here: listed, but nothing to pick
        s.expect(HtmlLocator.role("checkbox", { name: "Pick ABC-1" })).toBeAbsent();
        s.expect(HtmlLocator.role("checkbox", { name: "Pick ABC-2" })).toExist();

        // Read it in the preview pane, then pick it from there
        s.click(HtmlLocator.role("button", { name: /Fresh work/ })).expectExact(PreviewJiraIssue);
        s.resolve(
          PreviewJiraIssue,
          ControlPlaneMessage.LoadedJiraPreview({
            issue: {
              key: key("ABC-2"),
              summary: "Fresh work",
              status: "To Do",
              statusCategory: "new",
              issueType: "Bug",
              assignee: null,
              url: text("https://acme.atlassian.net/browse/ABC-2"),
              description: "## Problem\n\nIt leaks.",
            },
          }),
        );
        const preview = textWithin(s.get(HtmlLocator.role("region", { name: "Preview" })));
        expect(preview).toContain("It leaks.");
        s.expect(HtmlLocator.role("link", { name: "Open in Jira ↗" })).toExist();
        s.click(HtmlLocator.role("button", { name: "Pick this one" }));
        expect(
          HtmlLocator.checked(s.get(HtmlLocator.role("checkbox", { name: "Pick ABC-2" }))),
        ).toBe(true);

        // Picks show in the footer and can be dropped from there
        s.click(HtmlLocator.role("button", { name: "Unpick ABC-2" }));
        s.expect(HtmlLocator.role("button", { name: "Unpick ABC-2" })).toBeAbsent();
        s.click(HtmlLocator.role("checkbox", { name: "Pick ABC-2" }));
        s.expect(HtmlLocator.role("button", { name: "Unpick ABC-2" })).toExist();

        // A filter click searches again, statuses too
        s.click(HtmlLocator.role("checkbox", { name: "Done" })).expectExact(SearchJira);
        s.resolve(SearchJira, ControlPlaneMessage.JiraSearchFailed({ message: "offline" }));
        s.click(HtmlLocator.role("radio", { name: "Me" })).expectExact(SearchJira);
        s.resolve(SearchJira, ControlPlaneMessage.JiraSearchFailed({ message: "offline" }));

        s.click(HtmlLocator.role("button", { name: "Import 1 as task" })).expectExact(
          ImportJiraIssues,
        );
        expect(s.pending[0]?.command.args).toEqual({
          input: { projectId: mainProject.id, keys: ["ABC-2"] },
        });
        s.resolve(
          ImportJiraIssues,
          ControlPlaneMessage.JiraIssuesImported({
            projectId: mainProject.id,
            result: {
              imported: [
                WorkTask.make({
                  ...imported,
                  id: decodeWorkTaskId("wt-2"),
                  title: "Fresh work",
                  source: ExternalTaskSource.make({ provider: "jira", externalKey: key("ABC-2") }),
                }),
              ],
              alreadyImported: [],
            },
          }),
        );
        s.expect(
          HtmlLocator.role("dialog", { name: "Find Jira work for clankerscode" }),
        ).toBeAbsent();
      }).pipe(Effect.scoped),
    );
  });

  it("renders bot cards with role, current work and track record", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        const builder = decodeBot({
          ...claudeBot,
          name: "@builder",
          systemPrompt: getBotRolePreset("builder").systemPrompt,
        });
        const tinkerer = decodeBot({
          ...claudeBot,
          id: "bot-tinkerer",
          name: "tinkerer",
          systemPrompt: "You only fix printers.",
        });
        const runningId = decodeTaskId("task-run");
        const failedId = decodeTaskId("task-old");

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            projects: [mainProject],
            bots: [builder, geminiBot, tinkerer],
            workTasks: [
              WorkTask.make({
                id: decodeWorkTaskId("wt-1"),
                projectId: mainProject.id,
                title: "Wire the flux capacitor",
                description: "",
                status: "in_progress",
                source: LocalTaskSource.make({}),
                details: "",
                assignedBotId: builder.id,
                activity: [WorkTaskCreatedActivity.make({ at: 1, actor: UserActor.make({}) })],
                updatedAt: 1,
              }),
            ],
            tasks: [
              TaskRecord.make({
                id: failedId,
                state: {
                  _tag: "Failed",
                  assignedBotId: builder.id,
                  prompt: "Old",
                  error: "boom",
                  output: "",
                },
              }),
              TaskRecord.make({
                id: runningId,
                state: { _tag: "Running", assignedBotId: builder.id, prompt: "Wire it" },
              }),
            ],
          }),
        );

        const builderCard = HtmlLocator.role("button", { name: "@builder (Claude)" });
        s.expect(builderCard).toHaveText(/Builder/);
        s.expect(builderCard).toHaveText(/working/);
        s.expect(builderCard).toHaveText(/Wire the flux capacitor/);
        s.expect(builderCard).toHaveText(/0 shipped · 1 broke · 2 runs/);
        // Builders wear the hard hat; bots without a preset role wear nothing.
        expect(classesWithin(s.get(builderCard))).toContain("clanker-gear-builder");

        const geminiCard = HtmlLocator.role("button", { name: "Gemini Bot (Gemini)" });
        s.expect(geminiCard).toHaveText(/Freelancer/);
        s.expect(geminiCard).toHaveText(/read-only/);
        s.expect(geminiCard).toHaveText(/Fresh out of the box/);

        const tinkererCard = HtmlLocator.role("button", { name: "tinkerer (Claude)" });
        s.expect(tinkererCard).toHaveText(/Custom role/);
        s.expect(tinkererCard).toHaveText(/No messages yet/);
        expect(classesWithin(s.get(tinkererCard)).some((c) => c.startsWith("clanker-gear"))).toBe(
          false,
        );
      }).pipe(Effect.scoped),
    );
  });
});
