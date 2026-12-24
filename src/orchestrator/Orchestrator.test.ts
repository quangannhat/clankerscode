import { describe, expect, it } from "bun:test";
import { Deferred, Effect, Exit, Fiber, Layer, Queue, Schema, Stream } from "effect";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import {
  HarnessError,
  SessionId,
  SessionReady,
  StartupFailed,
  TextDelta,
  ToolCallId,
  ToolStarted,
  ToolSucceeded,
  TurnCompleted,
  type TurnRequest,
} from "../harness/schema.ts";
import { Orchestrator } from "./Orchestrator.ts";
import { ApprovalId, BotConfig, BotId, TaskId, type OrchestratorEvent } from "./schema.ts";

const decodeBot = Schema.decodeUnknownSync(BotConfig);
const decodeBotId = Schema.decodeUnknownSync(BotId);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeApprovalId = Schema.decodeUnknownSync(ApprovalId);
const decodeSessionId = Schema.decodeUnknownSync(SessionId);
const decodeToolCallId = Schema.decodeUnknownSync(ToolCallId);

const claudeBot = decodeBot({
  id: "bot-claude",
  name: "Claude Reviewer",
  target: { _tag: "Claude", model: "claude-sonnet-4-6" },
  cwd: "/tmp/project",
  mode: "default",
});

const geminiBot = decodeBot({
  id: "bot-gemini",
  name: "Gemini Builder",
  target: { _tag: "Gemini", model: "gemini-4-neon" },
  cwd: "/tmp/project",
  mode: "plan",
});

describe("Orchestrator", () => {
  it("runs parallel tasks across Claude and Gemini bots and persists sessionId for resume", async () => {
    const requests: Array<TurnRequest> = [];

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (request) => {
        requests.push(request);
        const sessionId = decodeSessionId(`${request.target._tag.toLowerCase()}-sess-1`);
        const tc1 = decodeToolCallId("tc-1");
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          TextDelta.make({ text: `[${request.target._tag}] ` }),
          ToolStarted.make({ toolCallId: tc1, name: "Read", input: {} }),
          ToolSucceeded.make({ toolCallId: tc1 }),
          TextDelta.make({ text: request.prompt }),
          TurnCompleted.make({ sessionId, costUsd: 0.01 }),
        ]);
      },
    });

    const layer = Orchestrator.layer.pipe(Layer.provide(fakeAdapter));

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerBot(claudeBot);
        yield* orch.registerBot(geminiBot);

        const [t1, t2] = yield* Effect.all([
          orch.delegateTask({ botId: claudeBot.id, prompt: "Review PR" }),
          orch.delegateTask({ botId: geminiBot.id, prompt: "Write tests" }),
        ]);

        const [r1, r2] = yield* Effect.all([orch.waitTask(t1), orch.waitTask(t2)]);

        const t3 = yield* orch.delegateTask({ botId: claudeBot.id, prompt: "Follow up" });
        const r3 = yield* orch.waitTask(t3);

        return { r1, r2, r3 };
      }).pipe(Effect.provide(layer)),
    );

    expect(result.r1.state._tag).toBe("Done");
    if (result.r1.state._tag === "Done") {
      expect(result.r1.state.output).toBe("[Claude] Review PR");
      expect(result.r1.state.sessionId).toBe(decodeSessionId("claude-sess-1"));
    }

    expect(result.r2.state._tag).toBe("Done");
    if (result.r2.state._tag === "Done") {
      expect(result.r2.state.output).toBe("[Gemini] Write tests");
      expect(result.r2.state.sessionId).toBe(decodeSessionId("gemini-sess-1"));
    }

    expect(result.r3.state._tag).toBe("Done");
    expect(requests[2]?.target.sessionId).toBe(decodeSessionId("claude-sess-1"));
  });

  it("bridges interactive approvals via WaitingApproval -> resolveApproval -> Done", async () => {
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (request, onApproval) => {
        const sessionId = decodeSessionId("sess-appr");
        return Stream.unwrap(
          Effect.gen(function* () {
            const decision = onApproval
              ? yield* onApproval({ toolName: "Edit", input: { file: "a.ts" } })
              : "deny";
            return Stream.fromIterable([
              SessionReady.make({ sessionId }),
              TextDelta.make({ text: `decision=${decision}` }),
              TurnCompleted.make({ sessionId }),
            ]);
          }),
        );
      },
    });

    const layer = Orchestrator.layer.pipe(Layer.provide(fakeAdapter));

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerBot(claudeBot);

        const approvalQueue = yield* Queue.unbounded<OrchestratorEvent>();
        const subFiber = yield* orch.events.pipe(
          Stream.filter((e) => e._tag === "ApprovalRequested"),
          Stream.runForEach((e) => Queue.offer(approvalQueue, e)),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        const taskId = yield* orch.delegateTask({
          botId: claudeBot.id,
          prompt: "Apply fix",
        });

        const reqEvent = yield* Queue.take(approvalQueue);
        expect(reqEvent._tag).toBe("ApprovalRequested");
        if (reqEvent._tag === "ApprovalRequested") {
          const waiting = yield* orch.getTask(taskId);
          expect(waiting.state._tag).toBe("WaitingApproval");
          yield* orch.resolveApproval(reqEvent.approval.id, "allow");
        }

        const done = yield* orch.waitTask(taskId);
        yield* Fiber.interrupt(subFiber);
        return done;
      }).pipe(Effect.provide(layer)),
    );

    expect(result.state._tag).toBe("Done");
    if (result.state._tag === "Done") {
      expect(result.state.output).toBe("decision=allow");
    }
  });

  it("cancels an in-flight task and transitions state to Cancelled", async () => {
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const gate = yield* Deferred.make<void>();
            yield* Deferred.await(gate);
            return Stream.empty;
          }),
        ),
    });

    const layer = Orchestrator.layer.pipe(Layer.provide(fakeAdapter));

    const cancelled = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerBot(geminiBot);

        const taskId = yield* orch.delegateTask({
          botId: geminiBot.id,
          prompt: "Long task",
        });
        yield* Effect.yieldNow;
        yield* orch.cancelTask(taskId);
        return yield* orch.waitTask(taskId);
      }).pipe(Effect.provide(layer)),
    );

    expect(cancelled.state._tag).toBe("Cancelled");
  });

  it("cancelling during WaitingApproval transitions directly to Cancelled and cleans up approval", async () => {
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (_request, onApproval) =>
        Stream.unwrap(
          Effect.gen(function* () {
            if (onApproval) {
              yield* onApproval({ toolName: "Bash", input: { command: "ls" } });
            }
            return Stream.empty;
          }),
        ),
    });

    const layer = Orchestrator.layer.pipe(Layer.provide(fakeAdapter));

    const { cancelled, states, resolveAfterCancel } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerBot(claudeBot);

        const states: Array<string> = [];
        const approvalQueue = yield* Queue.unbounded<OrchestratorEvent>();
        const subFiber = yield* orch.events.pipe(
          Stream.runForEach((e) =>
            Effect.gen(function* () {
              if (e._tag === "TaskUpdated") {
                states.push(e.task.state._tag);
              }
              if (e._tag === "ApprovalRequested") {
                yield* Queue.offer(approvalQueue, e);
              }
            }),
          ),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        const taskId = yield* orch.delegateTask({
          botId: claudeBot.id,
          prompt: "Wait for approval",
        });

        const reqEvent = yield* Queue.take(approvalQueue);
        yield* orch.cancelTask(taskId);
        const cancelled = yield* orch.waitTask(taskId);
        yield* Fiber.interrupt(subFiber);

        const resolveAfterCancel =
          reqEvent._tag === "ApprovalRequested"
            ? yield* Effect.exit(orch.resolveApproval(reqEvent.approval.id, "allow"))
            : undefined;

        return { cancelled, states, resolveAfterCancel };
      }).pipe(Effect.provide(layer)),
    );

    expect(cancelled.state._tag).toBe("Cancelled");
    expect(states).toEqual(["Running", "WaitingApproval", "Cancelled"]);
    expect(resolveAfterCancel && Exit.isFailure(resolveAfterCancel)).toBe(true);
  });

  it("maps HarnessError to Failed and enforces typed OrchestratorError cases", async () => {
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: () =>
        Stream.fail(
          new HarnessError({
            reason: new StartupFailed({ harness: "claude", message: "missing cli" }),
          }),
        ),
    });

    const layer = Orchestrator.layer.pipe(Layer.provide(fakeAdapter));

    const { failedTask, dupExit, missingBotExit, missingTaskExit, missingApprExit } =
      await Effect.runPromise(
        Effect.gen(function* () {
          const orch = yield* Orchestrator;
          yield* orch.registerBot(claudeBot);

          const taskId = yield* orch.delegateTask({
            botId: claudeBot.id,
            prompt: "Run",
          });
          const failedTask = yield* orch.waitTask(taskId);

          const dupExit = yield* Effect.exit(orch.registerBot(claudeBot));
          const missingBotExit = yield* Effect.exit(
            orch.delegateTask({ botId: decodeBotId("nope"), prompt: "Run" }),
          );
          const missingTaskExit = yield* Effect.exit(orch.getTask(decodeTaskId("nope")));
          const missingApprExit = yield* Effect.exit(
            orch.resolveApproval(decodeApprovalId("nope"), "allow"),
          );

          return { failedTask, dupExit, missingBotExit, missingTaskExit, missingApprExit };
        }).pipe(Effect.provide(layer)),
      );

    expect(failedTask.state._tag).toBe("Failed");
    if (failedTask.state._tag === "Failed") {
      expect(failedTask.state.error).toBe("missing cli");
    }

    const getReasonTag = (
      exit: Exit.Exit<unknown, { readonly reason: { readonly _tag: string } }>,
    ) => {
      if (!Exit.isFailure(exit)) return undefined;
      const first = exit.cause.reasons[0];
      return first?._tag === "Fail" ? first.error.reason._tag : undefined;
    };

    expect(getReasonTag(dupExit)).toBe("DuplicateBot");
    expect(getReasonTag(missingBotExit)).toBe("BotNotFound");
    expect(getReasonTag(missingTaskExit)).toBe("TaskNotFound");
    expect(getReasonTag(missingApprExit)).toBe("ApprovalNotFound");
  });
});
