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
import { OrchestratorStore } from "./Store.ts";
import {
  ApprovalId,
  BotConfig,
  BotId,
  ProjectConfig,
  TaskId,
  type OrchestratorEvent,
} from "./schema.ts";

const decodeProject = Schema.decodeUnknownSync(ProjectConfig);
const decodeBot = Schema.decodeUnknownSync(BotConfig);
const decodeBotId = Schema.decodeUnknownSync(BotId);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeApprovalId = Schema.decodeUnknownSync(ApprovalId);
const decodeSessionId = Schema.decodeUnknownSync(SessionId);
const decodeToolCallId = Schema.decodeUnknownSync(ToolCallId);

const mainProject = decodeProject({
  id: "proj-main",
  name: "clankerscode",
  cwd: "/tmp/project",
});

const claudeBot = decodeBot({
  id: "bot-claude",
  projectId: mainProject.id,
  name: "Claude Reviewer",
  target: { _tag: "Claude", model: "claude-sonnet-4-6" },
  mode: "default",
});

const geminiBot = decodeBot({
  id: "bot-gemini",
  projectId: mainProject.id,
  name: "Gemini Builder",
  target: { _tag: "Gemini", model: "gemini-4-neon" },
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

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);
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
    expect(requests[0]?.cwd).toBe(mainProject.cwd);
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

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);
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

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );

    const cancelled = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);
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

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );

    const { cancelled, states, resolveAfterCancel } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);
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

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );

    const { failedTask, dupExit, missingBotExit, missingTaskExit, missingApprExit } =
      await Effect.runPromise(
        Effect.gen(function* () {
          const orch = yield* Orchestrator;
          yield* orch.registerProject(mainProject);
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

  it("settles tasks as Failed on stream early-exit or defect and preserves partial output and sessionId", async () => {
    const earlySessionId = decodeSessionId("sess-early-exit");
    const defectSessionId = decodeSessionId("sess-defect");
    let call = 0;

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: () => {
        call += 1;
        if (call === 1) {
          return Stream.fromIterable([
            SessionReady.make({ sessionId: earlySessionId }),
            TextDelta.make({ text: "partial-1" }),
          ]);
        }
        return Stream.fromIterable([
          SessionReady.make({ sessionId: defectSessionId }),
          TextDelta.make({ text: "partial-2" }),
        ]).pipe(Stream.concat(Stream.die(new Error("unexpected crash"))));
      },
    });

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );

    const { r1, r2 } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);
        yield* orch.registerBot(claudeBot);

        const t1 = yield* orch.delegateTask({ botId: claudeBot.id, prompt: "Early exit" });
        const r1 = yield* orch.waitTask(t1);

        const t2 = yield* orch.delegateTask({ botId: claudeBot.id, prompt: "Defect" });
        const r2 = yield* orch.waitTask(t2);

        return { r1, r2 };
      }).pipe(Effect.provide(layer)),
    );

    expect(r1.state._tag).toBe("Failed");
    if (r1.state._tag === "Failed") {
      expect(r1.state.error).toContain("without TurnCompleted");
      expect(r1.state.output).toBe("partial-1");
      expect(r1.state.sessionId).toBe(earlySessionId);
    }

    expect(r2.state._tag).toBe("Failed");
    if (r2.state._tag === "Failed") {
      expect(r2.state.error).toContain("unexpected crash");
      expect(r2.state.output).toBe("partial-2");
      expect(r2.state.sessionId).toBe(defectSessionId);
    }
  });

  it("keeps terminal states immutable and preserves partial output and sessionId on Cancelled", async () => {
    const doneSessionId = decodeSessionId("sess-done-imm");
    const cancelSessionId = decodeSessionId("sess-cancel-partial");
    const cancelStarted = await Effect.runPromise(Deferred.make<void>());

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (request) => {
        if (request.prompt === "Finish then fail") {
          return Stream.fromIterable([
            SessionReady.make({ sessionId: doneSessionId }),
            TextDelta.make({ text: "final answer" }),
            TurnCompleted.make({ sessionId: doneSessionId }),
          ]).pipe(
            Stream.concat(
              Stream.fail(
                new HarnessError({
                  reason: new StartupFailed({ harness: "claude", message: "late error" }),
                }),
              ),
            ),
          );
        }
        return Stream.fromIterable([
          SessionReady.make({ sessionId: cancelSessionId }),
          TextDelta.make({ text: "partial-before-cancel" }),
        ]).pipe(
          Stream.concat(
            Stream.unwrap(
              Effect.gen(function* () {
                yield* Deferred.succeed(cancelStarted, undefined);
                const gate = yield* Deferred.make<void>();
                yield* Deferred.await(gate);
                return Stream.empty;
              }),
            ),
          ),
        );
      },
    });

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );

    const { doneTask, afterCancelDone, cancelledTask } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);
        yield* orch.registerBot(claudeBot);
        yield* orch.registerBot(geminiBot);

        const t1 = yield* orch.delegateTask({
          botId: claudeBot.id,
          prompt: "Finish then fail",
        });
        const doneTask = yield* orch.waitTask(t1);
        yield* orch.cancelTask(t1);
        const afterCancelDone = yield* orch.getTask(t1);

        const t2 = yield* orch.delegateTask({
          botId: geminiBot.id,
          prompt: "Cancel midway",
        });
        yield* Deferred.await(cancelStarted);
        yield* orch.cancelTask(t2);
        const cancelledTask = yield* orch.waitTask(t2);

        return { doneTask, afterCancelDone, cancelledTask };
      }).pipe(Effect.provide(layer)),
    );

    expect(doneTask.state._tag).toBe("Done");
    expect(afterCancelDone.state._tag).toBe("Done");
    expect(cancelledTask.state._tag).toBe("Cancelled");
    if (cancelledTask.state._tag === "Cancelled") {
      expect(cancelledTask.state.output).toBe("partial-before-cancel");
      expect(cancelledTask.state.sessionId).toBe(cancelSessionId);
    }
  });

  it("tracks multiple concurrent approvals and returns to Running only when all resolve", async () => {
    const sessionId = decodeSessionId("sess-parallel-appr");
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (_request, onApproval) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const decisions = onApproval
              ? yield* Effect.all(
                  [
                    onApproval({ toolName: "Edit", input: { file: "a.ts" } }),
                    onApproval({ toolName: "Bash", input: { command: "ls" } }),
                  ],
                  { concurrency: "unbounded" },
                )
              : ["deny", "deny"];
            return Stream.fromIterable([
              SessionReady.make({ sessionId }),
              TextDelta.make({ text: decisions.join(",") }),
              TurnCompleted.make({ sessionId }),
            ]);
          }),
        ),
    });

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );

    const { bothPendingCount, afterFirstState, finalTask } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);
        yield* orch.registerBot(claudeBot);

        const approvalIds = yield* Queue.unbounded<ApprovalId>();
        const subFiber = yield* orch.events.pipe(
          Stream.filter((e) => e._tag === "ApprovalRequested"),
          Stream.runForEach((e) =>
            e._tag === "ApprovalRequested" ? Queue.offer(approvalIds, e.approval.id) : Effect.void,
          ),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        const taskId = yield* orch.delegateTask({
          botId: claudeBot.id,
          prompt: "Parallel tools",
        });

        const firstId = yield* Queue.take(approvalIds);
        const secondId = yield* Queue.take(approvalIds);

        const bothWaiting = yield* orch.getTask(taskId);
        const bothPendingCount =
          bothWaiting.state._tag === "WaitingApproval" ? bothWaiting.state.approvals.length : 0;

        yield* orch.resolveApproval(firstId, "allow");
        yield* Effect.yieldNow;
        const afterFirst = yield* orch.getTask(taskId);
        const afterFirstState = afterFirst.state;

        yield* orch.resolveApproval(secondId, "deny");
        const finalTask = yield* orch.waitTask(taskId);
        yield* Fiber.interrupt(subFiber);

        return { bothPendingCount, afterFirstState, finalTask };
      }).pipe(Effect.provide(layer)),
    );

    expect(bothPendingCount).toBe(2);
    expect(afterFirstState._tag).toBe("WaitingApproval");
    if (afterFirstState._tag === "WaitingApproval") {
      expect(afterFirstState.approvals).toHaveLength(1);
    }
    expect(finalTask.state._tag).toBe("Done");
    if (finalTask.state._tag === "Done") {
      expect(finalTask.state.output).toBe("allow,deny");
    }
  });

  it("enforces single active turn per bot with BotBusy and releases after completion", async () => {
    const gate = await Effect.runPromise(Deferred.make<void>());
    const sessionId = decodeSessionId("sess-busy");

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (request) =>
        Stream.unwrap(
          Effect.gen(function* () {
            if (request.prompt === "First") {
              yield* Deferred.await(gate);
            }
            return Stream.fromIterable([
              SessionReady.make({ sessionId }),
              TextDelta.make({ text: request.prompt }),
              TurnCompleted.make({ sessionId }),
            ]);
          }),
        ),
    });

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );

    const { busyExit, secondDone } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);
        yield* orch.registerBot(claudeBot);

        const t1 = yield* orch.delegateTask({ botId: claudeBot.id, prompt: "First" });
        const busyExit = yield* Effect.exit(
          orch.delegateTask({ botId: claudeBot.id, prompt: "Second while busy" }),
        );

        yield* Deferred.succeed(gate, undefined);
        yield* orch.waitTask(t1);

        const t2 = yield* orch.delegateTask({ botId: claudeBot.id, prompt: "Second after done" });
        const secondDone = yield* orch.waitTask(t2);
        return { busyExit, secondDone };
      }).pipe(Effect.provide(layer)),
    );

    expect(Exit.isFailure(busyExit)).toBe(true);
    if (Exit.isFailure(busyExit)) {
      const first = busyExit.cause.reasons[0];
      expect(first?._tag).toBe("Fail");
      if (first?._tag === "Fail") {
        expect(first.error.reason._tag).toBe("BotBusy");
      }
    }
    expect(secondDone.state._tag).toBe("Done");
  });
});
