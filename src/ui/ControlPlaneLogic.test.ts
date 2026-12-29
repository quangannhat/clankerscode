import { describe, expect, it } from "vitest";
import { Router } from "effect/ui";
import { Effect, Schema } from "effect";
import {
  HarnessUsageAvailable,
  HarnessUsageSnapshot,
  HarnessUsageUnavailable,
  usageWarningsOf,
} from "../harness/controlsSchema.ts";
import { NonBlankString, ToolCallId, UsageWindow } from "../harness/schema.ts";
import { ApprovalAllow } from "../harness/userRequests.ts";
import {
  RoutineError,
  RoutineExecutionFailed,
  RoutineId,
  RoutineNotFound,
} from "../routines/schema.ts";
import { JiraKey, JiraProjectKey, JiraUnavailable } from "../rpc/jira.ts";
import { defaultJiraFilter } from "../rpc/jiraFilter.ts";
import {
  ApprovalId,
  AutoTurnLimitReached,
  OrchestratorError,
  RateLimitObserved,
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
  WorkTask,
  WorkTaskId,
  WorkTaskUpdated,
} from "../orchestrator/schema.ts";
import {
  botOf,
  chatOf,
  claudeBot,
  done,
  geminiBot,
  mainProject,
  openStory,
  projectOf,
  running,
  runOf,
  text,
  workTaskOf,
} from "../testing/controlPlane.ts";
import { AppRoute } from "./routes.ts";
import {
  DispatchWorkTask,
  goToProject,
  EditedBot,
  goTo,
  ItemEditing,
  shownIn,
  CancelTask,
  ControlPlaneMessage,
  CreateWorkTask,
  DelegateTask,
  ImportJiraIssues,
  LoadHarnessModels,
  LoadHarnessUsage,
  LoadTaskTrace,
  RegisterProject,
  ResolveApproval,
} from "./ControlPlaneLogic.ts";
import { describeClientFailure } from "./OrchestratorClient.ts";

const decodeKey = Schema.decodeUnknownSync(JiraKey);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeToolCallId = Schema.decodeUnknownSync(ToolCallId);
const sideProject = projectOf({ id: "proj-side", name: "side", cwd: "/tmp/side" });
const sideBot = botOf({ ...claudeBot, id: "bot-side", projectId: sideProject.id, name: "Side" });
const chat = chatOf("sess-1", "Scratch");
const received = (event: Parameters<typeof ControlPlaneMessage.ReceivedEvent>[0]["event"]) =>
  ControlPlaneMessage.ReceivedEvent({ event });

describe("ControlPlaneLogic", () => {
  it("sends a trimmed prompt to the bot on screen, and applies streaming events", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s } = yield* openStory({ bots: [claudeBot, geminiBot] });
        expect(shownIn(s.model).bot?.id).toBe(claudeBot.id);
        expect(s.subscriptions).toEqual([
          "orchestrator-events",
          "harness-models-init",
          "effect/ui/Router",
        ]);
        const type = (prompt: string) =>
          s
            .send(ControlPlaneMessage.ChangedPrompt({ prompt }))
            .send(ControlPlaneMessage.SubmittedPrompt());
        type("   ");
        expect(s.pending).toHaveLength(0);
        type("  Review PR  ")
          .expectExact(DelegateTask.make({ botId: claudeBot.id, prompt: text("Review PR") }))
          .resolve(DelegateTask, ControlPlaneMessage.CommandSucceeded());
        expect(s.model.prompt).toBe("");

        const task = runOf("task-1", claudeBot.id, running("Review PR"));
        s.send(received(TaskUpdated.make({ task }))).send(
          received(TaskTextDelta.make({ taskId: task.id, text: "Looks good" })),
        );
        expect(s.model.tasks).toEqual([task]);
        expect(s.model.deltas[task.id]).toBe("Looks good");
      }).pipe(Effect.scoped),
    ));

  it("needs a name to save an edit, drops it when you leave, and forgets what's deleted", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const botRun = runOf("task-1", claudeBot.id, done());
        const chatRun = runOf("task-2", { _tag: "OneOff", chatSessionId: chat.id }, done());
        const { s, visit } = yield* openStory({ chatSessions: [chat], tasks: [botRun, chatRun] });
        const edit = ItemEditing.make({
          item: EditedBot.make({ botId: claudeBot.id }),
          name: "  ",
          target: claudeBot.target,
          notes: { before: "", after: "" },
        });
        const start = ControlPlaneMessage.ChangedItemEdit({ edit });
        s.send(start).send(ControlPlaneMessage.SubmittedEdit());
        expect(s.model.error).toBe("Give it a name.");
        expect(s.pending).toHaveLength(0);
        visit(goTo(s.model, mainProject.id, { chat: chat.id, bot: undefined }));
        expect(s.model.itemEdit._tag).toBe("Closed");

        s.send(ControlPlaneMessage.ChatSessionDeleted({ chatSessionId: chat.id }));
        expect(s.model.tasks).toEqual([botRun]);
        expect(shownIn(s.model)).toMatchObject({ bot: undefined, chat: undefined });
        visit(goTo(s.model, mainProject.id, { bot: claudeBot.id, chat: undefined }));
        s.send(ControlPlaneMessage.BotRemoved({ botId: claudeBot.id }));
        expect([s.model.bots, s.model.tasks]).toEqual([[], []]);
      }).pipe(Effect.scoped),
    ));

  it("shows why an answer or a cancel failed, until you go elsewhere", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, visit } = yield* openStory({ bots: [claudeBot, geminiBot] });
        s.send(
          ControlPlaneMessage.RequestedApproval({
            approvalId: ApprovalId.make("approval-1"),
            response: ApprovalAllow.make({}),
          }),
        ).resolve(ResolveApproval, ControlPlaneMessage.CommandFailed({ message: "Expired" }));
        expect(s.model.error).toBe("Expired");
        visit(goTo(s.model, mainProject.id, { bot: geminiBot.id }));
        expect(shownIn(s.model).bot?.id).toBe(geminiBot.id);
        expect(s.model.error).toBeNull();
        s.send(ControlPlaneMessage.RequestedCancel({ taskId: decodeTaskId("task-1") })).resolve(
          CancelTask,
          ControlPlaneMessage.CommandFailed({ message: "Task not found" }),
        );
        expect(s.model.error).toBe("Task not found");
      }).pipe(Effect.scoped),
    ));

  it("keeps each run's tool calls and subagents as they come in", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s } = yield* openStory();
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
      }).pipe(Effect.scoped),
    ));

  it("goes to a new project and offers it a bot, then to each bot and task made in it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, land } = yield* openStory();
        s.send(ControlPlaneMessage.SubmittedNewProject({ project: sideProject }))
          .expectExact(RegisterProject.make({ project: sideProject }))
          .resolve(
            RegisterProject,
            ControlPlaneMessage.ProjectRegistered({ project: sideProject }),
          );
        land();
        expect(shownIn(s.model).project).toEqual(sideProject);
        expect(s.model.creatingIn).toBe(sideProject.id);
        s.send(ControlPlaneMessage.BotRegistered({ bot: sideBot }));
        land();
        expect(shownIn(s.model).bot).toEqual(sideBot);
        expect(s.model.creatingIn).toBeNull();

        // "+ Task" with a bot creates first, then dispatches as its own step
        const input = { projectId: sideProject.id, title: text("Review"), description: "" };
        const workTask = workTaskOf("wt-1", "Review", { projectId: sideProject.id });
        s.send(ControlPlaneMessage.ToggledNewWorkTaskForm({ projectId: sideProject.id }))
          .send(ControlPlaneMessage.SubmittedNewWorkTask({ input, delegateTo: sideBot.id }))
          .expectExact(CreateWorkTask.make({ input, delegateTo: sideBot.id }))
          .resolve(
            CreateWorkTask,
            ControlPlaneMessage.WorkTaskCreated({ workTask, delegateTo: sideBot.id }),
          );
        expect(s.pending.map((p) => p.command.args)).toContainEqual({
          input: { workTaskId: workTask.id, botId: sideBot.id },
        });
        // A failed dispatch keeps the created task and the closed form: no duplicate on retry
        s.fail(DispatchWorkTask, "Bot is busy");
        expect(s.model.error).toBe("Bot is busy");
        land();
        expect(shownIn(s.model)).toMatchObject({ tab: "tasks", workTask });
        expect(s.model.addingTaskIn).toBeNull();

        // A late, older copy (e.g. an RPC reply after newer SSE) never wins
        const newer = workTaskOf("wt-1", "Review", { ...workTask, status: "done", updatedAt: 9 });
        s.send(received(WorkTaskUpdated.make({ workTask: newer }))).send(
          received(WorkTaskUpdated.make({ workTask })),
        );
        expect(s.model.workTasks).toEqual([newer]);
      }).pipe(Effect.scoped),
    ));

  it("merges loaded and overlapping live tool traces without duplicating, losing, or regressing calls", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const taskId = decodeTaskId("task-overlap");
        const tc1 = decodeToolCallId("tc-1");
        const tc2 = decodeToolCallId("tc-2");
        const tc3 = decodeToolCallId("tc-3");

        const runningTask = TaskRecord.make({
          id: taskId,
          owner: { _tag: "Bot", botId: claudeBot.id },
          state: { _tag: "Running", prompt: "Analyze" },
        });

        const { s } = yield* openStory({ tasks: [runningTask] });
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

  it("gates usage refresh to the Usage view", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { s, visit } = yield* openStory({ bots: [claudeBot, geminiBot] });

        // Usage view refreshes on open and enables usage-view-refresh ONLY while open.
        expect(s.subscriptions).not.toContain("usage-view-refresh");
        visit(ControlPlaneMessage.Went({ route: AppRoute.Usage() })).expectExact(LoadHarnessUsage);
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
        visit(goTo(s.model, mainProject.id));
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

  it("imports picked Jira work as tasks, and keeps picks until they are", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const taskOf = (id: string, key: string) =>
          workTaskOf(id, `Work ${key}`, {
            source: ExternalTaskSource.make({ provider: "jira", externalKey: decodeKey(key) }),
          });
        const { s, land } = yield* openStory({ bots: [], workTasks: [taskOf("wt-1", "ABC-1")] });
        const projectId = mainProject.id;
        const picks = [decodeKey("ABC-2"), decodeKey("XYZ-2")];
        const imported = (tasks: ReadonlyArray<WorkTask>, alreadyImported: typeof picks) =>
          ControlPlaneMessage.JiraIssuesImported({
            projectId,
            result: { imported: tasks, alreadyImported },
          });
        const panel = () => s.model.jiraImport;

        s.send(ControlPlaneMessage.OpenedJiraImport({ projectId }));
        // Nothing picked: nothing to import
        s.send(ControlPlaneMessage.SubmittedJiraImport()).expectNone();
        s.send(ControlPlaneMessage.PickedJiraIssues({ keys: picks }));

        // A stray outside click doesn't throw away picks
        s.send(ControlPlaneMessage.ClosedJiraImport({ outsidePress: true }));
        expect(panel()).toMatchObject({ _tag: "Open", picked: picks });

        // An import failure keeps the dialog and the picks, until the next change
        s.send(ControlPlaneMessage.SubmittedJiraImport())
          .expectExact(
            ImportJiraIssues.make({
              input: { projectId, keys: [decodeKey("ABC-2"), decodeKey("XYZ-2")] },
            }),
          )
          .resolve(
            ImportJiraIssues,
            ControlPlaneMessage.JiraImportFailed({ projectId, message: "boom" }),
          );
        expect(panel()).toMatchObject({
          picked: picks,
          note: { _tag: "Failed", message: "boom" },
        });

        // A reply for another project's dialog never lands in this one
        s.send(
          ControlPlaneMessage.JiraImportFailed({
            projectId: projectOf({ id: "proj-other", name: "other", cwd: "/tmp/o" }).id,
            message: "elsewhere",
          }),
        );
        expect(panel()).toMatchObject({ note: { message: "boom" } });
        expect(s.model.error).toBe("Jira import failed: elsewhere");

        // The filter searched last is kept for the next time, and clears the note
        const filter = defaultJiraFilter(Schema.decodeUnknownSync(JiraProjectKey)("XYZ"));
        s.send(ControlPlaneMessage.SearchedJira({ filter }));
        expect(panel()).toMatchObject({ picked: picks, note: null });
        expect(s.model.jiraFilter).toEqual(filter);

        // Everything picked turned out to be imported already: say so, keep the dialog
        s.send(ControlPlaneMessage.SubmittedJiraImport()).resolve(
          ImportJiraIssues,
          imported([], picks),
        );
        expect(panel()).toMatchObject({
          _tag: "Open",
          picked: [],
          note: { _tag: "Skipped", keys: ["ABC-2", "XYZ-2"] },
        });

        // Success closes the dialog, adds the task, and opens it
        s.send(ControlPlaneMessage.PickedJiraIssues({ keys: [decodeKey("XYZ-1")] }))
          .send(ControlPlaneMessage.SubmittedJiraImport())
          .resolve(ImportJiraIssues, imported([taskOf("wt-2", "XYZ-1")], []));
        land();
        expect(panel()._tag).toBe("Closed");
        expect(s.model.workTasks.map((t) => t.id)).toEqual(["wt-1", "wt-2"]);
        expect(shownIn(s.model)).toMatchObject({ tab: "tasks", workTask: { id: "wt-2" } });
      }).pipe(Effect.scoped),
    );
  });
});

describe("where you are", () => {
  it("keeps to one project, with its own bots, and remembers it on other pages", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const snapshot = {
          projects: [mainProject, sideProject],
          bots: [claudeBot, geminiBot, sideBot],
          workTasks: [workTaskOf("wt-side", "Side quest", { projectId: sideProject.id })],
        };
        const { s, visit } = yield* openStory(snapshot);
        visit(goTo(s.model, mainProject.id, { bot: geminiBot.id }));
        s.send(ControlPlaneMessage.OpenedCreateDialog({ projectId: mainProject.id }));

        // Another project starts on its first bot, and closes what was open
        visit(goTo(s.model, sideProject.id));
        expect(shownIn(s.model).bot).toEqual(sideBot);
        expect(s.model.creatingIn).toBeNull();

        // Each tab keeps what it showed
        visit(goTo(s.model, sideProject.id, { tab: "tasks", task: WorkTaskId.make("wt-side") }));
        visit(ControlPlaneMessage.Went({ route: AppRoute.Usage() })).resolve(
          LoadHarnessUsage,
          ControlPlaneMessage.CommandSucceeded(),
        );
        visit(goTo(s.model, sideProject.id));
        expect(shownIn(s.model)).toMatchObject({
          tab: "tasks",
          workTask: { id: "wt-side" },
          bot: sideBot,
        });
      }).pipe(Effect.scoped),
    ));

  it("goes back to the start, and opens links to what's gone on what there is", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const snapshot = { projects: [mainProject, sideProject], bots: [claudeBot, sideBot] };
        const { s, visit } = yield* openStory(snapshot);
        visit(goTo(s.model, sideProject.id));
        const home = ControlPlaneMessage.ChangedRoute({ route: AppRoute.Home() });
        s.subscription("effect/ui/Router", home);
        expect(shownIn(s.model).project).toEqual(mainProject);

        const gone = { projectId: projectOf({ ...sideProject, id: "gone" }).id };
        const link = yield* openStory(snapshot, AppRoute.Project({ params: gone, search: {} }));
        link.s.resolve(Router.Replace, "navigated").subscription("effect/ui/Router", home);
        expect(shownIn(link.s.model).project).toEqual(mainProject);
      }).pipe(Effect.scoped),
    ));

  it("leaves you where you went while something was being made, and shows it when you're back", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, visit } = yield* openStory();
        visit(ControlPlaneMessage.Went({ route: AppRoute.Routines() }));
        const workTask = workTaskOf("wt-1", "Review");
        const stays = Router.push(AppRoute, AppRoute.Routines());
        s.send(ControlPlaneMessage.WorkTaskCreated({ workTask, delegateTo: null }));
        expect(s.pending.map((p) => p.command.args)).toEqual([stays.args]);
        s.resolve(Router.Push, "navigated");
        visit(goToProject(s.model, mainProject.id));
        expect(shownIn(s.model)).toMatchObject({ tab: "tasks", workTask });
      }).pipe(Effect.scoped),
    ));

  it("selects nothing after deleting the open bot, until you pick the project again", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s } = yield* openStory({ bots: [claudeBot, geminiBot] });
        s.send(ControlPlaneMessage.BotRemoved({ botId: claudeBot.id }));
        expect(shownIn(s.model).bot).toBeUndefined();
        s.send(goToProject(s.model, mainProject.id))
          .resolve(Router.Push, "navigated")
          .subscription(
            "effect/ui/Router",
            ControlPlaneMessage.ChangedRoute({
              route: AppRoute.Project({ params: { projectId: mainProject.id }, search: {} }),
            }),
          );
        expect(shownIn(s.model).bot).toEqual(geminiBot);
      }).pipe(Effect.scoped),
    ));

  it("falls back to the first bot after closing a chat, but not after deleting what was open", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, visit } = yield* openStory({ chatSessions: [chat] });
        visit(goTo(s.model, mainProject.id, { chat: chat.id, bot: undefined }));
        expect(shownIn(s.model).chat).toEqual(chat);
        const chatSessions = [{ ...chat, archived: true }];
        expect(shownIn({ ...s.model, chatSessions }).bot).toEqual(claudeBot);
        expect(shownIn({ ...s.model, chatSessions: [] }).bot).toBeUndefined();
      }).pipe(Effect.scoped),
    ));
});

describe("describeClientFailure", () => {
  it("puts domain, routine and Jira failures into words", () => {
    const routineId = RoutineId.make("nightly");
    expect(
      describeClientFailure(
        new OrchestratorError({
          reason: AutoTurnLimitReached.make({ botId: claudeBot.id, limit: 5 }),
        }),
      ),
    ).toContain("5 automatic turns");
    expect(
      describeClientFailure(
        new RoutineError({ reason: RoutineExecutionFailed.make({ routineId, message: "exit 1" }) }),
      ),
    ).toBe("exit 1");
    expect(
      describeClientFailure(new RoutineError({ reason: RoutineNotFound.make({ routineId }) })),
    ).toBe("RoutineNotFound");
    expect(describeClientFailure(new JiraUnavailable({ message: "acli missing" }))).toBe(
      "acli missing",
    );
  });
});
