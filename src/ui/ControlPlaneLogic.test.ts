import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "vitest";
import { Effect, Layer, Record, Schema, Stream } from "effect";
import { Story } from "effect/ui/testing";
import {
  HarnessCommandsReady,
  HarnessUsageAvailable,
  HarnessUsageSnapshot,
  HarnessUsageUnavailable,
  SlashCommandOption,
  usageWarningsOf,
} from "../harness/controlsSchema.ts";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import { HarnessInfo } from "../harness/HarnessInfo.ts";
import { STARTER_ROLES } from "../orchestrator/roles.ts";
import {
  NonBlankString,
  SessionId,
  SessionReady,
  TextDelta,
  ToolCallId,
  TurnCompleted,
  UsageWindow,
} from "../harness/schema.ts";
import { ApprovalAllow, QuestionItem } from "../harness/userRequests.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { OrchestratorStore } from "../orchestrator/Store.ts";
import { JiraKey, type JiraLinkOverview, JiraProjectKey } from "../rpc/jira.ts";
import { defaultJiraFilter, type JiraFilter } from "../rpc/jiraFilter.ts";
import { fakeJiraMirror, makeFakeJiraState } from "../testing/fakeJira.ts";
import { fakeRoutines } from "../testing/fakeRoutines.ts";
import { OrchestratorRpcHandlersLayer } from "../rpc/OrchestratorRpcHandlers.ts";
import {
  ApprovalId,
  BotConfig,
  ChatSession,
  ProjectConfig,
  RateLimitObserved,
  RoleId,
  TaskId,
  TaskRecord,
  TaskTextDelta,
  TaskSubagentUpdated,
  TaskToolFinished,
  TaskToolStarted,
  TaskUpdated,
  ToolCallFailed,
  ToolCallInterrupted,
  ToolCallSucceeded,
  ToolCallTrace,
  ExternalTaskSource,
  LocalTaskSource,
  UserActor,
  WorkTask,
  WorkTaskCreatedActivity,
  WorkTaskDispatchedActivity,
  WorkTaskId,
  WorkTaskUpdated,
  RoleRemoved,
} from "../orchestrator/schema.ts";
import {
  BrowseDirectory,
  CancelTask,
  ControlPlaneLogic,
  ControlPlaneMessage,
  CreateRole,
  CreateWorkTask,
  RemoveRole,
  UpdateRole,
  DelegateTask,
  DeleteChatSession,
  RemoveBot,
  UpdateBot,
  UpdateChatSession,
  ImportJiraIssues,
  LinkJiraProject,
  LoadHarnessModels,
  LoadHarnessUsage,
  LoadJiraLinks,
  LoadJiraProjects,
  LoadJiraStatuses,
  LoadRoutines,
  LoadSlashCommands,
  SyncJiraCopies,
  UnlinkJiraProject,
  LoadSnapshot,
  LoadTaskTrace,
  PreviewJiraIssue,
  QuestionRequestDraft,
  SearchJira,
  RegisterBot,
  RegisterProject,
  DispatchWorkTask,
  ResolveApproval,
  UpdateWorkTask,
  activeSlashMenu,
  isQuestionDraftReady,
} from "./ControlPlaneLogic.ts";
import { OrchestratorClient } from "./OrchestratorClient.ts";

const decodeProject = Schema.decodeUnknownSync(ProjectConfig);
const decodeKey = Schema.decodeUnknownSync(JiraKey);
const decodeBot = Schema.decodeUnknownSync(BotConfig);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeWorkTaskId = Schema.decodeUnknownSync(WorkTaskId);
const decodeApprovalId = Schema.decodeUnknownSync(ApprovalId);
const decodeSessionId = Schema.decodeUnknownSync(SessionId);
const decodeToolCallId = Schema.decodeUnknownSync(ToolCallId);
const decodeRegisterProjectArgs = Schema.decodeUnknownEffect(
  Schema.Struct({ project: ProjectConfig }),
);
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

describe("ControlPlaneLogic", () => {
  it("lets optional questions be skipped but needs the required ones and at least one answer", () => {
    const question = (id: string, required: boolean) =>
      QuestionItem.make({
        id: NonBlankString.make(id),
        question: NonBlankString.make(`${id}?`),
        options: [],
        multiSelect: false,
        allowFreeText: true,
        required,
      });
    const draft = (answers: Record.ReadonlyRecord<string, string>) =>
      QuestionRequestDraft.make({
        answers: Record.map(answers, (freeText) => ({ selectedLabels: [], freeText })),
      });
    const [must, may] = [question("must", true), question("may", false)];
    expect(isQuestionDraftReady([must, may], draft({ must: "yes" }))).toBe(true);
    expect(isQuestionDraftReady([must, may], draft({ may: "yes" }))).toBe(false);
    expect(isQuestionDraftReady([may], draft({ may: "  " }))).toBe(false);
    expect(isQuestionDraftReady([may], draft({ may: "yes" }))).toBe(true);
  });

  it("loads snapshot, delegates trimmed prompt, and applies streaming events", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});

        s.expectExact(LoadSnapshot).resolve(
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
        expect(s.model.selection).toEqual({ _tag: "Bot", botId: claudeBot.id });
        expect(s.subscriptions).toEqual([
          "orchestrator-events",
          "jira-copies",
          "routines-changed",
          "harness-models-init",
        ]);

        // Blank prompt is ignored
        s.send(ControlPlaneMessage.ChangedPrompt({ prompt: "   " })).send(
          ControlPlaneMessage.SubmittedPrompt(),
        );
        expect(s.pending).toHaveLength(0);

        // Non-blank prompt delegates trimmed text
        s.send(ControlPlaneMessage.ChangedPrompt({ prompt: "  Review PR  " }))
          .send(ControlPlaneMessage.SubmittedPrompt())
          .expectExact(DelegateTask);
        expect(s.pending[0]?.command.args).toEqual({
          botId: claudeBot.id,
          prompt: "Review PR",
        });
        expect(s.model.prompt).toBe("");
        s.resolve(DelegateTask, ControlPlaneMessage.CommandSucceeded());

        const taskId = decodeTaskId("task-1");
        const runningTask = TaskRecord.make({
          id: taskId,
          owner: { _tag: "Bot", botId: claudeBot.id },
          state: { _tag: "Running", prompt: "Review PR" },
        });
        s.send(
          ControlPlaneMessage.ReceivedEvent({ event: TaskUpdated.make({ task: runningTask }) }),
        ).send(
          ControlPlaneMessage.ReceivedEvent({
            event: TaskTextDelta.make({ taskId, text: "Looks good" }),
          }),
        );
        expect(s.model.tasks).toHaveLength(1);
        expect(s.model.deltas[taskId]).toBe("Looks good");
      }).pipe(Effect.scoped),
    );
  });

  it("renames, re-models and deletes the bot or chat on screen", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
        const chat = Schema.decodeUnknownSync(ChatSession)({
          id: "sess-1",
          projectId: mainProject.id,
          owner: { _tag: "OneOff", title: "Scratch" },
          target: { _tag: "Claude", model: "claude-sonnet-5-6", sessionId: "harness-1" },
          cwd: "/tmp/project",
          mode: "default",
          createdAt: 1,
          updatedAt: 1,
        });
        const botRun = TaskRecord.make({
          id: decodeTaskId("task-1"),
          owner: { _tag: "Bot", botId: claudeBot.id },
          state: {
            _tag: "Done",
            prompt: "Go",
            output: "ok",
            answerStart: 0,
            sessionId: decodeSessionId("h-1"),
          },
        });
        const chatRun = TaskRecord.make({
          id: decodeTaskId("task-2"),
          owner: { _tag: "OneOff", chatSessionId: chat.id },
          state: {
            _tag: "Done",
            prompt: "Hi",
            output: "hello",
            answerStart: 0,
            sessionId: decodeSessionId("harness-1"),
          },
        });
        // Done long ago by a bot since deleted
        const oldWork = WorkTask.make({
          id: decodeWorkTaskId("wt-1"),
          projectId: mainProject.id,
          title: "Old work",
          description: "",
          status: "done",
          source: LocalTaskSource.make({}),
          details: "",
          activity: [
            WorkTaskDispatchedActivity.make({
              at: 1,
              actor: UserActor.make({}),
              botId: decodeBot({ ...claudeBot, id: "proj-main-old" }).id,
              runId: decodeTaskId("task-0"),
            }),
          ],
          updatedAt: 1,
        });
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [claudeBot],
            chatSessions: [chat],
            workTasks: [oldWork],
            tasks: [botRun, chatRun],
          }),
        );
        const botItem = { _tag: "Bot", botId: claudeBot.id } as const;
        const chatItem = { _tag: "ChatSession", chatSessionId: chat.id } as const;

        // Starts from the bot as it is; a blank name or an unknown model changes nothing
        s.send(ControlPlaneMessage.SelectedBot({ botId: claudeBot.id })).send(
          ControlPlaneMessage.StartedEditing({ item: botItem }),
        );
        expect(s.model.itemEdit).toEqual({
          _tag: "Editing",
          item: botItem,
          name: "Claude Bot",
          target: claudeBot.target,
          notes: { before: "", after: "" },
        });
        s.send(ControlPlaneMessage.ChangedEditName({ value: "  " })).send(
          ControlPlaneMessage.SubmittedEdit(),
        );
        expect(s.model.error).toBe("Give it a name.");
        expect(s.pending).toHaveLength(0);
        s.send(ControlPlaneMessage.ChangedEditName({ value: " @renamed " }))
          .send(ControlPlaneMessage.PickedEditModel({ value: "Gemini/gemini-helium" }))
          .send(ControlPlaneMessage.PickedEditModel({ value: "Bogus/gemini-9" }))
          .send(ControlPlaneMessage.PickedEditModel({ value: "Gemini/   " }))
          .send(ControlPlaneMessage.SubmittedEdit())
          .expectExact(UpdateBot);
        expect(s.pending[0]?.command.args).toEqual({
          input: {
            botId: claudeBot.id,
            name: "@renamed",
            target: { _tag: "Gemini", model: "gemini-helium" },
          },
        });
        const renamed = decodeBot({
          ...claudeBot,
          name: "@renamed",
          target: { _tag: "Gemini", model: "gemini-helium" },
        });
        s.resolve(UpdateBot, ControlPlaneMessage.BotUpdated({ bot: renamed }));
        expect(s.model.bots).toEqual([renamed]);
        expect(s.model.itemEdit._tag).toBe("Closed");

        // Moving to another bot or chat drops an edit of the last one
        s.send(ControlPlaneMessage.StartedEditing({ item: botItem })).send(
          ControlPlaneMessage.SelectedChatSession({ chatSessionId: chat.id }),
        );
        expect(s.model.itemEdit._tag).toBe("Closed");

        s.send(ControlPlaneMessage.StartedEditing({ item: chatItem }))
          .send(ControlPlaneMessage.ChangedEditName({ value: "Renamed" }))
          .send(ControlPlaneMessage.SubmittedEdit())
          .expectExact(UpdateChatSession);
        expect(s.pending[0]?.command.args).toEqual({
          input: { chatSessionId: chat.id, title: "Renamed", target: chat.target },
        });
        s.resolve(
          UpdateChatSession,
          ControlPlaneMessage.ChatSessionEdited({
            session: ChatSession.make({ ...chat, owner: { _tag: "OneOff", title: "Renamed" } }),
          }),
        );
        expect(s.model.chatSessions[0]?.owner).toEqual({ _tag: "OneOff", title: "Renamed" });

        // Deleting asks first, then takes the chat and its runs away
        s.send(ControlPlaneMessage.RequestedDelete({ item: chatItem }));
        expect(s.pending).toHaveLength(0);
        s.send(ControlPlaneMessage.ConfirmedDelete()).expectExact(DeleteChatSession);
        s.resolve(
          DeleteChatSession,
          ControlPlaneMessage.ChatSessionDeleted({ chatSessionId: chat.id }),
        );
        expect(s.model.chatSessions).toEqual([]);
        expect(s.model.tasks).toEqual([botRun]);
        expect(s.model.selection._tag).toBe("None");

        s.send(ControlPlaneMessage.SelectedBot({ botId: claudeBot.id }))
          .send(ControlPlaneMessage.RequestedDelete({ item: botItem }))
          .send(ControlPlaneMessage.ConfirmedDelete())
          .expectExact(RemoveBot);
        s.resolve(RemoveBot, ControlPlaneMessage.BotRemoved({ botId: claudeBot.id }));
        expect(s.model.bots).toEqual([]);
        expect(s.model.tasks).toEqual([]);
        expect(s.model.selection._tag).toBe("None");

        // A new bot doesn't take an id the old work still names
        s.send(ControlPlaneMessage.OpenedCreateDialog({ projectId: mainProject.id }))
          .send(ControlPlaneMessage.PickedCreateKind({ kind: "bot" }))
          .send(ControlPlaneMessage.ChangedNewBotField({ field: "name", value: "old" }))
          .send(ControlPlaneMessage.SubmittedNewBot())
          .expectExact(RegisterBot);
        expect(s.pending[0]?.command.args).toMatchObject({ bot: { id: "proj-main-old-2" } });
        s.resolve(RegisterBot, ControlPlaneMessage.CommandSucceeded());
      }).pipe(Effect.scoped),
    );
  });

  it("edits, makes and removes shared roles, and keeps forms on roles that exist", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
        const [lead, builder] = STARTER_ROLES;
        if (lead === undefined || builder === undefined) return yield* Effect.die("roles");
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

        // Opens on the first role; edits change only the draft until saved
        s.send(ControlPlaneMessage.OpenedRoles());
        expect(s.model.rolesDialog).toMatchObject({
          editing: { _tag: "Existing", roleId: "lead" },
          draft: { name: "Lead / Coordinator" },
        });
        s.send(ControlPlaneMessage.ChangedRoleField({ field: "name", value: " Boss " }))
          .send(ControlPlaneMessage.ChangedRoleField({ field: "hat", value: "hardhat" }))
          .send(ControlPlaneMessage.ChangedRoleField({ field: "hat", value: "sombrero" }))
          .send(ControlPlaneMessage.ChangedRoleField({ field: "mode", value: "plan" }))
          .send(ControlPlaneMessage.SubmittedRole())
          .expectExact(UpdateRole);
        expect(s.pending[0]?.command.args).toEqual({
          role: { ...lead, name: "Boss", mode: "plan", gear: { ...lead.gear, hat: "hardhat" } },
        });
        expect(s.model.roles[0]?.name).toBe("Lead / Coordinator");
        s.resolve(UpdateRole, ControlPlaneMessage.RoleUpdated({ role: { ...lead, name: "Boss" } }));
        expect(s.model.roles[0]?.name).toBe("Boss");

        // A new role needs its text filled in before it's made
        s.send(ControlPlaneMessage.StartedNewRole()).send(ControlPlaneMessage.SubmittedRole());
        expect(s.model.error).toContain("A role needs");
        expect(s.pending).toHaveLength(0);
        for (const [field, value] of [
          ["name", "Docs writer"],
          ["shortName", "Docs"],
          ["botName", "@docs"],
          ["systemPrompt", "Write the docs."],
        ] as const) {
          s.send(ControlPlaneMessage.ChangedRoleField({ field, value }));
        }
        s.send(ControlPlaneMessage.SubmittedRole()).expectExact(CreateRole);
        const docs = { ...lead, ...builder, id: RoleId.make("role-1"), name: "Docs writer" };
        s.resolve(CreateRole, ControlPlaneMessage.RoleCreated({ role: docs }));
        expect(s.model.rolesDialog).toMatchObject({
          editing: { _tag: "Existing", roleId: "role-1" },
        });

        // A new bot in a role that then goes away keeps what the role said, as its own
        s.send(ControlPlaneMessage.OpenedCreateDialog({ projectId: mainProject.id }))
          .send(ControlPlaneMessage.PickedCreateKind({ kind: "bot" }))
          .send(ControlPlaneMessage.PickedBotRole({ roleId: docs.id }));
        expect(s.model.createDialog).toMatchObject({
          _tag: "Bot",
          form: { role: { roleId: "role-1" } },
        });
        s.send(ControlPlaneMessage.RequestedRoleRemoval({ roleId: docs.id })).expectExact(
          RemoveRole,
        );
        s.resolve(RemoveRole, ControlPlaneMessage.RoleDeleted({ roleId: docs.id }));
        expect(s.model.rolesDialog).toMatchObject({ editing: { roleId: "lead" } });
        expect(s.model.createDialog).toMatchObject({
          _tag: "Bot",
          form: {
            name: docs.botName,
            role: { _tag: "Own", mode: docs.mode, systemPrompt: docs.systemPrompt },
          },
        });

        // Removed elsewhere: the event does the same
        s.send(ControlPlaneMessage.PickedRoleToEdit({ roleId: builder.id })).send(
          ControlPlaneMessage.ReceivedEvent({ event: RoleRemoved.make({ roleId: builder.id }) }),
        );
        expect(s.model.roles.map((r) => r.id)).not.toContain("builder");
        expect(s.model.rolesDialog).toMatchObject({ editing: { roleId: "lead" } });
        s.send(ControlPlaneMessage.ClosedRoles());
        expect(s.model.rolesDialog._tag).toBe("Closed");
      }).pipe(Effect.scoped),
    );
  });

  it("dispatches approvals, cancellations, and clears errors on bot switch", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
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

        const approvalId = decodeApprovalId("approval-1");
        const taskId = decodeTaskId("task-1");

        s.send(
          ControlPlaneMessage.RequestedApproval({
            approvalId,
            response: ApprovalAllow.make({}),
          }),
        )
          .expectExact(ResolveApproval)
          .resolve(
            ResolveApproval,
            ControlPlaneMessage.CommandFailed({ message: "Approval expired" }),
          );
        expect(s.model.error).toBe("Approval expired");

        s.send(ControlPlaneMessage.SelectedBot({ botId: geminiBot.id }));
        expect(s.model.selection).toEqual({ _tag: "Bot", botId: geminiBot.id });
        expect(s.model.error).toBeNull();

        s.send(ControlPlaneMessage.RequestedCancel({ taskId }))
          .expectExact(CancelTask)
          .resolve(CancelTask, ControlPlaneMessage.CommandFailed({ message: "Task not found" }));
        expect(s.model.error).toBe("Task not found");
      }).pipe(Effect.scoped),
    );
  });

  it("tracks tool traces, jumps to a run's bot, and registers new bots", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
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

        const taskId = decodeTaskId("task-42");
        const toolCallId = decodeToolCallId("tc-1");
        const failedToolCallId = decodeToolCallId("tc-2");
        const runningTask = TaskRecord.make({
          id: taskId,
          owner: { _tag: "Bot", botId: claudeBot.id },
          state: { _tag: "Running", prompt: "Inspect repo" },
        });

        s.send(
          ControlPlaneMessage.ReceivedEvent({ event: TaskUpdated.make({ task: runningTask }) }),
        )
          .send(
            ControlPlaneMessage.ReceivedEvent({
              event: TaskToolStarted.make({
                taskId,
                toolCallId,
                name: "Bash",
                input: { text: '{"cmd":"ls"}', clipped: false },
              }),
            }),
          )
          .send(
            ControlPlaneMessage.ReceivedEvent({
              event: TaskToolStarted.make({
                taskId,
                toolCallId,
                name: "Bash",
                input: { text: '{"cmd":"ls"}', clipped: false },
              }),
            }),
          )
          .send(
            ControlPlaneMessage.ReceivedEvent({
              event: TaskToolFinished.make({
                taskId,
                toolCallId,
                outcome: ToolCallSucceeded.make({ detail: { text: "ok", clipped: false } }),
              }),
            }),
          )
          .send(
            ControlPlaneMessage.ReceivedEvent({
              event: TaskToolStarted.make({
                taskId,
                toolCallId: failedToolCallId,
                name: "Edit",
                input: { text: '{"file":"a.ts"}', clipped: false },
              }),
            }),
          )
          .send(
            ControlPlaneMessage.ReceivedEvent({
              event: TaskToolFinished.make({
                taskId,
                toolCallId: failedToolCallId,
                outcome: ToolCallFailed.make({ error: { text: "denied", clipped: false } }),
              }),
            }),
          );

        expect(s.model.toolTraces[taskId]?.entries).toEqual([
          {
            toolCallId,
            name: "Bash",
            input: { text: '{"cmd":"ls"}', clipped: false },
            outcome: { _tag: "Succeeded", detail: { text: "ok", clipped: false } },
          },
          {
            toolCallId: failedToolCallId,
            name: "Edit",
            input: { text: '{"file":"a.ts"}', clipped: false },
            outcome: { _tag: "Failed", error: { text: "denied", clipped: false } },
          },
        ]);

        const subagentUpdate = (status: string, totalTokens: number) =>
          ControlPlaneMessage.ReceivedEvent({
            event: Schema.decodeUnknownSync(TaskSubagentUpdated)({
              _tag: "TaskSubagentUpdated",
              taskId,
              subagent: { id: "sub-1", description: "Find callers", status, totalTokens },
            }),
          });
        s.send(subagentUpdate("running", 0)).send(subagentUpdate("completed", 1200));
        expect(s.model.subagents[taskId]).toEqual([
          { id: "sub-1", description: "Find callers", status: "completed", totalTokens: 1200 },
        ]);

        s.send(ControlPlaneMessage.SelectedTab({ tab: "tasks" }))
          .send(ControlPlaneMessage.SelectedRoutinesView())
          .resolve(
            LoadRoutines,
            ControlPlaneMessage.LoadedRoutines({
              result: { routinesDir: "/tmp/routines", routines: [], loadErrors: [] },
            }),
          )
          .send(ControlPlaneMessage.OpenedTask({ taskId }));
        // The "Needs you" banner shows on every page, so opening a run also leaves Routines or Usage.
        expect(s.model.workspaceArea).toBe("projects");
        // Runs belong to a bot's session, so opening one jumps to that bot on the Sessions tab
        expect(s.model.sidebarTab).toBe("sessions");
        expect(s.model.selection).toEqual({ _tag: "Bot", botId: claudeBot.id });
        expect(s.model.drawer._tag).toBe("Closed");

        // Invalid project form shows validation error
        s.send(ControlPlaneMessage.ToggledNewProjectForm()).send(
          ControlPlaneMessage.SubmittedNewProject(),
        );
        expect(s.model.error).toContain("Invalid project configuration");
        expect(s.pending).toHaveLength(0);

        // Registering a project adds it and opens step 1 of the create dialog for that project
        s.send(ControlPlaneMessage.ChangedNewProjectField({ field: "name", value: "api-repo" }))
          .send(ControlPlaneMessage.ChangedNewProjectField({ field: "cwd", value: "/tmp/api" }))
          .send(ControlPlaneMessage.SubmittedNewProject())
          .expectExact(RegisterProject);

        const newProj = (yield* decodeRegisterProjectArgs(s.pending[0]?.command.args)).project;
        s.resolve(RegisterProject, ControlPlaneMessage.ProjectRegistered({ project: newProj }));
        expect(s.model.projects).toHaveLength(2);
        expect(s.model.createDialog).toEqual({ _tag: "ChooseType", projectId: newProj.id });

        // A new bot starts in the first role, named as that role suggests
        s.send(ControlPlaneMessage.PickedCreateKind({ kind: "bot" }));
        expect(s.model.createDialog).toMatchObject({
          _tag: "Bot",
          form: {
            projectId: newProj.id,
            name: "@lead",
            role: { _tag: "Shared", roleId: "lead" },
          },
        });
        s.send(ControlPlaneMessage.ReturnedToCreateType());
        expect(s.model.createDialog).toEqual({ _tag: "ChooseType", projectId: newProj.id });
        s.send(ControlPlaneMessage.PickedCreateKind({ kind: "bot" }));

        // Invalid bot form shows validation error without issuing command
        s.send(ControlPlaneMessage.ChangedNewBotField({ field: "name", value: " " })).send(
          ControlPlaneMessage.SubmittedNewBot(),
        );
        expect(s.model.error).toContain("Invalid bot configuration");
        expect(s.pending).toHaveLength(0);

        // Picking a role names the bot after it; the role's settings aren't edited here
        s.send(ControlPlaneMessage.PickedBotRole({ roleId: STARTER_ROLES[2]!.id })).send(
          ControlPlaneMessage.ChangedNewBotField({ field: "mode", value: "default" }),
        );
        expect(s.model.createDialog).toMatchObject({
          _tag: "Bot",
          form: {
            name: "@reviewer",
            role: { _tag: "Shared", roleId: "reviewer" },
          },
        });

        // Its own settings start from that role, to change from there
        s.send(ControlPlaneMessage.PickedBotRole({ roleId: null }));
        expect(s.model.createDialog).toMatchObject({
          _tag: "Bot",
          form: {
            name: "@reviewer",
            role: { _tag: "Own", mode: "plan", workerSetup: "slim" },
          },
        });

        s.send(
          ControlPlaneMessage.ChangedNewBotField({ field: "model", value: "Gemini/gemini-4-neon" }),
        )
          .send(
            ControlPlaneMessage.ChangedNewBotField({
              field: "systemPrompt",
              value: "Review Effect v4 code strictly.",
            }),
          )
          .send(ControlPlaneMessage.SubmittedNewBot())
          .expectExact(RegisterBot);

        const registered = (yield* decodeRegisterBotArgs(s.pending[0]?.command.args)).bot;
        expect(registered.name).toBe("@reviewer");
        expect(registered.projectId).toBe(newProj.id);
        expect(String(registered.id)).toBe(`${newProj.id}-reviewer`);
        expect(registered.role).toEqual({
          _tag: "Own",
          mode: "plan",
          workerSetup: "slim",
          systemPrompt: "Review Effect v4 code strictly.",
        });
        expect(registered.target._tag).toBe("Gemini");
        // No face picked: the automatic face is the one seeded by the bot id
        expect(registered.avatarSeed).toBe(registered.id);
        s.resolve(RegisterBot, ControlPlaneMessage.BotRegistered({ bot: registered }));
        expect(s.model.bots).toHaveLength(2);
        expect(s.model.createDialog._tag).toBe("Closed");
        expect(s.model.selection).toEqual({ _tag: "Bot", botId: registered.id });

        // Create independent WorkTask under newProj
        s.send(ControlPlaneMessage.OpenedNewWorkTaskForm({ projectId: newProj.id }))
          .send(ControlPlaneMessage.ChangedNewWorkTaskField({ field: "title", value: "Jira sync" }))
          .send(
            ControlPlaneMessage.ChangedNewWorkTaskField({
              field: "description",
              value: "Import issues from Jira",
            }),
          )
          .send(ControlPlaneMessage.SubmittedNewWorkTask())
          .expectExact(CreateWorkTask);

        const createdWorkTask = WorkTask.make({
          id: decodeWorkTaskId("wt-1"),
          projectId: newProj.id,
          title: "Jira sync",
          description: "Import issues from Jira",
          status: "todo",
          source: LocalTaskSource.make({}),
          details: "",
          activity: [WorkTaskCreatedActivity.make({ at: 1000, actor: UserActor.make({}) })],
          updatedAt: 1000,
        });
        expect(s.pending[0]?.command.args).toMatchObject({ delegateTo: null });
        s.resolve(
          CreateWorkTask,
          ControlPlaneMessage.WorkTaskCreated({ workTask: createdWorkTask, delegateTo: null }),
        );
        expect(s.model.workTasks).toHaveLength(1);
        expect(s.model.drawer._tag).toBe("WorkTaskDetail");

        // Delegating without picking a bot is rejected locally
        s.send(ControlPlaneMessage.SubmittedDelegate({ workTaskId: createdWorkTask.id }));
        expect(s.model.error).toBe("Pick a bot to delegate this task to.");

        s.send(ControlPlaneMessage.ChangedDelegateDraft({ field: "botId", value: registered.id }))
          .send(ControlPlaneMessage.ChangedDelegateDraft({ field: "note", value: "  be brief " }))
          .send(ControlPlaneMessage.ChangedDelegateDraft({ field: "session", value: "new" }))
          .send(ControlPlaneMessage.SubmittedDelegate({ workTaskId: createdWorkTask.id }))
          .expectExact(DispatchWorkTask);
        expect(s.pending[0]?.command.args).toEqual({
          input: {
            workTaskId: createdWorkTask.id,
            botId: registered.id,
            session: "new",
            note: "be brief",
          },
        });

        const runId = decodeTaskId("task-7");
        s.resolve(
          DispatchWorkTask,
          ControlPlaneMessage.WorkTaskDispatched({
            workTask: WorkTask.make({
              ...createdWorkTask,
              status: "in_progress",
              assignedBotId: registered.id,
              activity: [
                ...createdWorkTask.activity,
                WorkTaskDispatchedActivity.make({
                  at: 2000,
                  actor: UserActor.make({}),
                  botId: registered.id,
                  runId,
                }),
              ],
              updatedAt: 2000,
            }),
            taskId: runId,
          }),
        );
        expect(s.model.workTasks[0]?.status).toBe("in_progress");
        expect(s.model.workTasks[0]?.assignedBotId).toBe(registered.id);
        expect(s.model.delegateDraft).toEqual({ botId: "", note: "", session: "resume" });

        // Opening the run from the task's activity jumps to the Sessions tab
        s.send(ControlPlaneMessage.OpenedTask({ taskId: runId }));
        expect(s.model.sidebarTab).toBe("sessions");
        expect(s.model.drawer._tag).toBe("Closed");

        // A late, older copy of the task (e.g. an RPC reply after newer SSE) never wins
        s.send(
          ControlPlaneMessage.ReceivedEvent({
            event: WorkTaskUpdated.make({ workTask: createdWorkTask }),
          }),
        );
        expect(s.model.workTasks[0]?.status).toBe("in_progress");

        // "+ Task" with a bot creates first, then dispatches as its own step
        s.send(ControlPlaneMessage.OpenedNewWorkTaskForm({ projectId: newProj.id }))
          .send(ControlPlaneMessage.ChangedNewWorkTaskField({ field: "title", value: "Review" }))
          .send(
            ControlPlaneMessage.ChangedNewWorkTaskField({
              field: "delegateToBotId",
              value: registered.id,
            }),
          )
          .send(ControlPlaneMessage.SubmittedNewWorkTask())
          .expectExact(CreateWorkTask);
        expect(s.pending[0]?.command.args).toMatchObject({ delegateTo: registered.id });
        const second = WorkTask.make({
          ...createdWorkTask,
          id: decodeWorkTaskId("wt-2"),
          title: "Review",
          status: "todo",
          activity: [WorkTaskCreatedActivity.make({ at: 3000, actor: UserActor.make({}) })],
          updatedAt: 3000,
        });
        s.resolve(
          CreateWorkTask,
          ControlPlaneMessage.WorkTaskCreated({ workTask: second, delegateTo: registered.id }),
        ).expectExact(DispatchWorkTask);
        expect(s.pending[0]?.command.args).toEqual({
          input: { workTaskId: second.id, botId: registered.id },
        });
        // A failed dispatch keeps the created task and the closed form: no duplicate on retry
        s.resolve(DispatchWorkTask, ControlPlaneMessage.CommandFailed({ message: "Bot is busy" }));
        expect(s.model.workTasks).toHaveLength(2);
        expect(s.model.newWorkTaskForm._tag).toBe("Closed");
        expect(s.model.error).toBe("Bot is busy");
      }).pipe(Effect.scoped),
    );
  });
});

describe("OrchestratorClient.layerRpc (in-process EffectRPC)", () => {
  it("delegates and lists projects/bots/tasks over EffectRPC without HTTP", async () => {
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (request) => {
        const sessionId = decodeSessionId("direct-sess");
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          TextDelta.make({ text: `ok:${request.prompt}` }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
    });

    const rpcServerLayer = OrchestratorRpcHandlersLayer.pipe(
      Layer.provide(fakeRoutines()),
      Layer.provide(fakeJiraMirror(makeFakeJiraState())),
      Layer.provide(HarnessInfo.layerTest()),
      Layer.provideMerge(Orchestrator.layer),
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
      Layer.provide(NodeServices.layer),
    );

    const appLayer = OrchestratorClient.layerTest.pipe(Layer.provideMerge(rpcServerLayer));

    const { projects, bots, tasks } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        const client = yield* OrchestratorClient;
        yield* client.registerProject(mainProject);
        yield* client.registerBot(claudeBot);
        const taskId = yield* client.delegateTask({ botId: claudeBot.id, prompt: "Ping" });
        yield* orch.waitTask(taskId);
        const projects = yield* client.listProjects();
        const bots = yield* client.listBots();
        const tasks = yield* client.listTasks();
        return { projects, bots, tasks };
      }).pipe(Effect.provide(appLayer)),
    );

    expect(projects.map((p) => p.id)).toEqual([mainProject.id]);
    expect(bots.map((b) => b.id)).toEqual([claudeBot.id]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.state._tag).toBe("Done");
  });

  it("scopes the selection to one project and follows bots across projects", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
        const sideProject = decodeProject({ id: "proj-side", name: "side", cwd: "/tmp/side" });
        const sideBot = decodeBot({
          id: "bot-side",
          projectId: sideProject.id,
          name: "Side Bot",
          target: { _tag: "Claude", model: "claude-sonnet-5-6" },
          role: { _tag: "Own", mode: "default", workerSetup: "slim" },
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject, sideProject],
            bots: [claudeBot, geminiBot, sideBot],
            chatSessions: [],
            workTasks: [],
            tasks: [],
          }),
        );
        expect(s.model.selectedProjectId).toBe(mainProject.id);
        expect(s.model.selection).toEqual({ _tag: "Bot", botId: claudeBot.id });

        // Switching project picks that project's first bot and drops the old drawer
        s.send(ControlPlaneMessage.SelectedBot({ botId: geminiBot.id }))
          .send(ControlPlaneMessage.OpenedCreateDialog({ projectId: mainProject.id }))
          .send(ControlPlaneMessage.SelectedProject({ projectId: sideProject.id }));
        expect(s.model.selectedProjectId).toBe(sideProject.id);
        expect(s.model.selection).toEqual({ _tag: "Bot", botId: sideBot.id });
        expect(s.model.createDialog._tag).toBe("Closed");

        // Selecting a bot from another project brings its project along
        s.send(ControlPlaneMessage.SelectedBot({ botId: geminiBot.id }));
        expect(s.model.selectedProjectId).toBe(mainProject.id);

        // Opening a task from another project switches to it, along with its bots
        const sideTask = WorkTask.make({
          id: decodeWorkTaskId("wt-side"),
          projectId: sideProject.id,
          title: "Side quest",
          description: "",
          status: "todo",
          source: LocalTaskSource.make({}),
          details: "",
          activity: [],
          updatedAt: 1,
        });
        s.send(
          ControlPlaneMessage.ReceivedEvent({
            event: WorkTaskUpdated.make({ workTask: sideTask }),
          }),
        ).send(ControlPlaneMessage.OpenedWorkTask({ workTaskId: sideTask.id }));
        expect(s.model.selectedProjectId).toBe(sideProject.id);
        expect(s.model.selection).toEqual({ _tag: "Bot", botId: sideBot.id });
        s.send(ControlPlaneMessage.SelectedBot({ botId: geminiBot.id }));

        // A reload keeps the project the user is looking at
        s.send(
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject, sideProject],
            bots: [claudeBot, geminiBot, sideBot],
            chatSessions: [],
            workTasks: [],
            tasks: [],
          }),
        );
        expect(s.model.selectedProjectId).toBe(mainProject.id);
        expect(s.model.selection).toEqual({ _tag: "Bot", botId: geminiBot.id });
      }).pipe(Effect.scoped),
    );
  });

  it("picks a project folder by browsing and names the project after it", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [],
            bots: [],
            chatSessions: [],
            workTasks: [],
            tasks: [],
          }),
        );
        const listing = (path: string, entries: ReadonlyArray<string>) => ({
          path,
          parent: "/home",
          home: "/home/me",
          isGitRepo: false,
          truncated: false,
          entries: entries.map((name) => ({ name, path: `${path}/${name}`, isGitRepo: true })),
        });

        // Browsing starts at home when no folder is typed yet
        s.send(ControlPlaneMessage.ToggledNewProjectForm())
          .send(ControlPlaneMessage.OpenedFolderBrowser())
          .expectExact(BrowseDirectory);
        expect(s.pending[0]?.command.args).toEqual({ path: null });
        s.resolve(
          BrowseDirectory,
          ControlPlaneMessage.LoadedFolder({ listing: listing("/home/me", ["code"]) }),
        );
        const browserTag = () =>
          s.model.newProjectForm._tag === "Open" ? s.model.newProjectForm.browser._tag : "Closed";
        expect(browserTag()).toBe("Showing");

        // A stray reply for a folder nobody is waiting on doesn't replace the listing
        s.send(ControlPlaneMessage.LoadedFolder({ listing: listing("/stale", []) }));
        expect(s.model.newProjectForm).toMatchObject({
          browser: { _tag: "Showing", listing: { path: "/home/me" } },
        });

        // A folder that can't be read shows inside the browser, not as a global error
        s.send(ControlPlaneMessage.BrowsedFolder({ path: "/root" })).expectExact(BrowseDirectory);
        s.resolve(
          BrowseDirectory,
          ControlPlaneMessage.FolderBrowseFailed({ path: "/root", message: "EACCES" }),
        );
        expect(browserTag()).toBe("Failed");
        expect(s.model.error).toBeNull();

        // Choosing a folder fills the path, names the project after it, and closes the browser
        s.send(ControlPlaneMessage.ChoseFolder({ path: "/home/me/code/rocket-shop" }));
        expect(s.model.newProjectForm).toMatchObject({
          _tag: "Open",
          name: "rocket-shop",
          cwd: "/home/me/code/rocket-shop",
          browser: { _tag: "Hidden" },
        });

        // A listing that arrives after the browser closed is ignored
        s.send(ControlPlaneMessage.LoadedFolder({ listing: listing("/late", []) }));
        expect(browserTag()).toBe("Hidden");

        s.send(ControlPlaneMessage.SubmittedNewProject()).expectExact(RegisterProject);
        const project = decodeProject({
          id: "rocket-shop",
          name: "rocket-shop",
          cwd: "/home/me/code/rocket-shop",
        });
        expect(s.pending[0]?.command.args).toEqual({ project });
        s.resolve(RegisterProject, ControlPlaneMessage.ProjectRegistered({ project }));
        expect(s.model.selectedProjectId).toBe(project.id);
        expect(s.model.newProjectForm._tag).toBe("Closed");
      }).pipe(Effect.scoped),
    );
  });

  it("searches synced Jira projects only, starting with the one you just linked", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [],
            chatSessions: [],
            workTasks: [],
            tasks: [],
          }),
        );
        const xyz = Schema.decodeUnknownSync(JiraProjectKey)("XYZ");
        const overview = (links: JiraLinkOverview["links"]): JiraLinkOverview => ({
          projectId: mainProject.id,
          links,
          suggestions: [],
        });
        s.send(ControlPlaneMessage.OpenedJiraImport({ projectId: mainProject.id }))
          .expectExact(LoadJiraLinks, LoadJiraProjects)
          .keepPending(LoadJiraProjects)
          .resolve(
            LoadJiraLinks,
            ControlPlaneMessage.JiraLinksLoadFailed({ projectId: mainProject.id, message: "db" }),
          )
          // Not knowing what's synced, there's nothing to search
          .expectExact(LoadJiraProjects);
        expect(s.model.jiraImport).toMatchObject({
          links: { _tag: "Failed", message: "db" },
          results: { _tag: "Idle" },
        });
        s.send(ControlPlaneMessage.SearchedJira()).expectExact(LoadJiraProjects);
        s.send(ControlPlaneMessage.RetriedJiraLinks())
          .expectExact(LoadJiraProjects, LoadJiraLinks)
          .resolve(LoadJiraLinks, ControlPlaneMessage.LoadedJiraLinks({ overview: overview([]) }))
          // Nothing synced: nothing to search, whatever the project list says
          .expectExact(LoadJiraProjects);
        s.send(ControlPlaneMessage.SearchedJira()).expectExact(LoadJiraProjects);
        s.send(ControlPlaneMessage.PickedJiraStatus({ status: { _tag: "Any" } }));
        expect(s.pending).toHaveLength(1);
        expect(s.model.jiraFilter).toBeNull();
        s.resolve(
          LoadJiraProjects,
          ControlPlaneMessage.JiraProjectsLoadFailed({ message: "old acli" }),
        ).expectNone();
        expect(s.model.jiraImport).toMatchObject({ results: { _tag: "Idle" } });

        // Syncing a project shows it straight away (live until the first copy lands)
        s.send(ControlPlaneMessage.LinkedJiraProject({ jiraProject: xyz })).expectExact(
          LinkJiraProject,
        );
        s.resolve(
          LinkJiraProject,
          ControlPlaneMessage.JiraProjectLinked({
            overview: overview([{ jiraProject: xyz, copy: { _tag: "Copying" } }]),
            jiraProject: xyz,
          }),
        ).expectExact(SearchJira, LoadJiraStatuses, LoadJiraLinks);
        expect(s.pending[0]?.command.args).toEqual({
          filter: {
            project: "XYZ",
            assignee: "unassigned",
            status: { _tag: "NotDone" },
            text: "",
          },
        });
        s.resolve(SearchJira, ControlPlaneMessage.JiraSearchFailed({ message: "x" })).resolve(
          LoadJiraStatuses,
          ControlPlaneMessage.JiraStatusesLoadFailed({ jiraProject: xyz, message: "x" }),
        );
        s.resolve(
          LoadJiraLinks,
          ControlPlaneMessage.LoadedJiraLinks({
            overview: overview([{ jiraProject: xyz, copy: { _tag: "Copying" } }]),
          }),
        ).expectNone();
        expect(s.model.jiraImport).toMatchObject({ filter: { project: "XYZ" } });

        // A link that fails says so, and stays where it was
        const abc = Schema.decodeUnknownSync(JiraProjectKey)("ABC");
        s.send(ControlPlaneMessage.LinkedJiraProject({ jiraProject: abc }))
          .expectExact(LinkJiraProject)
          .resolve(LinkJiraProject, ControlPlaneMessage.JiraLinkChangeFailed({ message: "nope" }))
          .expectNone();
        expect(s.model.error).toContain("nope");
        expect(s.model.jiraImport).toMatchObject({ filter: { project: "XYZ" } });

        // Unlinking the shown project moves on to another synced one
        const both = overview([
          { jiraProject: xyz, copy: { _tag: "Copying" } },
          { jiraProject: abc, copy: { _tag: "Copying" } },
        ]);
        s.send(ControlPlaneMessage.LinkedJiraProject({ jiraProject: abc }))
          .resolve(
            LinkJiraProject,
            ControlPlaneMessage.JiraProjectLinked({ overview: both, jiraProject: abc }),
          )
          .expectExact(SearchJira, LoadJiraStatuses, LoadJiraLinks)
          .resolve(SearchJira, ControlPlaneMessage.JiraSearchFailed({ message: "x" }))
          .resolve(
            LoadJiraStatuses,
            ControlPlaneMessage.JiraStatusesLoadFailed({ jiraProject: abc, message: "x" }),
          )
          .resolve(LoadJiraLinks, ControlPlaneMessage.LoadedJiraLinks({ overview: both }));
        expect(s.model.jiraImport).toMatchObject({ filter: { project: "ABC" } });
        s.send(ControlPlaneMessage.UnlinkedJiraProject({ jiraProject: abc }))
          .resolve(
            UnlinkJiraProject,
            ControlPlaneMessage.JiraProjectUnlinked({
              overview: overview([{ jiraProject: xyz, copy: { _tag: "Copying" } }]),
            }),
          )
          .expectExact(SearchJira, LoadJiraStatuses, LoadJiraLinks);
        expect(s.model.jiraImport).toMatchObject({
          filter: { project: "XYZ", status: { _tag: "NotDone" } },
          statuses: { _tag: "Loading", jiraProject: "XYZ" },
        });
        s.resolve(SearchJira, ControlPlaneMessage.JiraSearchFailed({ message: "x" }))
          .resolve(
            LoadJiraStatuses,
            ControlPlaneMessage.JiraStatusesLoadFailed({ jiraProject: xyz, message: "x" }),
          )
          .resolve(
            LoadJiraLinks,
            ControlPlaneMessage.LoadedJiraLinks({
              overview: overview([{ jiraProject: xyz, copy: { _tag: "Copying" } }]),
            }),
          )
          .expectNone();

        // Unlinking the last synced project leaves nothing to search
        s.send(ControlPlaneMessage.UnlinkedJiraProject({ jiraProject: xyz })).expectExact(
          UnlinkJiraProject,
        );
        s.resolve(
          UnlinkJiraProject,
          ControlPlaneMessage.JiraProjectUnlinked({ overview: overview([]) }),
        )
          .expectExact(LoadJiraLinks)
          .resolve(LoadJiraLinks, ControlPlaneMessage.LoadedJiraLinks({ overview: overview([]) }))
          .expectNone();
        expect(s.model.jiraImport).toMatchObject({
          filter: { project: null },
          results: { _tag: "Idle" },
        });
      }).pipe(Effect.scoped),
    );
  });

  it("finds Jira work with filters, previews it, and imports picks as tasks", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
        const alreadyHere = WorkTask.make({
          id: decodeWorkTaskId("wt-1"),
          projectId: mainProject.id,
          title: "Imported before",
          description: "",
          status: "todo",
          source: ExternalTaskSource.make({ provider: "jira", externalKey: decodeKey("ABC-1") }),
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
            workTasks: [alreadyHere],
            tasks: [],
          }),
        );
        const issue = (key: string) => ({
          key: decodeKey(key),
          summary: `Work ${key}`,
          status: "To Do",
          statusCategory: "new" as const,
          issueType: "Bug",
          assignee: null,
          url: null,
        });
        const abcFilter = defaultJiraFilter(Schema.decodeUnknownSync(JiraProjectKey)("ABC"));
        const listed = (jql: string, keys: ReadonlyArray<string>, filter: JiraFilter = abcFilter) =>
          ControlPlaneMessage.LoadedJiraIssues({
            result: { jql, issues: keys.map(issue), truncated: false, source: { _tag: "Live" } },
            filter,
          });
        const panel = () => s.model.jiraImport;
        const projectKey = Schema.decodeUnknownSync(JiraProjectKey);
        const abc = { key: projectKey("ABC"), name: "Alphabet" };
        const xyz = { key: projectKey("XYZ"), name: "Last letters" };

        const byFilter = (filter: Partial<JiraFilter>) => ({
          filter: { ...defaultJiraFilter(abc.key), ...filter },
        });
        const statuses = [
          { name: "To Do", category: "new" as const },
          { name: "In Progress", category: "indeterminate" as const },
          { name: "Done", category: "done" as const },
        ];

        const qqq = projectKey("QQQ");
        const abcOverview: JiraLinkOverview = {
          projectId: mainProject.id,
          links: [abc.key, xyz.key].map((jiraProject) => ({
            jiraProject,
            copy: {
              _tag: "Ready" as const,
              syncedAt: 1,
              issueCount: 3,
              refreshing: false,
              lastError: null,
            },
          })),
          suggestions: [{ jiraProject: qqq, mentions: 4 }],
        };
        const xyzStatuses = ControlPlaneMessage.LoadedJiraStatuses({
          jiraProject: xyz.key,
          statuses: [{ name: "Open", category: "new" }],
        });

        // First open: the links and the project list load; the search starts in the
        // Jira project this project keeps synced, over the one you looked at last
        s.send(ControlPlaneMessage.OpenedJiraImport({ projectId: mainProject.id })).expectExact(
          LoadJiraLinks,
          LoadJiraProjects,
        );
        expect(panel()).toMatchObject({ _tag: "Open", results: { _tag: "Idle" } });
        s.resolve(
          LoadJiraProjects,
          ControlPlaneMessage.LoadedJiraProjects({ list: { recent: [xyz], all: [abc, xyz] } }),
        ).expectExact(LoadJiraLinks);
        s.resolve(
          LoadJiraLinks,
          ControlPlaneMessage.LoadedJiraLinks({
            overview: abcOverview,
          }),
        ).expectExact(SearchJira, LoadJiraStatuses);
        // open work nobody has taken yet
        expect(s.pending.map((p) => p.command.args)).toEqual([
          byFilter({}),
          { jiraProject: "ABC" },
        ]);
        s.resolve(SearchJira, listed("first", ["ABC-1", "ABC-2", "ABC-3"])).resolve(
          LoadJiraStatuses,
          ControlPlaneMessage.LoadedJiraStatuses({ jiraProject: abc.key, statuses }),
        );
        expect(panel()).toMatchObject({
          results: { _tag: "Listed" },
          statuses: { _tag: "Loaded", jiraProject: "ABC" },
        });

        // A finished sync of that project repeats the listed search quietly (not words
        // still being typed) and refreshes the sync line
        s.send(ControlPlaneMessage.ChangedJiraCopy({ jiraProject: qqq })).expectNone();
        s.send(ControlPlaneMessage.ChangedJiraText({ text: "half-ty" }));
        s.send(ControlPlaneMessage.ChangedJiraCopy({ jiraProject: abc.key })).expectExact(
          LoadJiraLinks,
          LoadJiraStatuses,
          SearchJira,
        );
        expect(panel()).toMatchObject({ results: { _tag: "Listed" } });
        expect(s.pending[2]?.command.args).toEqual(byFilter({}));
        s.resolve(SearchJira, listed("again", ["ABC-1", "ABC-2", "ABC-3"]))
          .resolve(
            LoadJiraStatuses,
            ControlPlaneMessage.LoadedJiraStatuses({ jiraProject: abc.key, statuses }),
          )
          .resolve(LoadJiraLinks, ControlPlaneMessage.LoadedJiraLinks({ overview: abcOverview }));
        expect(panel()).toMatchObject({ results: { _tag: "Listed" } });
        s.send(ControlPlaneMessage.ChangedJiraText({ text: "" }));

        // Refresh, keep synced and unlink go to the server
        s.send(ControlPlaneMessage.RefreshedJiraCopies()).expectExact(
          SyncJiraCopies.make({ projectId: mainProject.id }),
        );
        s.resolve(SyncJiraCopies, ControlPlaneMessage.LoadedJiraLinks({ overview: abcOverview }));
        s.send(ControlPlaneMessage.LinkedJiraProject({ jiraProject: qqq })).expectExact(
          LinkJiraProject.make({ input: { projectId: mainProject.id, jiraProject: qqq } }),
        );
        s.resolve(LinkJiraProject, ControlPlaneMessage.LoadedJiraLinks({ overview: abcOverview }));

        // The project's own statuses: unticking one names the rest
        s.send(ControlPlaneMessage.ToggledJiraStatus({ name: "In Progress" })).expectExact(
          SearchJira,
        );
        expect(s.pending[0]?.command.args).toEqual(
          byFilter({ status: { _tag: "Named", names: ["To Do"] } }),
        );
        s.resolve(SearchJira, listed("named", ["ABC-1", "ABC-2", "ABC-3"]));

        // Already-imported items can't be picked; "pick all listed" takes only new ones
        s.send(ControlPlaneMessage.ToggledJiraIssue({ key: decodeKey("ABC-1") }));
        expect(panel()).toMatchObject({ selected: [] });
        s.send(ControlPlaneMessage.ToggledAllJiraIssues());
        expect(panel()).toMatchObject({ selected: ["ABC-2", "ABC-3"] });
        s.send(ControlPlaneMessage.ToggledJiraIssue({ key: decodeKey("ABC-3") }));

        // Reading an item before picking it; only the item asked for last may land
        s.send(ControlPlaneMessage.PreviewedJiraIssue({ key: decodeKey("ABC-2") })).expectExact(
          PreviewJiraIssue,
        );
        s.send(
          ControlPlaneMessage.LoadedJiraPreview({ issue: { ...issue("ABC-9"), description: "" } }),
        );
        expect(panel()).toMatchObject({ preview: { _tag: "Loading", key: "ABC-2" } });
        s.resolve(
          PreviewJiraIssue,
          ControlPlaneMessage.LoadedJiraPreview({
            issue: { ...issue("ABC-2"), description: "It leaks." },
          }),
        );
        expect(panel()).toMatchObject({
          preview: { _tag: "Showing", issue: { key: "ABC-2", description: "It leaks." } },
        });

        // Filters search right away; words wait for Enter; picks survive new searches
        s.send(ControlPlaneMessage.PickedJiraAssignee({ assignee: "mine" })).expectExact(
          SearchJira,
        );
        expect(s.pending[0]?.command.args).toEqual(
          byFilter({ assignee: "mine", status: { _tag: "Named", names: ["To Do"] } }),
        );
        s.resolve(SearchJira, ControlPlaneMessage.JiraSearchFailed({ message: "not logged in" }));
        expect(panel()).toMatchObject({ results: { _tag: "Failed", message: "not logged in" } });
        expect(s.model.error).toBeNull();
        s.send(ControlPlaneMessage.ChangedJiraText({ text: "lock" }));
        expect(s.pending).toHaveLength(0);
        s.send(ControlPlaneMessage.PickedJiraProject({ project: xyz.key }))
          .expectExact(SearchJira, LoadJiraStatuses)
          .resolve(SearchJira, listed("x", ["XYZ-1"]))
          .resolve(LoadJiraStatuses, xyzStatuses)
          .send(ControlPlaneMessage.SearchedJira())
          .expectExact(SearchJira);
        // another project has other statuses: back to "not done"
        expect(s.pending[0]?.command.args).toEqual(
          byFilter({ project: xyz.key, assignee: "mine", text: "lock" }),
        );
        expect(panel()).toMatchObject({ statuses: { _tag: "Loaded", jiraProject: "XYZ" } });
        s.resolve(SearchJira, listed("y", ["XYZ-2"])).send(
          ControlPlaneMessage.ToggledJiraIssue({ key: decodeKey("XYZ-2") }),
        );
        expect(panel()).toMatchObject({ selected: ["ABC-2", "XYZ-2"] });

        // A stray outside click doesn't throw away picks
        s.send(ControlPlaneMessage.ClosedJiraImport({ outsidePress: true }));
        expect(panel()._tag).toBe("Open");

        // An import failure keeps the dialog and the picks
        s.send(ControlPlaneMessage.SubmittedJiraImport()).expectExact(ImportJiraIssues);
        expect(s.pending[0]?.command.args).toEqual({
          input: { projectId: mainProject.id, keys: ["ABC-2", "XYZ-2"] },
        });
        s.resolve(
          ImportJiraIssues,
          ControlPlaneMessage.JiraImportFailed({ projectId: mainProject.id, message: "boom" }),
        );
        expect(panel()).toMatchObject({ note: { _tag: "Failed", message: "boom" } });

        // A reply for another project's dialog never lands in this one
        s.send(
          ControlPlaneMessage.JiraImportFailed({
            projectId: decodeProject({ id: "proj-other", name: "other", cwd: "/tmp/o" }).id,
            message: "elsewhere",
          }),
        );
        expect(panel()).toMatchObject({ note: { _tag: "Failed", message: "boom" } });
        expect(s.model.error).toBe("Jira import failed: elsewhere");

        // Everything picked turned out to be imported already: say so, keep the dialog
        s.send(ControlPlaneMessage.SubmittedJiraImport()).expectExact(ImportJiraIssues);
        s.resolve(
          ImportJiraIssues,
          ControlPlaneMessage.JiraIssuesImported({
            projectId: mainProject.id,
            result: { imported: [], alreadyImported: [decodeKey("ABC-2"), decodeKey("XYZ-2")] },
          }),
        );
        expect(panel()).toMatchObject({
          _tag: "Open",
          selected: [],
          note: { _tag: "Skipped", keys: ["ABC-2", "XYZ-2"] },
        });

        // Success closes the dialog, adds the task, and opens it
        s.send(ControlPlaneMessage.ToggledJiraIssue({ key: decodeKey("XYZ-1") }))
          .send(ControlPlaneMessage.SubmittedJiraImport())
          .expectExact(ImportJiraIssues);
        const created = WorkTask.make({
          ...alreadyHere,
          id: decodeWorkTaskId("wt-2"),
          title: "Work XYZ-1",
          source: ExternalTaskSource.make({ provider: "jira", externalKey: decodeKey("XYZ-1") }),
        });
        s.resolve(
          ImportJiraIssues,
          ControlPlaneMessage.JiraIssuesImported({
            projectId: mainProject.id,
            result: { imported: [created], alreadyImported: [] },
          }),
        );
        expect(panel()._tag).toBe("Closed");
        expect(s.model.workTasks.map((t) => t.id)).toEqual(["wt-1", "wt-2"]);
        expect(s.model.drawer).toEqual({ _tag: "WorkTaskDetail", workTaskId: "wt-2" });

        // Reopening: projects are known and the last filter comes back, in the synced
        // project you used last
        s.send(ControlPlaneMessage.OpenedJiraImport({ projectId: mainProject.id }))
          .expectExact(LoadJiraLinks)
          .resolve(LoadJiraLinks, ControlPlaneMessage.LoadedJiraLinks({ overview: abcOverview }))
          .expectExact(SearchJira, LoadJiraStatuses);
        expect(s.pending[0]?.command.args).toEqual(
          byFilter({ project: xyz.key, assignee: "mine", text: "lock" }),
        );
        s.resolve(LoadJiraStatuses, xyzStatuses);
        s.resolve(SearchJira, listed("z", []));
      }).pipe(Effect.scoped),
    );
  });

  it("handles work task status updates, send-back comments (including BotBusy failure), and active-run guard", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
        const doneRunId = decodeTaskId("task-10");
        const activeRunId = decodeTaskId("task-11");
        const inReviewTask = WorkTask.make({
          id: decodeWorkTaskId("wt-10"),
          projectId: mainProject.id,
          title: "Implement trace view",
          description: "",
          status: "in_review",
          source: LocalTaskSource.make({}),
          assignedBotId: claudeBot.id,
          details: "Done!",
          activity: [
            WorkTaskDispatchedActivity.make({
              at: 10,
              actor: UserActor.make({}),
              botId: claudeBot.id,
              runId: doneRunId,
            }),
          ],
          updatedAt: 10,
        });
        const doneRun = TaskRecord.make({
          id: doneRunId,
          owner: { _tag: "Bot", botId: claudeBot.id },
          state: {
            _tag: "Done",
            prompt: "Do it",
            output: "Done!",
            answerStart: 0,
            sessionId: decodeSessionId("s-10"),
          },
          toolCount: 2,
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [claudeBot],
            chatSessions: [],
            workTasks: [inReviewTask],
            tasks: [doneRun],
          }),
        );
        // Startup never eagerly loads traces
        expect(s.pending).toHaveLength(0);

        s.send(ControlPlaneMessage.OpenedWorkTask({ workTaskId: inReviewTask.id }));

        // Blank send-back comment is rejected locally
        s.send(ControlPlaneMessage.ChangedSendBackComment({ value: "   " })).send(
          ControlPlaneMessage.SubmittedSendBack({ workTaskId: inReviewTask.id }),
        );
        expect(s.pending).toHaveLength(0);
        expect(s.model.error).toContain("comment");

        // Non-blank comment dispatches with session: "resume"; failure keeps the typed comment
        s.send(ControlPlaneMessage.ChangedSendBackComment({ value: "Fix null check" }))
          .send(ControlPlaneMessage.SubmittedSendBack({ workTaskId: inReviewTask.id }))
          .expectExact(DispatchWorkTask);
        expect(s.pending[0]?.command.args).toEqual({
          input: {
            workTaskId: inReviewTask.id,
            botId: claudeBot.id,
            session: "resume",
            note: "Fix null check",
          },
        });
        s.resolve(DispatchWorkTask, ControlPlaneMessage.CommandFailed({ message: "BotBusy" }));
        expect(s.model.error).toBe("BotBusy");
        expect(s.model.sendBackComment).toBe("Fix null check");

        // Retry succeeds and clears the typed comment
        s.send(ControlPlaneMessage.SubmittedSendBack({ workTaskId: inReviewTask.id })).expectExact(
          DispatchWorkTask,
        );
        const dispatchedTask = WorkTask.make({
          ...inReviewTask,
          status: "in_progress",
          activity: [
            ...inReviewTask.activity,
            WorkTaskDispatchedActivity.make({
              at: 20,
              actor: UserActor.make({}),
              botId: claudeBot.id,
              runId: activeRunId,
            }),
          ],
          updatedAt: 20,
        });
        s.resolve(
          DispatchWorkTask,
          ControlPlaneMessage.WorkTaskDispatched({
            workTask: dispatchedTask,
            taskId: activeRunId,
          }),
        );
        expect(s.model.sendBackComment).toBe("");

        // While the active run is Running, status updates are ignored
        s.send(
          ControlPlaneMessage.ReceivedEvent({
            event: TaskUpdated.make({
              task: TaskRecord.make({
                id: activeRunId,
                owner: { _tag: "Bot", botId: claudeBot.id },
                state: { _tag: "Running", prompt: "Fix null check" },
              }),
            }),
          }),
        ).send(
          ControlPlaneMessage.RequestedWorkTaskStatus({
            workTaskId: inReviewTask.id,
            status: "done",
          }),
        );
        expect(s.pending).toHaveLength(0);

        // Once the run finishes, Accept (done) and Reopen (todo) fire UpdateWorkTask
        s.send(
          ControlPlaneMessage.ReceivedEvent({
            event: TaskUpdated.make({
              task: TaskRecord.make({
                id: activeRunId,
                owner: { _tag: "Bot", botId: claudeBot.id },
                state: {
                  _tag: "Done",
                  prompt: "Fix null check",
                  output: "Fixed",
                  answerStart: 0,
                  sessionId: decodeSessionId("s-10"),
                },
              }),
            }),
          }),
        )
          .send(
            ControlPlaneMessage.RequestedWorkTaskStatus({
              workTaskId: inReviewTask.id,
              status: "done",
            }),
          )
          .expectExact(UpdateWorkTask);
        expect(s.pending[0]?.command.args).toEqual({
          input: { id: inReviewTask.id, status: "done" },
        });
        const acceptedTask = WorkTask.make({ ...dispatchedTask, status: "done", updatedAt: 30 });
        s.resolve(UpdateWorkTask, ControlPlaneMessage.WorkTaskSaved({ workTask: acceptedTask }));
        expect(s.model.workTasks[0]?.status).toBe("done");
      }).pipe(Effect.scoped),
    );
  });

  it("merges loaded and overlapping live tool traces without duplicating, losing, or regressing calls", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
        const taskId = decodeTaskId("task-overlap");
        const tc1 = decodeToolCallId("tc-1");
        const tc2 = decodeToolCallId("tc-2");
        const tc3 = decodeToolCallId("tc-3");

        const runningTask = TaskRecord.make({
          id: taskId,
          owner: { _tag: "Bot", botId: claudeBot.id },
          state: { _tag: "Running", prompt: "Analyze" },
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [mainProject],
            bots: [claudeBot],
            chatSessions: [],
            workTasks: [],
            tasks: [runningTask],
          }),
        );
        expect(s.pending).toHaveLength(0);

        // User opens the run's trace -> LoadTaskTrace is in flight
        s.send(ControlPlaneMessage.ToggledRunTrace({ taskId }))
          .expectExact(LoadTaskTrace)
          .keepPending(LoadTaskTrace);

        // While LoadTaskTrace is in flight:
        // - tc-2 finishes live (even though the client hasn't seen tc-2's TaskToolStarted yet!)
        // - tc-3 starts live
        s.send(
          ControlPlaneMessage.ReceivedEvent({
            event: TaskToolFinished.make({
              taskId,
              toolCallId: tc2,
              outcome: ToolCallSucceeded.make({ detail: { text: "live detail", clipped: false } }),
            }),
          }),
        )
          .keepPending(LoadTaskTrace)
          .send(
            ControlPlaneMessage.ReceivedEvent({
              event: TaskToolStarted.make({
                taskId,
                toolCallId: tc3,
                name: "Edit",
                input: { text: '{"file":"x.ts"}', clipped: false },
              }),
            }),
          );

        // LoadTaskTrace returns an older DB snapshot: tc-1 Succeeded, tc-2 still Running
        s.resolve(
          LoadTaskTrace,
          ControlPlaneMessage.LoadedTaskTrace({
            taskId,
            traces: [
              ToolCallTrace.make({
                toolCallId: tc1,
                name: "Read",
                input: { text: '{"file":"a.ts"}', clipped: false },
                outcome: ToolCallSucceeded.make({ detail: { text: "a", clipped: false } }),
              }),
              ToolCallTrace.make({
                toolCallId: tc2,
                name: "Bash",
                input: { text: '{"cmd":"test"}', clipped: false },
                outcome: { _tag: "Running" },
              }),
            ],
          }),
        );

        // Merged in exact order: tc-1 (Succeeded), tc-2 (upgraded to live Succeeded!), tc-3 (Running)
        expect(s.model.toolTraces[taskId]?.entries).toEqual([
          {
            toolCallId: tc1,
            name: "Read",
            input: { text: '{"file":"a.ts"}', clipped: false },
            outcome: { _tag: "Succeeded", detail: { text: "a", clipped: false } },
          },
          {
            toolCallId: tc2,
            name: "Bash",
            input: { text: '{"cmd":"test"}', clipped: false },
            outcome: { _tag: "Succeeded", detail: { text: "live detail", clipped: false } },
          },
          {
            toolCallId: tc3,
            name: "Edit",
            input: { text: '{"file":"x.ts"}', clipped: false },
            outcome: { _tag: "Running" },
          },
        ]);

        // Collapsing and reopening once loaded does NOT re-fetch
        s.send(ControlPlaneMessage.ToggledRunTrace({ taskId })).send(
          ControlPlaneMessage.ToggledRunTrace({ taskId }),
        );
        expect(s.pending).toHaveLength(0);

        // A trace the user collapsed stays collapsed while the bot keeps calling tools
        s.send(ControlPlaneMessage.ToggledRunTrace({ taskId })).send(
          ControlPlaneMessage.ReceivedEvent({
            event: TaskToolStarted.make({
              taskId,
              toolCallId: decodeToolCallId("tc-4"),
              name: "Read",
              input: { text: "{}", clipped: false },
            }),
          }),
        );
        expect(s.model.toolTraces[taskId]?.open).toBe(false);
        expect(s.model.toolTraces[taskId]?.entries).toHaveLength(4);

        // If the task transitions to Cancelled, any still-Running tool call becomes Interrupted
        s.send(
          ControlPlaneMessage.ReceivedEvent({
            event: TaskUpdated.make({
              task: TaskRecord.make({
                id: taskId,
                owner: { _tag: "Bot", botId: claudeBot.id },
                state: { _tag: "Cancelled", prompt: "Analyze", output: "partial" },
              }),
            }),
          }),
        );
        expect(s.model.toolTraces[taskId]?.entries[2]?.outcome).toEqual(
          ToolCallInterrupted.make({}),
        );

        // Expanding a tool chip and then removing its bot cleans up trace and expanded state
        s.send(ControlPlaneMessage.ToggledToolCall({ taskId, toolCallId: tc1 }));
        expect(s.model.expandedToolCalls).toEqual([`${taskId}:${tc1}`]);
        s.send(ControlPlaneMessage.BotRemoved({ botId: claudeBot.id }));
        expect(s.model.toolTraces[taskId]).toBeUndefined();
        expect(s.model.expandedToolCalls).toEqual([]);

        // Failed trace load resets open/loadStatus so the user can retry
        const retryId = decodeTaskId("task-retry");
        s.send(ControlPlaneMessage.ToggledRunTrace({ taskId: retryId }))
          .expectExact(LoadTaskTrace)
          .resolve(
            LoadTaskTrace,
            ControlPlaneMessage.TaskTraceLoadFailed({ taskId: retryId, message: "offline" }),
          );
        expect(s.model.toolTraces[retryId]).toEqual({
          entries: [],
          pendingFinishes: {},
          loadStatus: "idle",
          open: false,
        });
        s.send(ControlPlaneMessage.ToggledRunTrace({ taskId: retryId }))
          .expectExact(LoadTaskTrace)
          .resolve(
            LoadTaskTrace,
            ControlPlaneMessage.LoadedTaskTrace({ taskId: retryId, traces: [] }),
          );
        expect(s.model.toolTraces[retryId]?.loadStatus).toBe("loaded");
      }).pipe(Effect.scoped),
    );
  });

  it("loads slash commands lazily per harness+cwd, navigates/accepts/dismisses, and gates usage refresh to the Usage view", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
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

        // Typing '/' triggers LoadSlashCommands once for (claude, /tmp/project).
        s.send(ControlPlaneMessage.ChangedPrompt({ prompt: "/" })).expectExact(LoadSlashCommands);
        expect(s.pending[0]?.command.args).toEqual({
          harness: "claude",
          cwd: mainProject.cwd,
          refresh: false,
        });
        s.resolve(
          LoadSlashCommands,
          ControlPlaneMessage.LoadedSlashCommands({
            harness: "claude",
            cwd: mainProject.cwd,
            list: HarnessCommandsReady.make({
              commands: [
                SlashCommandOption.make({
                  name: NonBlankString.make("compact"),
                  description: "Compact conversation",
                }),
                SlashCommandOption.make({
                  name: NonBlankString.make("code-review"),
                  description: "Review diff",
                }),
                SlashCommandOption.make({
                  name: NonBlankString.make("code"),
                  description: "Write it",
                }),
              ],
              fetchedAt: 100,
            }),
          }),
        );

        // Filtering and cycling selection works; cached commands do not re-fetch.
        s.send(ControlPlaneMessage.ChangedPrompt({ prompt: "/co" }));
        expect(s.pending).toHaveLength(0);
        expect(activeSlashMenu(s.model).matches.map((c) => c.name)).toEqual([
          "compact",
          "code-review",
          "code",
        ]);
        // An exact name comes first, wherever the harness listed it.
        s.send(ControlPlaneMessage.ChangedPrompt({ prompt: "/code" }));
        expect(activeSlashMenu(s.model).matches.map((c) => c.name)).toEqual([
          "code",
          "code-review",
        ]);
        s.send(ControlPlaneMessage.ChangedPrompt({ prompt: "/co" }));
        s.send(ControlPlaneMessage.MovedSlashSelection({ delta: 1 }));
        expect(activeSlashMenu(s.model).activeIndex).toBe(1);
        s.send(ControlPlaneMessage.AcceptedSlashCommand());
        expect(s.model.prompt).toBe("/code-review ");
        expect(activeSlashMenu(s.model).open).toBe(false);

        // Escape dismisses; ordinary text never opens the menu.
        s.send(ControlPlaneMessage.ChangedPrompt({ prompt: "/c" }));
        expect(activeSlashMenu(s.model).open).toBe(true);
        s.send(ControlPlaneMessage.DismissedSlashMenu());
        expect(activeSlashMenu(s.model).open).toBe(false);

        // Usage view refreshes on open and enables usage-view-refresh ONLY while open.
        expect(s.subscriptions).not.toContain("usage-view-refresh");
        s.send(ControlPlaneMessage.SelectedUsageView()).expectExact(LoadHarnessUsage);
        expect(s.subscriptions).toContain("usage-view-refresh");
        s.resolve(
          LoadHarnessUsage,
          ControlPlaneMessage.LoadedHarnessUsage({
            usage: HarnessUsageSnapshot.make({
              claude: HarnessUsageAvailable.make({
                windows: [
                  UsageWindow.make({
                    id: NonBlankString.make("five_hour"),
                    label: NonBlankString.make("5-hour session"),
                    usedPercent: 30,
                    limitHit: false,
                  }),
                ],
                plan: NonBlankString.make("Team"),
                checkedAt: 500,
              }),
              gemini: HarnessUsageUnavailable.make({
                reason: NonBlankString.make("Sign in with Google."),
                checkedAt: 500,
              }),
            }),
          }),
        );

        // Leaving Usage view removes the refresh subscription (zero background polling).
        s.send(ControlPlaneMessage.SelectedProject({ projectId: mainProject.id }));
        expect(s.subscriptions).not.toContain("usage-view-refresh");

        // Live RateLimitObserved updates harnessUsage and triggers warnings at >= 80%.
        s.send(
          ControlPlaneMessage.ReceivedEvent({
            event: RateLimitObserved.make({
              harness: "claude",
              window: UsageWindow.make({
                id: NonBlankString.make("five_hour"),
                label: NonBlankString.make("5-hour session"),
                usedPercent: 85,
                resetsAt: 1800000000000,
                limitHit: false,
              }),
              observedAt: 600,
            }),
          }),
        );
        expect(usageWarningsOf(s.model.harnessUsage)).toHaveLength(1);

        // Manual model refresh dispatches LoadHarnessModels({ refresh: true }).
        s.send(ControlPlaneMessage.RequestedRefreshModels()).expectExact(LoadHarnessModels);
        expect(s.pending[0]?.command.args).toEqual({ refresh: true });
        s.resolve(
          LoadHarnessModels,
          ControlPlaneMessage.LoadedHarnessModels({ catalog: s.model.harnessCatalog }),
        );
      }).pipe(Effect.scoped),
    );
  });
});
