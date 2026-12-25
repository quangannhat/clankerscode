import { describe, expect, it } from "vitest";
import { Effect, Layer, Schema, Stream } from "effect";
import { Story } from "effect/ui/testing";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import {
  SessionId,
  SessionReady,
  TextDelta,
  ToolCallId,
  TurnCompleted,
} from "../harness/schema.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { OrchestratorStore } from "../orchestrator/Store.ts";
import { OrchestratorRpcHandlersLayer } from "../rpc/OrchestratorRpcHandlers.ts";
import {
  ApprovalId,
  BotConfig,
  ProjectConfig,
  TaskId,
  TaskRecord,
  TaskTextDelta,
  TaskToolFinished,
  TaskToolStarted,
  TaskUpdated,
  LocalTaskSource,
  UserActor,
  WorkTask,
  WorkTaskCreatedActivity,
  WorkTaskDispatchedActivity,
  WorkTaskId,
  WorkTaskUpdated,
} from "../orchestrator/schema.ts";
import {
  CancelTask,
  ControlPlaneLogic,
  ControlPlaneMessage,
  CreateWorkTask,
  DelegateTask,
  LoadSnapshot,
  RegisterBot,
  RegisterProject,
  DispatchWorkTask,
  ResolveApproval,
} from "./ControlPlaneLogic.ts";
import { OrchestratorClient } from "./OrchestratorClient.ts";

const decodeProject = Schema.decodeUnknownSync(ProjectConfig);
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

describe("ControlPlaneLogic", () => {
  it("loads snapshot, delegates trimmed prompt, and applies streaming events", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});

        s.expectExact(LoadSnapshot).resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            projects: [mainProject],
            bots: [claudeBot, geminiBot],
            workTasks: [],
            tasks: [],
          }),
        );
        expect(s.model.selectedBotId).toBe(claudeBot.id);
        expect(s.subscriptions).toEqual(["orchestrator-events"]);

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
          state: { _tag: "Running", assignedBotId: claudeBot.id, prompt: "Review PR" },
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

  it("dispatches approvals, cancellations, and clears errors on bot switch", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            projects: [mainProject],
            bots: [claudeBot, geminiBot],
            workTasks: [],
            tasks: [],
          }),
        );

        const approvalId = decodeApprovalId("approval-1");
        const taskId = decodeTaskId("task-1");

        s.send(ControlPlaneMessage.RequestedApproval({ approvalId, decision: "allow" }))
          .expectExact(ResolveApproval)
          .resolve(
            ResolveApproval,
            ControlPlaneMessage.CommandFailed({ message: "Approval expired" }),
          );
        expect(s.model.error).toBe("Approval expired");

        s.send(ControlPlaneMessage.SelectedBot({ botId: geminiBot.id }));
        expect(s.model.selectedBotId).toBe(geminiBot.id);
        expect(s.model.error).toBeNull();

        s.send(ControlPlaneMessage.RequestedCancel({ taskId }))
          .expectExact(CancelTask)
          .resolve(CancelTask, ControlPlaneMessage.CommandFailed({ message: "Task not found" }));
        expect(s.model.error).toBe("Task not found");
      }).pipe(Effect.scoped),
    );
  });

  it("tracks tool traces, opens/closes task drawer, and registers new bots", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            projects: [mainProject],
            bots: [claudeBot],
            workTasks: [],
            tasks: [],
          }),
        );

        const taskId = decodeTaskId("task-42");
        const toolCallId = decodeToolCallId("tc-1");
        const failedToolCallId = decodeToolCallId("tc-2");
        const runningTask = TaskRecord.make({
          id: taskId,
          state: { _tag: "Running", assignedBotId: claudeBot.id, prompt: "Inspect repo" },
        });

        s.send(
          ControlPlaneMessage.ReceivedEvent({ event: TaskUpdated.make({ task: runningTask }) }),
        )
          .send(
            ControlPlaneMessage.ReceivedEvent({
              event: TaskToolStarted.make({ taskId, toolCallId, name: "Bash" }),
            }),
          )
          .send(
            ControlPlaneMessage.ReceivedEvent({
              event: TaskToolStarted.make({ taskId, toolCallId, name: "Bash" }),
            }),
          )
          .send(
            ControlPlaneMessage.ReceivedEvent({
              event: TaskToolFinished.make({ taskId, toolCallId, ok: true }),
            }),
          )
          .send(
            ControlPlaneMessage.ReceivedEvent({
              event: TaskToolStarted.make({ taskId, toolCallId: failedToolCallId, name: "Edit" }),
            }),
          )
          .send(
            ControlPlaneMessage.ReceivedEvent({
              event: TaskToolFinished.make({ taskId, toolCallId: failedToolCallId, ok: false }),
            }),
          );

        expect(s.model.toolTraces[taskId]).toEqual([
          { toolCallId, name: "Bash", status: "succeeded" },
          { toolCallId: failedToolCallId, name: "Edit", status: "failed" },
        ]);

        s.send(ControlPlaneMessage.SelectedTab({ tab: "tasks" })).send(
          ControlPlaneMessage.OpenedTask({ taskId }),
        );
        // Runs belong to a bot's session, so opening one leaves the Tasks tab
        expect(s.model.sidebarTab).toBe("sessions");
        expect(s.model.drawer._tag).toBe("RunDetail");

        s.send(ControlPlaneMessage.ClosedDrawer());
        expect(s.model.drawer._tag).toBe("Closed");

        // Invalid project form shows validation error
        s.send(ControlPlaneMessage.ToggledNewProjectForm()).send(
          ControlPlaneMessage.SubmittedNewProject(),
        );
        expect(s.model.error).toContain("Invalid project configuration");
        expect(s.pending).toHaveLength(0);

        // Registering a project adds it and opens the inline bot form for that project
        s.send(ControlPlaneMessage.ChangedNewProjectField({ field: "name", value: "api-repo" }))
          .send(ControlPlaneMessage.ChangedNewProjectField({ field: "cwd", value: "/tmp/api" }))
          .send(ControlPlaneMessage.SubmittedNewProject())
          .expectExact(RegisterProject);

        const newProj = (yield* decodeRegisterProjectArgs(s.pending[0]?.command.args)).project;
        s.resolve(RegisterProject, ControlPlaneMessage.ProjectRegistered({ project: newProj }));
        expect(s.model.projects).toHaveLength(2);
        expect(s.model.newBotForm._tag).toBe("Open");
        if (s.model.newBotForm._tag === "Open") {
          expect(s.model.newBotForm.projectId).toBe(newProj.id);
        }

        // Invalid bot form shows validation error without issuing command
        s.send(ControlPlaneMessage.SubmittedNewBot());
        expect(s.model.error).toContain("Invalid bot configuration");
        expect(s.pending).toHaveLength(0);

        // Applying a role preset fills default name, mode, and instructions
        s.send(ControlPlaneMessage.AppliedBotRolePreset({ presetId: "reviewer" }));
        expect(s.model.newBotForm._tag).toBe("Open");
        if (s.model.newBotForm._tag === "Open") {
          expect(s.model.newBotForm.name).toBe("@reviewer");
          expect(s.model.newBotForm.mode).toBe("plan");
          expect(s.model.newBotForm.systemPrompt).toContain("read-only");
        }

        s.send(ControlPlaneMessage.ChangedNewBotField({ field: "harness", value: "gemini" }))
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
        expect(registered.systemPrompt).toBe("Review Effect v4 code strictly.");
        expect(registered.target._tag).toBe("Gemini");
        s.resolve(RegisterBot, ControlPlaneMessage.BotRegistered({ bot: registered }));
        expect(s.model.bots).toHaveLength(2);
        expect(s.model.newBotForm._tag).toBe("Closed");
        expect(s.model.selectedBotId).toBe(registered.id);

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
          .send(ControlPlaneMessage.SubmittedDelegate({ workTaskId: createdWorkTask.id }))
          .expectExact(DispatchWorkTask);
        expect(s.pending[0]?.command.args).toEqual({
          input: { workTaskId: createdWorkTask.id, botId: registered.id, note: "be brief" },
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
        expect(s.model.delegateDraft).toEqual({ botId: "", note: "" });

        // Opening the run from the task's activity jumps to the Sessions tab
        s.send(ControlPlaneMessage.OpenedTask({ taskId: runId }));
        expect(s.model.sidebarTab).toBe("sessions");
        expect(s.model.drawer._tag).toBe("RunDetail");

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
      Layer.provideMerge(Orchestrator.layer),
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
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
});
