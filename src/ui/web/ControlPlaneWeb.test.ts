import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import {
  HarnessCatalog,
  HarnessCommandsReady,
  HarnessModelsFallback,
  HarnessModelsReady,
  HarnessUsageAvailable,
  HarnessUsageSnapshot,
  HarnessUsageUnavailable,
  ModelOption,
  SlashCommandOption,
} from "../../harness/controlsSchema.ts";
import {
  ClaudeModel,
  NonBlankString,
  SessionId,
  ToolCallId,
  UsageWindow,
} from "../../harness/schema.ts";
import {
  AlwaysAllowOffer,
  ApprovalAllow,
  ApprovalAllowAlways,
  ApprovalDeny,
  ClaudeAcceptEditsGrant,
  PlanApprove,
  PlanFinishReadOnly,
  PlanKeepPlanning,
  QuestionAnswer,
  QuestionAnswered,
  QuestionDismissed,
  QuestionItem,
  QuestionOption,
} from "../../harness/userRequests.ts";
import {
  RoutineId,
  RoutineListResult,
  RoutineRun,
  RoutineRunDone,
  RoutineRunId,
  RoutineSummary,
} from "../../routines/schema.ts";
import { JiraKey, JiraProjectKey } from "../../rpc/jira.ts";
import { STARTER_ROLES } from "../../orchestrator/roles.ts";
import {
  ApprovalId,
  BotConfig,
  ChatSession,
  ChatSessionId,
  ExternalTaskSource,
  LocalTaskSource,
  PendingApprovalRequest,
  PendingPlanRequest,
  PendingQuestionRequest,
  ProjectConfig,
  TaskId,
  TaskRecord,
  ToolCallFailed,
  ToolCallSucceeded,
  ToolCallTrace,
  UserActor,
  WorkTask,
  WorkTaskCreatedActivity,
  WorkTaskDispatchedActivity,
  WorkTaskId,
} from "../../orchestrator/schema.ts";
import {
  ArchiveChatSession,
  ControlPlaneMessage,
  CopyRoutineOutput,
  CreateChatSession,
  DelegateTask,
  DeleteChatSession,
  DispatchWorkTask,
  RemoveBot,
  UpdateBot,
  UpdateChatSession,
  UpdateWorkTask,
  ImportJiraIssues,
  LinkJiraProject,
  LoadHarnessModels,
  LoadHarnessUsage,
  LoadJiraLinks,
  LoadJiraProjects,
  LoadJiraStatuses,
  LoadRoutineRuns,
  LoadRoutines,
  LoadSlashCommands,
  LoadSnapshot,
  LoadTaskTrace,
  PreviewJiraIssue,
  RegisterBot,
  ResetBotSession,
  ResolveApproval,
  RunRoutine,
  SearchJira,
  SendToChatSession,
  SetRoutinePaused,
  UnlinkJiraProject,
  UpdateRole,
} from "../ControlPlaneLogic.ts";
import { ControlPlaneWeb } from "./ControlPlaneWeb.ts";

const decodeProject = Schema.decodeUnknownSync(ProjectConfig);
const decodeBot = Schema.decodeUnknownSync(BotConfig);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeApprovalId = Schema.decodeUnknownSync(ApprovalId);
const decodeSessionId = Schema.decodeUnknownSync(SessionId);
const decodeToolCallId = Schema.decodeUnknownSync(ToolCallId);
const decodeWorkTaskId = Schema.decodeUnknownSync(WorkTaskId);
const decodeKeyed = Schema.decodeUnknownSync(Schema.Struct({ elementKey: Schema.String }));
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
  target: { _tag: "Claude", model: "claude-sonnet-5-6" },
  role: { _tag: "Own", mode: "default", workerSetup: "slim" },
});

const geminiBot = decodeBot({
  id: "bot-gemini",
  projectId: mainProject.id,
  name: "Gemini Bot",
  target: { _tag: "Gemini", model: "gemini-4-neon" },
  role: { _tag: "Own", mode: "plan", workerSetup: "slim" },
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
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [claudeBot, geminiBot],
            chatSessions: [],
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

  it("gives each conversation its own message list, so none inherits another's scroll", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [claudeBot, geminiBot],
            chatSessions: [],
            workTasks: [],
            tasks: [],
          }),
        );
        const messageListKey = () =>
          decodeKeyed(Locator.elements(s.root).find((node) => node.attrs?.["class"] === "messages"))
            .elementKey;

        s.click(HtmlLocator.role("button", { name: "Claude Bot (Claude)" }));
        expect(messageListKey()).toBe(claudeBot.id);
        s.click(HtmlLocator.role("button", { name: "Gemini Bot (Gemini)" }));
        expect(messageListKey()).toBe(geminiBot.id);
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
          owner: { _tag: "Bot", botId: claudeBot.id },
          state: {
            _tag: "WaitingApproval",
            prompt: "Edit file",
            approvals: [
              {
                id: approvalId,
                taskId,
                owner: { _tag: "Bot", botId: claudeBot.id },
                toolName: "Edit",
                input: {},
              },
            ],
          },
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [claudeBot],
            chatSessions: [],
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
          owner: { _tag: "Bot", botId: claudeBot.id },
          state: {
            _tag: "Done",
            prompt: "Build MCP server",
            output: "Implemented MCP server successfully.",
            answerStart: 0,
            sessionId: decodeSessionId("sess-99"),
          },
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [claudeBot],
            chatSessions: [],
            workTasks: [],
            tasks: [doneTask],
          }),
        );

        s.expect(HtmlLocator.role("button", { name: "View details →" })).toBeAbsent();
        s.expect(HtmlLocator.role("complementary", { name: "Task Details" })).toBeAbsent();

        s.click(HtmlLocator.role("button", { name: "Tasks (0)" }));
        s.expect(HtmlLocator.role("textbox", { name: "Prompt" })).toBeAbsent();

        s.click(HtmlLocator.role("button", { name: "Bots (1)" }))
          .click(HtmlLocator.role("button", { name: "+ New in clankerscode" }))
          .click(HtmlLocator.role("button", { name: /ongoing conversation/ }))
          .click(HtmlLocator.role("button", { name: "← Back" }))
          .click(HtmlLocator.role("button", { name: /ongoing conversation/ }));
        // A shared role: named after it, its settings shown rather than edited here
        s.change(HtmlLocator.role("combobox", { name: "Role" }), "reviewer");
        expect(HtmlLocator.value(s.get(HtmlLocator.role("textbox", { name: "Bot name" })))).toBe(
          "@reviewer",
        );
        expect(
          textWithin(s.get(HtmlLocator.role("paragraph", { name: "Role summary" }))),
        ).toContain("Read-only");
        s.expect(HtmlLocator.role("textbox", { name: "Role instructions" })).toBeAbsent();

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
        expect(createdBot.role).toEqual({ _tag: "Shared", roleId: "reviewer" });
        s.resolve(RegisterBot, ControlPlaneMessage.BotRegistered({ bot: createdBot }));
        s.expect(HtmlLocator.role("button", { name: "@reviewer (Claude)" })).toExist();
        s.expect(HtmlLocator.role("region", { name: "Bots" })).toExist();

        // Collapsing and re-expanding a sidebar group hides and restores its cards
        s.click(HtmlLocator.role("button", { name: /^▾?▸?\s*Bots(?! \()/ }));
        s.expect(HtmlLocator.role("button", { name: "@reviewer (Claude)" })).toBeAbsent();
        s.click(HtmlLocator.role("button", { name: /^▾?▸?\s*Bots(?! \()/ }));
        s.expect(HtmlLocator.role("button", { name: "@reviewer (Claude)" })).toExist();

        // A new bot starts in the first role
        s.click(HtmlLocator.role("button", { name: "+ New in clankerscode" }))
          .click(HtmlLocator.role("button", { name: /ongoing conversation/ }))
          .click(HtmlLocator.role("button", { name: "Create Bot" }))
          .expectExact(RegisterBot);
        const createdLead = (yield* decodeRegisterBotArgs(s.pending[0]?.command.args)).bot;
        expect(createdLead.role).toEqual({ _tag: "Shared", roleId: "lead" });
        s.resolve(RegisterBot, ControlPlaneMessage.BotRegistered({ bot: createdLead }));
        s.expect(HtmlLocator.role("button", { name: "@lead (Claude)" })).toExist();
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
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [],
            chatSessions: [],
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

  it("edits shared roles in their own dialog, and keeps roles bots still have", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        const builder = decodeBot({
          ...claudeBot,
          name: "@builder",
          role: { _tag: "Shared", roleId: "builder" },
        });
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [builder],
            chatSessions: [],
            workTasks: [],
            tasks: [],
          }),
        );
        s.click(HtmlLocator.role("button", { name: "Roles" }));
        const dialog = HtmlLocator.role("dialog", { name: "Roles" });
        s.expect(dialog).toExist();
        expect(textWithin(s.get(HtmlLocator.role("navigation", { name: "All roles" })))).toContain(
          "Builder / Implementer1 bot",
        );

        // A role a bot has can't be deleted; it says who has it
        s.click(HtmlLocator.role("button", { name: /Builder \/ Implementer/ }));
        s.expect(HtmlLocator.role("button", { name: "Delete role" })).toBeAbsent();
        expect(textWithin(s.get(HtmlLocator.role("form", { name: "Role" })))).toContain(
          "Held by @builder",
        );

        // Edits are saved as the whole role
        s.click(HtmlLocator.role("button", { name: /Lead \/ Coordinator/ }));
        s.expect(HtmlLocator.role("button", { name: "Delete role" })).toExist();
        s.change(HtmlLocator.role("combobox", { name: "Holds" }), "flask");
        s.click(HtmlLocator.role("button", { name: "Save role" })).expectExact(UpdateRole);
        expect(s.pending[0]?.command.args).toMatchObject({
          role: { id: "lead", gear: { hat: "crown", prop: "flask" } },
        });
        s.resolve(UpdateRole, ControlPlaneMessage.CommandSucceeded());
      }).pipe(Effect.scoped),
    );
  });

  it("keeps bot cards to avatar, name, status, role and model", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        const builder = decodeBot({
          ...claudeBot,
          name: "@builder",
          role: { _tag: "Shared", roleId: "builder" },
        });
        const tinkerer = decodeBot({
          ...claudeBot,
          id: "bot-tinkerer",
          name: "tinkerer",
          role: {
            _tag: "Own",
            mode: "default",
            workerSetup: "slim",
            systemPrompt: "You only fix printers.",
          },
        });
        const runningId = decodeTaskId("task-run");
        const failedId = decodeTaskId("task-old");

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [builder, geminiBot, tinkerer],
            chatSessions: [],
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
                owner: { _tag: "Bot", botId: builder.id },
                state: {
                  _tag: "Failed",
                  prompt: "Old",
                  error: "boom",
                  output: "",
                },
              }),
              TaskRecord.make({
                id: runningId,
                owner: { _tag: "Bot", botId: builder.id },
                state: { _tag: "Running", prompt: "Wire it" },
              }),
            ],
          }),
        );

        const builderCard = HtmlLocator.role("button", { name: "@builder (Claude)" });
        s.expect(builderCard).toHaveText(/Builder/);
        s.expect(builderCard).toHaveText(/working/);
        s.expect(builderCard).toHaveText(/claude-sonnet-5-6/);
        // Small cards: no current work, last message or run stats.
        expect(textWithin(s.get(builderCard))).not.toMatch(
          /Wire the flux capacitor|Wire it|shipped|per task/i,
        );
        // Builders wear the hard hat; bots without a preset role wear nothing.
        expect(classesWithin(s.get(builderCard))).toContain("clanker-gear-builder");

        const geminiCard = HtmlLocator.role("button", { name: "Gemini Bot (Gemini)" });
        s.expect(geminiCard).toHaveText(/gemini-4-neon/);
        expect(textWithin(s.get(geminiCard))).not.toMatch(
          /read-only|Fresh out of the box|Freelancer/,
        );

        const tinkererCard = HtmlLocator.role("button", { name: "tinkerer (Claude)" });
        expect(textWithin(s.get(tinkererCard))).not.toMatch(/Custom role|Freelancer/);
        expect(classesWithin(s.get(tinkererCard)).some((c) => c.startsWith("clanker-gear"))).toBe(
          false,
        );
      }).pipe(Effect.scoped),
    );
  });

  it("starts a one-off chat session, sends a prompt, closes it, and resets a bot session", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        const botSession = ChatSession.make({
          id: ChatSessionId.make("sess-bot-1"),
          projectId: mainProject.id,
          owner: { _tag: "Bot", botId: claudeBot.id },
          target: claudeBot.target,
          cwd: mainProject.cwd,
          mode: "default",
          contextUsage: { usedTokens: 42_000, maxTokens: 200_000 },
          archived: false,
          setup: "full",
          createdAt: 1,
          updatedAt: 1,
        });

        // A worker of the same bot, used more recently than its own conversation
        const workTask = WorkTask.make({
          id: decodeWorkTaskId("wt-1"),
          projectId: mainProject.id,
          title: "Side job",
          description: "",
          status: "done",
          source: LocalTaskSource.make({}),
          details: "",
          assignedBotId: claudeBot.id,
          activity: [
            {
              _tag: "Dispatched",
              at: 2,
              actor: UserActor.make({}),
              botId: claudeBot.id,
              runId: decodeTaskId("task-worker"),
            },
          ],
          updatedAt: 2,
        });
        const workerSession = ChatSession.make({
          ...botSession,
          id: ChatSessionId.make("sess-worker"),
          owner: { _tag: "WorkTask", botId: claudeBot.id, workTaskId: workTask.id },
          contextUsage: { usedTokens: 9_000, maxTokens: 200_000 },
          setup: "slim",
          updatedAt: 2,
        });
        const workerRun = TaskRecord.make({
          id: decodeTaskId("task-worker"),
          owner: { _tag: "Bot", botId: claudeBot.id, chatSessionId: workerSession.id },
          state: { _tag: "Running", prompt: "Side job" },
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [claudeBot],
            chatSessions: [botSession, workerSession],
            workTasks: [workTask],
            tasks: [workerRun],
          }),
        );

        // The header meters the bot's own conversation, where a typed message goes, not its worker
        s.expect(HtmlLocator.role("status", { name: "Context 42k / 200k (21%)" })).toExist();
        s.expect(HtmlLocator.role("article")).toHaveText(/Delegated by .*worker/);

        // Reset session button appears for bots with an active bot session
        s.click(HtmlLocator.role("button", { name: "Reset session" }))
          .expectExact(ResetBotSession)
          .resolve(ResetBotSession, ControlPlaneMessage.CommandSucceeded());

        // Start a one-off chat session via the step-by-step create dialog
        s.click(HtmlLocator.role("button", { name: "+ New in clankerscode" }))
          .click(HtmlLocator.role("button", { name: /One-off chat/ }))
          .type(HtmlLocator.role("textbox", { name: "Chat title" }), "Quick triage")
          .click(HtmlLocator.role("button", { name: "Start Chat" }))
          .expectExact(CreateChatSession);

        const created = ChatSession.make({
          id: ChatSessionId.make("sess-oneoff-1"),
          projectId: mainProject.id,
          owner: { _tag: "OneOff", title: NonBlankString.make("Quick triage") },
          target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
          cwd: mainProject.cwd,
          mode: "default",
          archived: false,
          setup: "full",
          createdAt: 2,
          updatedAt: 2,
        });
        s.resolve(CreateChatSession, ControlPlaneMessage.ChatSessionCreated({ session: created }));
        s.expect(HtmlLocator.role("region", { name: "One-off" })).toExist();

        // Sending a prompt dispatches SendToChatSession instead of DelegateTask
        s.type(HtmlLocator.role("textbox", { name: "Prompt" }), "Explain this stack trace")
          .click(HtmlLocator.role("button", { name: "Send" }))
          .expectExact(SendToChatSession);
        expect(s.pending[0]?.command.args).toEqual({
          chatSessionId: created.id,
          prompt: "Explain this stack trace",
        });
        s.resolve(SendToChatSession, ControlPlaneMessage.CommandSucceeded());

        // Closing the chat dispatches ArchiveChatSession and immediately falls back to the bot
        s.click(HtmlLocator.role("button", { name: "Close chat" }))
          .expectExact(ArchiveChatSession)
          .resolve(
            ArchiveChatSession,
            ControlPlaneMessage.ChatSessionArchived({
              session: ChatSession.make({ ...created, archived: true, updatedAt: 3 }),
            }),
          );
      }).pipe(Effect.scoped),
    );
  });

  it("renames, re-models and deletes a bot or chat from its header", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        const chat = ChatSession.make({
          id: ChatSessionId.make("sess-1"),
          projectId: mainProject.id,
          owner: { _tag: "OneOff", title: NonBlankString.make("Scratch") },
          target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
          cwd: mainProject.cwd,
          mode: "default",
          archived: false,
          setup: "full",
          createdAt: 1,
          updatedAt: 1,
        });
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            projects: [mainProject],
            roles: STARTER_ROLES,
            bots: [claudeBot],
            chatSessions: [chat],
            workTasks: [],
            tasks: [],
          }),
        );

        s.click(HtmlLocator.role("button", { name: "Claude Bot (Claude)" })).click(
          HtmlLocator.role("button", { name: "Edit Claude Bot" }),
        );
        const form = HtmlLocator.role("form", { name: "Edit Claude Bot" });
        s.expect(form).toExist();
        s.type(HtmlLocator.role("textbox", { name: "Name" }), "@renamed").change(
          HtmlLocator.role("combobox", { name: "Model" }),
          "Gemini/gemini-helium",
        );
        s.expect(form).toHaveText(/Gemini starts a fresh context/);
        s.type(HtmlLocator.role("textbox", { name: "Notes" }), "Be brief.");
        s.click(HtmlLocator.role("button", { name: "Save" })).expectExact(UpdateBot);
        expect(s.pending[0]?.command.args).toEqual({
          input: {
            botId: claudeBot.id,
            name: "@renamed",
            target: { _tag: "Gemini", model: "gemini-helium" },
            notes: { before: "", after: "Be brief." },
          },
        });
        const renamed = decodeBot({
          ...claudeBot,
          name: "@renamed",
          target: { _tag: "Gemini", model: "gemini-helium" },
        });
        s.resolve(UpdateBot, ControlPlaneMessage.BotUpdated({ bot: renamed }));
        s.expect(form).toBeAbsent();
        s.expect(HtmlLocator.role("button", { name: "@renamed (Gemini)" })).toExist();

        // Deleting asks first
        s.click(HtmlLocator.role("button", { name: "Delete @renamed" }));
        s.expect(HtmlLocator.role("group", { name: "Delete @renamed?" })).toExist();
        s.click(HtmlLocator.role("button", { name: "Delete" })).expectExact(RemoveBot);
        s.resolve(RemoveBot, ControlPlaneMessage.BotRemoved({ botId: claudeBot.id }));
        s.expect(HtmlLocator.role("button", { name: "@renamed (Gemini)" })).toBeAbsent();

        s.click(HtmlLocator.role("button", { name: "Scratch (one-off Claude)" }))
          .click(HtmlLocator.role("button", { name: "Edit Scratch" }))
          .type(HtmlLocator.role("textbox", { name: "Name" }), "Triage")
          .click(HtmlLocator.role("button", { name: "Save" }))
          .expectExact(UpdateChatSession);
        expect(s.pending[0]?.command.args).toEqual({
          input: { chatSessionId: chat.id, title: "Triage", target: chat.target },
        });
        s.resolve(
          UpdateChatSession,
          ControlPlaneMessage.ChatSessionEdited({
            session: ChatSession.make({
              ...chat,
              owner: { _tag: "OneOff", title: NonBlankString.make("Triage") },
            }),
          }),
        );
        s.click(HtmlLocator.role("button", { name: "Delete Triage" }))
          .click(HtmlLocator.role("button", { name: "Delete" }))
          .expectExact(DeleteChatSession);
        s.resolve(
          DeleteChatSession,
          ControlPlaneMessage.ChatSessionDeleted({ chatSessionId: chat.id }),
        );
        s.expect(HtmlLocator.role("button", { name: "Triage (one-off Claude)" })).toBeAbsent();
      }).pipe(Effect.scoped),
    );
  });

  it("opens the Routines view from the rail, displays run output, and triggers Run now / Pause", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            projects: [mainProject],
            roles: STARTER_ROLES,
            bots: [claudeBot],
            chatSessions: [],
            workTasks: [],
            tasks: [],
          }),
        );

        const routineId = RoutineId.make("friday-recap");
        const run = RoutineRun.make({
          id: RoutineRunId.make("run-1"),
          routineId,
          trigger: "cron",
          state: RoutineRunDone.make({
            startedAt: 1_700_000_000_000,
            finishedAt: 1_700_000_001_200,
            output: "## Shipped\n- PROJ-1",
            rawInput: "raw jira json",
          }),
        });
        const summary = RoutineSummary.make({
          id: routineId,
          name: NonBlankString.make("Friday weekly recap"),
          cron: NonBlankString.make("0 17 * * 5"),
          filePath: "/tmp/local/routines/friday-recap.ts",
          paused: false,
          nextRunAt: 1_700_100_000_000,
          latestRun: run,
        });

        s.click(HtmlLocator.role("button", { name: "Routines" }))
          .expectExact(LoadRoutines)
          .resolve(
            LoadRoutines,
            ControlPlaneMessage.LoadedRoutines({
              result: RoutineListResult.make({
                routinesDir: "/tmp/local/routines",
                routines: [summary],
                loadErrors: [],
              }),
            }),
          )
          .expectExact(LoadRoutineRuns)
          .resolve(
            LoadRoutineRuns,
            ControlPlaneMessage.LoadedRoutineRuns({ routineId, runs: [run] }),
          );

        const routinesRegion = HtmlLocator.role("region", { name: "Routines" });
        expect(textWithin(s.get(routinesRegion))).toContain("Friday weekly recap");
        expect(textWithin(s.get(routinesRegion))).toContain("Every Friday at 17:00");
        expect(textWithin(s.get(routinesRegion))).toContain("Next: ");
        expect(textWithin(s.get(routinesRegion))).toContain("## Shipped");

        // Copy output to clipboard
        s.click(HtmlLocator.role("button", { name: "Copy" })).expectExact(CopyRoutineOutput);
        expect(s.pending[0]?.command.args).toEqual({
          runId: run.id,
          text: "## Shipped\n- PROJ-1",
        });
        s.resolve(CopyRoutineOutput, ControlPlaneMessage.RoutineOutputCopied({ runId: run.id }));
        s.expect(HtmlLocator.role("button", { name: "Copied ✓" })).toExist();

        // Switch to Raw input tab
        s.click(HtmlLocator.role("button", { name: "Raw input" }));
        expect(textWithin(s.get(routinesRegion))).toContain("raw jira json");

        // Trigger Run now
        s.click(HtmlLocator.role("button", { name: "Run now" })).expectExact(RunRoutine);
        expect(s.pending[0]?.command.args).toEqual({ routineId });
        s.resolve(RunRoutine, ControlPlaneMessage.RoutineRan({ run }))
          .resolve(
            LoadRoutines,
            ControlPlaneMessage.LoadedRoutines({
              result: RoutineListResult.make({
                routinesDir: "/tmp/local/routines",
                routines: [summary],
                loadErrors: [],
              }),
            }),
          )
          .resolve(
            LoadRoutineRuns,
            ControlPlaneMessage.LoadedRoutineRuns({ routineId, runs: [run] }),
          );

        // Toggle Pause
        s.click(HtmlLocator.role("button", { name: "Pause" })).expectExact(SetRoutinePaused);
        expect(s.pending[0]?.command.args).toEqual({ routineId, paused: true });
        s.resolve(SetRoutinePaused, ControlPlaneMessage.CommandSucceeded());
      }).pipe(Effect.scoped),
    );
  });

  it("settles work tasks (accept, send back with comment, reopen, status select) and disables controls while a run is active", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        const doneRunId = decodeTaskId("task-done");
        const activeRunId = decodeTaskId("task-active");
        const reviewTask = WorkTask.make({
          id: decodeWorkTaskId("wt-rev"),
          projectId: mainProject.id,
          title: "Add trace drawer",
          description: "Show tools",
          status: "in_review",
          source: LocalTaskSource.make({}),
          assignedBotId: claudeBot.id,
          details: "Implemented",
          activity: [
            WorkTaskDispatchedActivity.make({
              at: 1,
              actor: UserActor.make({}),
              botId: claudeBot.id,
              runId: doneRunId,
            }),
          ],
          updatedAt: 1,
        });
        const runningTask = WorkTask.make({
          id: decodeWorkTaskId("wt-run"),
          projectId: mainProject.id,
          title: "Busy work",
          description: "",
          status: "in_progress",
          source: LocalTaskSource.make({}),
          assignedBotId: claudeBot.id,
          details: "",
          activity: [
            WorkTaskDispatchedActivity.make({
              at: 2,
              actor: UserActor.make({}),
              botId: claudeBot.id,
              runId: activeRunId,
            }),
          ],
          updatedAt: 2,
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [claudeBot],
            chatSessions: [],
            workTasks: [reviewTask, runningTask],
            tasks: [
              TaskRecord.make({
                id: doneRunId,
                owner: { _tag: "Bot", botId: claudeBot.id },
                state: {
                  _tag: "Done",
                  prompt: "Do it",
                  output: "Implemented",
                  answerStart: 0,
                  sessionId: decodeSessionId("s-1"),
                },
                toolCount: 0,
              }),
              TaskRecord.make({
                id: activeRunId,
                owner: { _tag: "Bot", botId: claudeBot.id },
                state: { _tag: "Running", prompt: "Busy" },
              }),
            ],
          }),
        );

        // Open the in_review task
        s.click(HtmlLocator.role("button", { name: "Tasks (2)" })).click(
          HtmlLocator.role("button", { name: /Add trace drawer/ }),
        );

        // Send back button is disabled while comment is empty
        expect(
          s.get(HtmlLocator.role("button", { name: "Send back" })).attrs?.["disabled"],
        ).toBeDefined();

        // Type comment and send back -> dispatches resume + note; on BotBusy failure keeps text
        s.type(HtmlLocator.role("textbox", { name: "Send back comment" }), "Handle empty case")
          .click(HtmlLocator.role("button", { name: "Send back" }))
          .expectExact(DispatchWorkTask);
        expect(s.pending[0]?.command.args).toEqual({
          input: {
            workTaskId: reviewTask.id,
            botId: claudeBot.id,
            session: "resume",
            note: "Handle empty case",
          },
        });
        s.resolve(DispatchWorkTask, ControlPlaneMessage.CommandFailed({ message: "BotBusy" }));
        s.expect(HtmlLocator.role("alert")).toHaveText("BotBusy");
        expect(
          HtmlLocator.value(s.get(HtmlLocator.role("textbox", { name: "Send back comment" }))),
        ).toBe("Handle empty case");

        // Accept moves in_review -> done via UpdateWorkTask
        s.click(HtmlLocator.role("button", { name: "Accept" })).expectExact(UpdateWorkTask);
        expect(s.pending[0]?.command.args).toEqual({
          input: { id: reviewTask.id, status: "done" },
        });
        const doneWorkTask = WorkTask.make({ ...reviewTask, status: "done", updatedAt: 10 });
        s.resolve(UpdateWorkTask, ControlPlaneMessage.WorkTaskSaved({ workTask: doneWorkTask }));

        // Done task shows Reopen button -> moves back to todo
        s.click(HtmlLocator.role("button", { name: "Reopen" })).expectExact(UpdateWorkTask);
        expect(s.pending[0]?.command.args).toEqual({
          input: { id: reviewTask.id, status: "todo" },
        });
        const reopenedWorkTask = WorkTask.make({ ...reviewTask, status: "todo", updatedAt: 20 });
        s.resolve(
          UpdateWorkTask,
          ControlPlaneMessage.WorkTaskSaved({ workTask: reopenedWorkTask }),
        );

        // Status dropdown allows marking blocked by hand
        s.change(HtmlLocator.role("combobox", { name: "Status" }), "blocked").expectExact(
          UpdateWorkTask,
        );
        expect(s.pending[0]?.command.args).toEqual({
          input: { id: reviewTask.id, status: "blocked" },
        });
        s.resolve(
          UpdateWorkTask,
          ControlPlaneMessage.WorkTaskSaved({
            workTask: WorkTask.make({ ...reviewTask, status: "blocked", updatedAt: 30 }),
          }),
        );

        // On the task with an active run, status controls are disabled
        s.click(HtmlLocator.role("button", { name: /Busy work/ }));
        expect(
          s.get(HtmlLocator.role("combobox", { name: "Status" })).attrs?.["disabled"],
        ).toBeDefined();
      }).pipe(Effect.scoped),
    );
  });

  it("loads finished run tool traces lazily, expands tool chips to show input/result/error/clipped, and shows partial output on failed and cancelled turns", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        const doneId = decodeTaskId("task-done");
        const failedId = decodeTaskId("task-failed");
        const cancelledId = decodeTaskId("task-cancelled");

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [claudeBot],
            chatSessions: [],
            workTasks: [],
            tasks: [
              TaskRecord.make({
                id: doneId,
                owner: { _tag: "Bot", botId: claudeBot.id },
                state: {
                  _tag: "Done",
                  prompt: "Inspect files",
                  output: "All checked.",
                  answerStart: 0,
                  sessionId: decodeSessionId("s-1"),
                },
                toolCount: 2,
              }),
              TaskRecord.make({
                id: failedId,
                owner: { _tag: "Bot", botId: claudeBot.id },
                state: {
                  _tag: "Failed",
                  prompt: "Run tests",
                  output: "Partial output before crash",
                  error: "Process exited 1",
                },
                toolCount: 0,
              }),
              TaskRecord.make({
                id: cancelledId,
                owner: { _tag: "Bot", botId: claudeBot.id },
                state: {
                  _tag: "Cancelled",
                  prompt: "Long job",
                  output: "Partial output before cancel",
                },
                toolCount: 0,
              }),
            ],
          }),
        );

        // No trace RPCs fired at startup
        expect(s.pending).toHaveLength(0);

        // Failed and cancelled turns show their partial output alongside error / Cancelled
        const chatRegion = HtmlLocator.role("region", { name: "Tasks" });
        const chatText = textWithin(s.get(chatRegion));
        expect(chatText).toContain("Partial output before crash");
        expect(chatText).toContain("Process exited 1");
        expect(chatText).toContain("Partial output before cancel");
        expect(chatText).toContain("Cancelled");

        // Finished run shows its tool call count toggle; clicking loads its trace on demand
        s.click(HtmlLocator.role("button", { name: /2 tool calls/ })).expectExact(LoadTaskTrace);
        expect(s.pending[0]?.command.args).toEqual({ taskId: doneId });
        s.resolve(
          LoadTaskTrace,
          ControlPlaneMessage.LoadedTaskTrace({
            taskId: doneId,
            traces: [
              ToolCallTrace.make({
                toolCallId: decodeToolCallId("tc-1"),
                name: "Read",
                input: { text: '{"file":"src/main.ts"}', clipped: false },
                outcome: ToolCallSucceeded.make({
                  detail: { text: "const x = 1;", clipped: true },
                }),
              }),
              ToolCallTrace.make({
                toolCallId: decodeToolCallId("tc-2"),
                name: "Bash",
                input: { text: '{"cmd":"false"}', clipped: false },
                outcome: ToolCallFailed.make({
                  error: { text: "command failed", clipped: false },
                }),
              }),
            ],
          }),
        );

        // Tool chips are keyboard-focusable buttons with aria-expanded
        const readChip = HtmlLocator.role("button", { name: "✓ Read" });
        const bashChip = HtmlLocator.role("button", { name: "✕ Bash" });
        expect(s.get(readChip).attrs?.["aria-expanded"]).toBe("false");
        s.expect(HtmlLocator.role("region", { name: "Read details" })).toBeAbsent();

        // Expanding shows input, result, and clipped indicator
        s.click(readChip);
        expect(s.get(readChip).attrs?.["aria-expanded"]).toBe("true");
        const readDetails = textWithin(s.get(HtmlLocator.role("region", { name: "Read details" })));
        expect(readDetails).toContain('{"file":"src/main.ts"}');
        expect(readDetails).toContain("const x = 1;");
        expect(readDetails).toContain("clipped");

        // Expanding failed chip shows error
        s.click(bashChip);
        const bashDetails = textWithin(s.get(HtmlLocator.role("region", { name: "Bash details" })));
        expect(bashDetails).toContain('{"cmd":"false"}');
        expect(bashDetails).toContain("command failed");

        // Clicking again collapses it
        s.click(readChip);
        expect(s.get(readChip).attrs?.["aria-expanded"]).toBe("false");
        s.expect(HtmlLocator.role("region", { name: "Read details" })).toBeAbsent();
      }).pipe(Effect.scoped),
    );
  });

  it("groups models by subscription, shows missing-model and clamped-thinking states, and refreshes models", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        const retiredBot = decodeBot({
          id: "bot-retired",
          projectId: mainProject.id,
          name: "@old",
          target: { _tag: "Claude", model: "claude-retired-3", thinkingLevel: "max" },
          role: { _tag: "Own", mode: "default", workerSetup: "slim" },
        });
        const clampedBot = decodeBot({
          id: "bot-clamped",
          projectId: mainProject.id,
          name: "@clamped",
          target: { _tag: "Claude", model: "claude-opus-4-6", thinkingLevel: "xhigh" },
          role: { _tag: "Own", mode: "default", workerSetup: "slim" },
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [retiredBot, clampedBot],
            chatSessions: [],
            workTasks: [],
            tasks: [],
          }),
        );

        const catalog = HarnessCatalog.make({
          claude: HarnessModelsReady.make({
            models: [
              ModelOption.make({
                id: NonBlankString.make("claude-opus-4-6"),
                displayName: NonBlankString.make("Opus 4.6"),
                supportedThinkingLevels: ["low", "medium", "high", "max"],
              }),
            ],
            fetchedAt: 1000,
          }),
          gemini: HarnessModelsFallback.make({
            models: [
              ModelOption.make({
                id: NonBlankString.make("gemini-4-neon"),
                displayName: NonBlankString.make("Gemini 4 Neon"),
                supportedThinkingLevels: ["low", "medium", "high", "xhigh"],
              }),
              ModelOption.make({
                id: NonBlankString.make("claude-opus-5-5"),
                displayName: NonBlankString.make("Claude Opus 5.5"),
                supportedThinkingLevels: ["low", "medium", "high"],
              }),
            ],
            reason: NonBlankString.make("Sign in with Google in agy to load this data."),
            fetchedAt: 1000,
          }),
          opencode: HarnessModelsReady.make({ models: [], fetchedAt: 1000 }),
        });
        // Open Edit and click Refresh models to load the live/fallback catalog.
        s.click(HtmlLocator.role("button", { name: "Edit @old" }))
          .click(HtmlLocator.role("button", { name: "Refresh models" }))
          .expectExact(LoadHarnessModels)
          .resolve(LoadHarnessModels, ControlPlaneMessage.LoadedHarnessModels({ catalog }));

        // Retired model is flagged on the bot header and never silently switched.
        expect(textWithin(s.get(HtmlLocator.role("region", { name: "Tasks" })))).toContain(
          "Model no longer offered",
        );

        // Clamped bot shows effective thinking level ("high (from xhigh)").
        s.click(HtmlLocator.role("button", { name: "@clamped (Claude)" }));
        expect(textWithin(s.get(HtmlLocator.role("region", { name: "Tasks" })))).toContain(
          "high (from xhigh)",
        );

        // Opening Edit renders subscription-grouped <optgroup>s, thinking select, and fallback reason.
        s.click(HtmlLocator.role("button", { name: "Edit @clamped" }));
        const modelSelect = s.get(HtmlLocator.role("combobox", { name: "Model" }));
        const groupLabels = (modelSelect.children ?? [])
          .filter((child) => child.tag === "optgroup")
          .map((group) => group.attrs?.["label"]);
        expect(groupLabels).toEqual([
          "Claude subscription",
          "Google subscription (Antigravity)",
          "OpenCode",
        ]);
        const googleGroup = (modelSelect.children ?? []).find(
          (child) => child.attrs?.["label"] === "Google subscription (Antigravity)",
        );
        expect(textWithin(googleGroup!)).toContain("Claude Opus 5.5");

        const thinkingSelect = s.get(HtmlLocator.role("combobox", { name: "Thinking" }));
        const thinkingValues = (thinkingSelect.children ?? []).map((opt) => opt.attrs?.["value"]);
        expect(thinkingValues).toEqual(["low", "medium", "high", "max"]);
      }).pipe(Effect.scoped),
    );
  });

  it("opens filterable slash command menu with ARIA + keyboard/mouse and never steals Enter once complete", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [claudeBot],
            chatSessions: [],
            workTasks: [],
            tasks: [],
          }),
        );

        // Ordinary text keeps native textbox role and Enter is ignored by the slash handler (submits normally).
        const textbox = HtmlLocator.role("textbox", { name: "Prompt" });
        s.type(textbox, "hello world").keydown(textbox, "Enter").expectIgnored();
        expect(HtmlLocator.value(s.get(textbox))).toBe("hello world");

        // Typing '/' opens combobox + listbox and triggers LoadSlashCommands.
        s.type(textbox, "/").expectExact(LoadSlashCommands);
        s.resolve(
          LoadSlashCommands,
          ControlPlaneMessage.LoadedSlashCommands({
            harness: "claude",
            cwd: mainProject.cwd,
            list: HarnessCommandsReady.make({
              commands: [
                SlashCommandOption.make({
                  name: NonBlankString.make("compact"),
                  description: "Summarize context",
                }),
                SlashCommandOption.make({
                  name: NonBlankString.make("code-review"),
                  description: "Review current diff",
                  argumentHint: "[target]",
                }),
              ],
              fetchedAt: 100,
            }),
          }),
        );

        const combo = HtmlLocator.role("combobox", { name: "Prompt" });
        s.expect(combo).toHaveAttribute("aria-expanded", "true");
        s.expect(combo).toHaveAttribute("aria-activedescendant", "slash-command-opt-compact");
        s.expect(HtmlLocator.role("listbox", { name: "Slash commands" })).toExist();
        s.expect(HtmlLocator.role("option", { name: /\/compact/ })).toHaveAttribute(
          "aria-selected",
          "true",
        );

        // ArrowDown moves highlight; Enter inserts '/code-review ' without submitting.
        s.keydown(combo, "ArrowDown").expectDefaultPrevented();
        s.expect(combo).toHaveAttribute("aria-activedescendant", "slash-command-opt-code-review");
        s.keydown(combo, "Enter").expectDefaultPrevented();
        expect(s.pending).toHaveLength(0);
        expect(HtmlLocator.value(s.get(textbox))).toBe("/code-review ");
        s.expect(HtmlLocator.role("listbox", { name: "Slash commands" })).toBeAbsent();
        // Once the command is complete ('/code-review '), Enter is NOT stolen.
        s.keydown(textbox, "Enter").expectIgnored();

        // Shift+Tab is not stolen (allows reverse focus navigation).
        s.type(textbox, "/com").keydown(combo, "Tab", { shift: true }).expectIgnored();
        // Tab inserts too; Escape closes the menu; clicking an option inserts it.
        s.keydown(combo, "Tab").expectDefaultPrevented();
        expect(HtmlLocator.value(s.get(textbox))).toBe("/compact ");
        s.type(textbox, "/c").keydown(combo, "Escape").expectDefaultPrevented();
        s.expect(HtmlLocator.role("listbox", { name: "Slash commands" })).toBeAbsent();
        s.type(textbox, "/co").click(HtmlLocator.role("option", { name: /\/code-review/ }));
        expect(HtmlLocator.value(s.get(textbox))).toBe("/code-review ");

        // Submitting completed slash command dispatches DelegateTask cleanly.
        s.click(HtmlLocator.role("button", { name: "Send" })).expectExact(DelegateTask);
        expect(s.pending[0]?.command.args).toEqual({
          botId: claudeBot.id,
          prompt: "/code-review",
        });
        s.resolve(DelegateTask, ControlPlaneMessage.CommandSucceeded());
      }).pipe(Effect.scoped),
    );
  });

  it("shows Usage & limits view from the sidebar and warns in the main UI at >= 80% or limit hit", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [claudeBot],
            chatSessions: [],
            workTasks: [],
            tasks: [],
          }),
        );

        s.click(HtmlLocator.role("button", { name: "Usage & limits" })).expectExact(
          LoadHarnessUsage,
        );
        s.resolve(
          LoadHarnessUsage,
          ControlPlaneMessage.LoadedHarnessUsage({
            usage: HarnessUsageSnapshot.make({
              claude: HarnessUsageAvailable.make({
                windows: [
                  UsageWindow.make({
                    id: NonBlankString.make("five_hour"),
                    label: NonBlankString.make("5-hour session"),
                    usedPercent: 86,
                    resetsAt: Date.parse("2026-12-29T18:00:00Z"),
                    limitHit: false,
                  }),
                ],
                plan: NonBlankString.make("Team"),
                checkedAt: Date.parse("2026-12-29T13:00:00Z"),
              }),
              gemini: HarnessUsageUnavailable.make({
                reason: NonBlankString.make("Sign in with Google in agy to load this data."),
                checkedAt: Date.parse("2026-12-29T13:00:00Z"),
              }),
            }),
          }),
        );

        const usageSection = s.get(HtmlLocator.role("region", { name: "Usage & limits" }));
        const usageText = textWithin(usageSection);
        expect(usageText).toContain("Claude subscription");
        expect(usageText).toContain("Team");
        expect(usageText).toContain("86% used");
        expect(usageText).toContain("Google subscription (Antigravity)");
        expect(usageText).toContain("Unavailable");
        expect(usageText).toContain("Sign in with Google");

        // Returning to project view shows the compact main-UI warning strip with reset time.
        s.click(HtmlLocator.role("button", { name: "clankerscode" }));
        const warning = s.get(HtmlLocator.role("status", { name: "Usage limit warning" }));
        expect(textWithin(warning)).toContain("Claude 5-hour session at 86%");
        expect(textWithin(warning)).toContain("resets");
      }).pipe(Effect.scoped),
    );
  });

  it("renders approval Always allow and deny reason, question card submit/dismiss, and plan card writable vs read-only", async () => {
    const taskId = decodeTaskId("task-req");
    const withTask = (
      approvals: [
        PendingApprovalRequest | PendingQuestionRequest | PendingPlanRequest,
        ...Array<PendingApprovalRequest | PendingQuestionRequest | PendingPlanRequest>,
      ],
    ) =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [claudeBot],
            chatSessions: [],
            workTasks: [],
            tasks: [
              TaskRecord.make({
                id: taskId,
                owner: { _tag: "Bot", botId: claudeBot.id },
                state: {
                  _tag: "WaitingApproval",
                  prompt: "Work",
                  approvals,
                },
              }),
            ],
          }),
        );
        return s;
      });

    // 1a. Approval with Always allow + Deny reason
    await Effect.runPromise(
      Effect.gen(function* () {
        const apprWithAlways = decodeApprovalId("approval-always");
        const s = yield* withTask([
          PendingApprovalRequest.make({
            id: apprWithAlways,
            taskId,
            owner: { _tag: "Bot", botId: claudeBot.id },
            toolName: NonBlankString.make("Edit"),
            input: { file_path: "a.ts" },
            alwaysAllow: AlwaysAllowOffer.make({
              label: NonBlankString.make("Allow auto-accept file edits for this conversation"),
              grants: [ClaudeAcceptEditsGrant.make({})],
            }),
            takesDenyReason: true,
          }),
        ]);

        expect(textWithin(s.get(HtmlLocator.role("main")))).toContain(
          "Always allow will grant: Allow auto-accept file edits for this conversation",
        );
        s.click(HtmlLocator.role("button", { name: "Always allow" })).expectExact(ResolveApproval);
        expect(s.pending[0]?.command.args).toEqual({
          approvalId: apprWithAlways,
          response: ApprovalAllowAlways.make({}),
        });
        s.resolve(ResolveApproval, ControlPlaneMessage.CommandSucceeded());

        s.type(HtmlLocator.role("textbox", { name: "Deny reason" }), "Not that file ")
          .click(HtmlLocator.role("button", { name: "Deny" }))
          .expectExact(ResolveApproval);
        expect(s.pending[0]?.command.args).toEqual({
          approvalId: apprWithAlways,
          response: ApprovalDeny.make({ reason: NonBlankString.make("Not that file") }),
        });
        s.resolve(ResolveApproval, ControlPlaneMessage.CommandSucceeded());
      }).pipe(Effect.scoped),
    );

    // 1b. Plain approval without alwaysAllow omits the Always allow button
    await Effect.runPromise(
      Effect.gen(function* () {
        const apprPlain = decodeApprovalId("approval-plain");
        const s = yield* withTask([
          PendingApprovalRequest.make({
            id: apprPlain,
            taskId,
            owner: { _tag: "Bot", botId: claudeBot.id },
            toolName: NonBlankString.make("Bash"),
            input: { command: "ls" },
          }),
        ]);
        s.expect(HtmlLocator.role("button", { name: "Always allow" })).toBeAbsent();
        s.expect(HtmlLocator.role("textbox", { name: "Deny reason" })).toBeAbsent();
        s.click(HtmlLocator.role("button", { name: "Allow" })).expectExact(ResolveApproval);
        expect(s.pending[0]?.command.args).toEqual({
          approvalId: apprPlain,
          response: ApprovalAllow.make({}),
        });
        s.resolve(ResolveApproval, ControlPlaneMessage.CommandSucceeded());
      }).pipe(Effect.scoped),
    );

    // 2. Question card: single + multi-select + free-text, Needs-you banner & sidebar badge, Submit & Dismiss
    await Effect.runPromise(
      Effect.gen(function* () {
        const qId = decodeApprovalId("approval-q");
        const s = yield* withTask([
          PendingQuestionRequest.make({
            id: qId,
            taskId,
            owner: { _tag: "Bot", botId: claudeBot.id },
            questions: [
              QuestionItem.make({
                id: NonBlankString.make("q1"),
                header: NonBlankString.make("Pet"),
                question: NonBlankString.make("Which pet?"),
                options: [
                  QuestionOption.make({
                    label: NonBlankString.make("Cat"),
                    description: "Feline",
                  }),
                  QuestionOption.make({ label: NonBlankString.make("Dog") }),
                ],
                multiSelect: false,
                allowFreeText: true,
              }),
              QuestionItem.make({
                id: NonBlankString.make("q2"),
                question: NonBlankString.make("Which traits?"),
                options: [
                  QuestionOption.make({ label: NonBlankString.make("Fast") }),
                  QuestionOption.make({ label: NonBlankString.make("Quiet") }),
                ],
                multiSelect: true,
                allowFreeText: true,
              }),
            ],
          }),
        ]);

        const needsBarLocator = HtmlLocator.role("region", { name: "Needs you" });
        expect(textWithin(s.get(needsBarLocator))).toContain("has a question: Which pet?");
        expect(textWithin(s.get(HtmlLocator.role("complementary", { name: "Project" })))).toContain(
          "1 question",
        );

        const submitBtn = HtmlLocator.role("button", { name: "Submit answers" });
        expect(s.get(submitBtn).attrs?.["disabled"]).toBe("");

        s.click(HtmlLocator.role("button", { name: "Dog" }))
          .click(HtmlLocator.role("button", { name: "Fast" }))
          .type(HtmlLocator.role("textbox", { name: "Other answer for Which traits?" }), "Calm")
          .click(submitBtn)
          .expectExact(ResolveApproval);
        expect(s.pending[0]?.command.args).toEqual({
          approvalId: qId,
          response: QuestionAnswered.make({
            answers: [
              QuestionAnswer.make({
                questionId: NonBlankString.make("q1"),
                selectedLabels: [NonBlankString.make("Dog")],
              }),
              QuestionAnswer.make({
                questionId: NonBlankString.make("q2"),
                selectedLabels: [NonBlankString.make("Fast")],
                freeText: "Calm",
              }),
            ],
          }),
        });
        s.resolve(ResolveApproval, ControlPlaneMessage.CommandSucceeded());

        // Dismissing from the Needs-you banner sends QuestionDismissed
        s.click(
          HtmlLocator.role("button", { name: "Dismiss" }).pipe(Locator.inside(needsBarLocator)),
        ).expectExact(ResolveApproval);
        expect(s.pending[0]?.command.args).toEqual({
          approvalId: qId,
          response: QuestionDismissed.make({}),
        });
        s.resolve(ResolveApproval, ControlPlaneMessage.CommandSucceeded());
      }).pipe(Effect.scoped),
    );

    // 3a. Plan card: writable (canApprove: true)
    await Effect.runPromise(
      Effect.gen(function* () {
        const planWritableId = decodeApprovalId("approval-plan-w");
        const s = yield* withTask([
          PendingPlanRequest.make({
            id: planWritableId,
            taskId,
            owner: { _tag: "Bot", botId: claudeBot.id },
            plan: NonBlankString.make("1. Add tests"),
            canApprove: true,
          }),
        ]);

        expect(textWithin(s.get(HtmlLocator.role("region", { name: "Needs you" })))).toContain(
          "proposed a plan",
        );
        s.click(HtmlLocator.role("button", { name: "Approve" })).expectExact(ResolveApproval);
        expect(s.pending[0]?.command.args).toEqual({
          approvalId: planWritableId,
          response: PlanApprove.make({}),
        });
        s.resolve(ResolveApproval, ControlPlaneMessage.CommandSucceeded());

        s.type(HtmlLocator.role("textbox", { name: "Planning feedback" }), "Also add docs")
          .click(HtmlLocator.role("button", { name: "Keep planning" }))
          .expectExact(ResolveApproval);
        expect(s.pending[0]?.command.args).toEqual({
          approvalId: planWritableId,
          response: PlanKeepPlanning.make({ feedback: NonBlankString.make("Also add docs") }),
        });
        s.resolve(ResolveApproval, ControlPlaneMessage.CommandSucceeded());
      }).pipe(Effect.scoped),
    );

    // 3b. Plan card: shared read-only role (canApprove: false)
    await Effect.runPromise(
      Effect.gen(function* () {
        const planReadOnlyId = decodeApprovalId("approval-plan-ro");
        const s = yield* withTask([
          PendingPlanRequest.make({
            id: planReadOnlyId,
            taskId,
            owner: { _tag: "Bot", botId: claudeBot.id },
            plan: NonBlankString.make("1. Review only"),
            canApprove: false,
          }),
        ]);

        s.expect(HtmlLocator.role("button", { name: "Approve" })).toBeAbsent();
        s.click(HtmlLocator.role("button", { name: "Finish with plan" })).expectExact(
          ResolveApproval,
        );
        expect(s.pending[0]?.command.args).toEqual({
          approvalId: planReadOnlyId,
          response: PlanFinishReadOnly.make({}),
        });
        s.resolve(ResolveApproval, ControlPlaneMessage.CommandSucceeded());
      }).pipe(Effect.scoped),
    );
  });
});
