import { describe, expect, it } from "bun:test";
import { Effect, Layer, Schema, Stream } from "effect";
import { Story } from "effect/ui/testing";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import { SessionId, SessionReady, TextDelta, TurnCompleted } from "../harness/schema.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import {
  ApprovalId,
  BotConfig,
  TaskId,
  TaskRecord,
  TaskTextDelta,
  TaskUpdated,
} from "../orchestrator/schema.ts";
import {
  CancelTask,
  ControlPlaneLogic,
  ControlPlaneMessage,
  DelegateTask,
  LoadSnapshot,
  ResolveApproval,
} from "./ControlPlaneLogic.ts";
import { OrchestratorClient } from "./OrchestratorClient.ts";

const decodeBot = Schema.decodeUnknownSync(BotConfig);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeApprovalId = Schema.decodeUnknownSync(ApprovalId);
const decodeSessionId = Schema.decodeUnknownSync(SessionId);

const claudeBot = decodeBot({
  id: "bot-claude",
  name: "Claude Bot",
  target: { _tag: "Claude", model: "claude-sonnet-4-6" },
  cwd: "/tmp/project",
  mode: "default",
});

const geminiBot = decodeBot({
  id: "bot-gemini",
  name: "Gemini Bot",
  target: { _tag: "Gemini", model: "gemini-4-neon" },
  cwd: "/tmp/project",
  mode: "plan",
});

describe("ControlPlaneLogic", () => {
  it("loads snapshot, delegates trimmed prompt, and applies streaming events", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});

        s.expectExact(LoadSnapshot).resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({ bots: [claudeBot, geminiBot], tasks: [] }),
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
          ControlPlaneMessage.LoadedSnapshot({ bots: [claudeBot, geminiBot], tasks: [] }),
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
});

describe("OrchestratorClient.layerDirect", () => {
  it("delegates and lists tasks directly against Orchestrator without HTTP", async () => {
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

    const appLayer = OrchestratorClient.layerDirect.pipe(
      Layer.provideMerge(Orchestrator.layer),
      Layer.provide(fakeAdapter),
    );

    const { bots, tasks } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        const client = yield* OrchestratorClient;
        yield* orch.registerBot(claudeBot);
        const taskId = yield* client.delegateTask({ botId: claudeBot.id, prompt: "Ping" });
        yield* orch.waitTask(taskId);
        const bots = yield* client.listBots();
        const tasks = yield* client.listTasks();
        return { bots, tasks };
      }).pipe(Effect.provide(appLayer)),
    );

    expect(bots.map((b) => b.id)).toEqual([claudeBot.id]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.state._tag).toBe("Done");
  });
});
