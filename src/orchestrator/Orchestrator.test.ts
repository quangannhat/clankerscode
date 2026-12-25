import { describe, expect, it } from "vitest";
import { Deferred, Effect, Exit, Fiber, Layer, Predicate, Queue, Schema, Stream } from "effect";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import {
  HarnessError,
  NonBlankString,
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
import { MaxAutoBotTurns, Orchestrator } from "./Orchestrator.ts";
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
const decodeNonBlank = Schema.decodeUnknownSync(NonBlankString);

const mainProject = decodeProject({
  id: "proj-main",
  name: "clankerscode",
  cwd: "/tmp/project",
});

const claudeBot = decodeBot({
  id: "bot-claude",
  projectId: mainProject.id,
  name: "Claude Reviewer",
  target: { _tag: "Claude", model: "claude-sonnet-5-6" },
  role: { _tag: "Own", mode: "default", sessionScope: "per_task" },
});

const geminiBot = decodeBot({
  id: "bot-gemini",
  projectId: mainProject.id,
  name: "Gemini Builder",
  target: { _tag: "Gemini", model: "gemini-4-neon" },
  role: { _tag: "Own", mode: "plan", sessionScope: "per_task" },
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

  it("scopes bot sessions by per_task, per_run, and persistent with reset", async () => {
    const requests: Array<TurnRequest> = [];
    let seq = 0;

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (request) => {
        requests.push(request);
        seq += 1;
        const sessionId = request.target.sessionId ?? decodeSessionId(`harness-sess-${seq}`);
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          TextDelta.make({ text: "ok" }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
    });

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);

        const perTaskBot = decodeBot({
          id: "bot-per-task",
          projectId: mainProject.id,
          name: "Builder",
          target: { _tag: "Claude", model: "claude-sonnet-5-6" },
          role: { _tag: "Own", mode: "default", sessionScope: "per_task" },
        });
        const perRunBot = decodeBot({
          id: "bot-per-run",
          projectId: mainProject.id,
          name: "Reviewer",
          target: { _tag: "Claude", model: "claude-sonnet-5-6" },
          role: { _tag: "Own", mode: "plan", sessionScope: "per_run" },
        });
        const persistentBot = decodeBot({
          id: "bot-persistent",
          projectId: mainProject.id,
          name: "Lead",
          target: { _tag: "Claude", model: "claude-sonnet-5-6" },
          role: { _tag: "Own", mode: "default", sessionScope: "persistent" },
        });
        yield* orch.registerBot(perTaskBot);
        yield* orch.registerBot(perRunBot);
        yield* orch.registerBot(persistentBot);

        const wt1 = yield* orch.createWorkTask(
          { projectId: mainProject.id, title: "Task 1" },
          { _tag: "User" },
        );
        const wt2 = yield* orch.createWorkTask(
          { projectId: mainProject.id, title: "Task 2" },
          { _tag: "User" },
        );

        // per_task: reuses session on same work task, fresh on next work task
        const pt1 = yield* orch.dispatchWorkTask(
          { workTaskId: wt1.id, botId: perTaskBot.id },
          { _tag: "User" },
        );
        yield* orch.waitTask(pt1.taskId);
        const pt2 = yield* orch.dispatchWorkTask(
          { workTaskId: wt1.id, botId: perTaskBot.id },
          { _tag: "User" },
        );
        yield* orch.waitTask(pt2.taskId);
        const pt3 = yield* orch.dispatchWorkTask(
          { workTaskId: wt2.id, botId: perTaskBot.id },
          { _tag: "User" },
        );
        yield* orch.waitTask(pt3.taskId);

        // per_run: always fresh even on same work task
        const pr1 = yield* orch.dispatchWorkTask(
          { workTaskId: wt1.id, botId: perRunBot.id },
          { _tag: "User" },
        );
        yield* orch.waitTask(pr1.taskId);
        const pr2 = yield* orch.dispatchWorkTask(
          { workTaskId: wt1.id, botId: perRunBot.id },
          { _tag: "User" },
        );
        yield* orch.waitTask(pr2.taskId);

        // persistent: reuses across tasks until resetBotSession
        const ps1 = yield* orch.dispatchWorkTask(
          { workTaskId: wt1.id, botId: persistentBot.id },
          { _tag: "User" },
        );
        yield* orch.waitTask(ps1.taskId);
        const ps2 = yield* orch.dispatchWorkTask(
          { workTaskId: wt2.id, botId: persistentBot.id },
          { _tag: "User" },
        );
        yield* orch.waitTask(ps2.taskId);
        yield* orch.resetBotSession(persistentBot.id);
        const ps3 = yield* orch.dispatchWorkTask(
          { workTaskId: wt2.id, botId: persistentBot.id },
          { _tag: "User" },
        );
        yield* orch.waitTask(ps3.taskId);
      }).pipe(Effect.provide(layer)),
    );

    // per_task: req 0 fresh, req 1 resumes req 0, req 2 fresh for wt2
    expect(requests[0]?.target.sessionId).toBeUndefined();
    expect(requests[1]?.target.sessionId).toBe(decodeSessionId("harness-sess-1"));
    expect(requests[2]?.target.sessionId).toBeUndefined();

    // per_run: both fresh
    expect(requests[3]?.target.sessionId).toBeUndefined();
    expect(requests[4]?.target.sessionId).toBeUndefined();

    // persistent: req 5 fresh, req 6 resumes req 5 across wt1 -> wt2, req 7 fresh after reset
    expect(requests[5]?.target.sessionId).toBeUndefined();
    expect(requests[6]?.target.sessionId).toBe(decodeSessionId("harness-sess-6"));
    expect(requests[7]?.target.sessionId).toBeUndefined();
  });

  it("supports one-off chat sessions with resume, approvals, and parallel execution", async () => {
    const requests: Array<TurnRequest> = [];
    const botGate = Deferred.makeUnsafe<void>();

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (request, onApproval) => {
        requests.push(request);
        const sessionId = request.target.sessionId ?? decodeSessionId("one-off-sess-1");
        if (request.prompt === "hold bot") {
          return Stream.unwrap(
            Deferred.await(botGate).pipe(
              Effect.as(
                Stream.fromIterable([
                  SessionReady.make({ sessionId: decodeSessionId("bot-sess") }),
                  TurnCompleted.make({ sessionId: decodeSessionId("bot-sess") }),
                ]),
              ),
            ),
          );
        }
        return Stream.unwrap(
          Effect.gen(function* () {
            if (request.prompt === "needs approval" && onApproval) {
              yield* onApproval({ toolName: "Bash", input: { cmd: "ls" } });
            }
            return Stream.fromIterable([
              SessionReady.make({ sessionId }),
              TextDelta.make({ text: `reply:${request.prompt}` }),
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

    const { r1, r2, archived, approvalOwner } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);
        yield* orch.registerBot(claudeBot);

        // Start a long-running bot turn; one-off session should run in parallel without BotBusy.
        const botTaskId = yield* orch.delegateTask({ botId: claudeBot.id, prompt: "hold bot" });

        const session = yield* orch.createChatSession({
          projectId: mainProject.id,
          title: "Scratchpad",
          target: { _tag: "Claude", model: "claude-sonnet-5-6" },
          mode: "default",
        });

        // Subscribe before sending so we never miss the ApprovalRequested event.
        const approvalFiber = yield* orch.events.pipe(
          Stream.filter((e) => e._tag === "ApprovalRequested"),
          Stream.take(1),
          Stream.runCollect,
          Effect.map((chunk) => chunk[0]),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        const t1 = yield* orch.sendToChatSession({
          chatSessionId: session.id,
          prompt: "needs approval",
        });

        const approval = yield* Fiber.join(approvalFiber);
        const owner = approval?._tag === "ApprovalRequested" ? approval.approval.owner : undefined;
        if (approval?._tag === "ApprovalRequested") {
          yield* orch.resolveApproval(approval.approval.id, "allow");
        }

        const r1 = yield* orch.waitTask(t1);
        const t2 = yield* orch.sendToChatSession({
          chatSessionId: session.id,
          prompt: "follow up",
        });
        const r2 = yield* orch.waitTask(t2);
        const archived = yield* orch.archiveChatSession(session.id);

        yield* Deferred.succeed(botGate, undefined);
        yield* orch.waitTask(botTaskId);

        return { r1, r2, archived, approvalOwner: owner };
      }).pipe(Effect.provide(layer)),
    );

    expect(approvalOwner?._tag).toBe("OneOff");
    expect(r1.state._tag).toBe("Done");
    expect(r2.state._tag).toBe("Done");
    expect(requests[1]?.target.sessionId).toBeUndefined();
    expect(requests[2]?.target.sessionId).toBe(decodeSessionId("one-off-sess-1"));
    expect(archived.archived).toBe(true);
  });

  it("enforces ChatSessionBusy, ChatSessionArchived, and BotBusy on resetBotSession", async () => {
    const gate = Deferred.makeUnsafe<void>();

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: () =>
        Stream.unwrap(
          Deferred.await(gate).pipe(
            Effect.as(
              Stream.fromIterable([
                SessionReady.make({ sessionId: decodeSessionId("edge-sess") }),
                TurnCompleted.make({ sessionId: decodeSessionId("edge-sess") }),
              ]),
            ),
          ),
        ),
    });

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );

    const { busySendReason, busyArchiveReason, busyResetReason, archivedSendReason } =
      await Effect.runPromise(
        Effect.gen(function* () {
          const orch = yield* Orchestrator;
          yield* orch.registerProject(mainProject);
          yield* orch.registerBot(claudeBot);

          const session = yield* orch.createChatSession({
            projectId: mainProject.id,
            title: "Busy check",
            target: { _tag: "Claude", model: "claude-sonnet-5-6" },
            mode: "default",
          });

          const t1 = yield* orch.sendToChatSession({
            chatSessionId: session.id,
            prompt: "first",
          });
          const botTask = yield* orch.delegateTask({
            botId: claudeBot.id,
            prompt: "bot working",
          });

          const busySendReason = yield* orch
            .sendToChatSession({ chatSessionId: session.id, prompt: "second" })
            .pipe(
              Effect.flip,
              Effect.map((e) => e.reason._tag),
            );
          const busyArchiveReason = yield* orch.archiveChatSession(session.id).pipe(
            Effect.flip,
            Effect.map((e) => e.reason._tag),
          );
          const busyResetReason = yield* orch.resetBotSession(claudeBot.id).pipe(
            Effect.flip,
            Effect.map((e) => e.reason._tag),
          );

          yield* Deferred.succeed(gate, undefined);
          yield* orch.waitTask(t1);
          yield* orch.waitTask(botTask);

          yield* orch.archiveChatSession(session.id);
          const archivedSendReason = yield* orch
            .sendToChatSession({ chatSessionId: session.id, prompt: "after archive" })
            .pipe(
              Effect.flip,
              Effect.map((e) => e.reason._tag),
            );

          return { busySendReason, busyArchiveReason, busyResetReason, archivedSendReason };
        }).pipe(Effect.provide(layer)),
      );

    expect(busySendReason).toBe("ChatSessionBusy");
    expect(busyArchiveReason).toBe("ChatSessionBusy");
    expect(busyResetReason).toBe("BotBusy");
    expect(archivedSendReason).toBe("ChatSessionArchived");
  });

  it("does not overlap harness turns during slow teardown and releases lock before waitTask resolves", async () => {
    const teardownGate = Deferred.makeUnsafe<void>();
    const firstTurnCompleted = Deferred.makeUnsafe<void>();
    let liveTurns = 0;
    let maxLiveTurns = 0;

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (request) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                liveTurns += 1;
                if (liveTurns > maxLiveTurns) maxLiveTurns = liveTurns;
              }),
              () =>
                Effect.sync(() => {
                  liveTurns -= 1;
                }),
            );
            if (request.prompt === "first slow") {
              return Stream.concat(
                Stream.fromIterable([
                  SessionReady.make({ sessionId: decodeSessionId("slow-close-sess") }),
                  TurnCompleted.make({ sessionId: decodeSessionId("slow-close-sess") }),
                ]),
                Stream.fromEffect(
                  Deferred.succeed(firstTurnCompleted, undefined).pipe(
                    Effect.andThen(Deferred.await(teardownGate)),
                  ),
                ).pipe(Stream.flatMap(() => Stream.empty)),
              );
            }
            return Stream.fromIterable([
              SessionReady.make({ sessionId: decodeSessionId("slow-close-sess") }),
              TurnCompleted.make({ sessionId: decodeSessionId("slow-close-sess") }),
            ]);
          }),
        ),
    });

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );

    const archived = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);
        yield* orch.registerBot(claudeBot);
        yield* orch.registerBot(geminiBot);

        // Start a bot turn with slow teardown, queue a peer message while it's tearing down,
        // and verify the queued drain waits until the old stream's acquireRelease closes.
        const t1 = yield* orch.delegateTask({ botId: claudeBot.id, prompt: "first slow" });
        yield* Deferred.await(firstTurnCompleted);
        const queued = yield* orch.sendBotMessage({
          fromBotId: geminiBot.id,
          toBotId: claudeBot.id,
          message: "after teardown",
        });
        expect(queued._tag).toBe("Queued");

        yield* Deferred.succeed(teardownGate, undefined);
        yield* orch.waitTask(t1);

        // Also verify one-off session archive succeeds right after waitTask.
        const session = yield* orch.createChatSession({
          projectId: mainProject.id,
          title: "Slow teardown",
          target: { _tag: "Claude", model: "claude-sonnet-5-6" },
          mode: "default",
        });
        const oneOffTask = yield* orch.sendToChatSession({
          chatSessionId: session.id,
          prompt: "quick",
        });
        yield* orch.waitTask(oneOffTask);
        return yield* orch.archiveChatSession(session.id);
      }).pipe(Effect.provide(layer)),
    );

    expect(maxLiveTurns).toBe(1);
    expect(archived.archived).toBe(true);
  });

  it("wakes delegating bot with coalesced completion notices when parallel child runs finish", async () => {
    const promptsByBot: Array<{ readonly prompt: string; readonly sessionId: string | undefined }> =
      [];
    const masterGate = Deferred.makeUnsafe<void>();
    const wakeupDone = Deferred.makeUnsafe<string>();

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (request) => {
        promptsByBot.push({ prompt: request.prompt, sessionId: request.target.sessionId });
        if (request.prompt === "hold master") {
          return Stream.unwrap(
            Deferred.await(masterGate).pipe(
              Effect.as(
                Stream.fromIterable([
                  SessionReady.make({ sessionId: decodeSessionId("master-sess") }),
                  TurnCompleted.make({ sessionId: decodeSessionId("master-sess") }),
                ]),
              ),
            ),
          );
        }
        if (request.prompt.startsWith("[Bot Inbox")) {
          return Stream.unwrap(
            Deferred.succeed(wakeupDone, request.prompt).pipe(
              Effect.as(
                Stream.fromIterable([
                  SessionReady.make({ sessionId: decodeSessionId("master-sess") }),
                  TurnCompleted.make({ sessionId: decodeSessionId("master-sess") }),
                ]),
              ),
            ),
          );
        }
        return Stream.fromIterable([
          SessionReady.make({ sessionId: decodeSessionId("dev-sess") }),
          TurnCompleted.make({ sessionId: decodeSessionId("dev-sess") }),
        ]);
      },
    });

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );

    const wakeupPrompt = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);

        const master = decodeBot({
          id: "bot-master",
          projectId: mainProject.id,
          name: "@master",
          target: { _tag: "Claude", model: "claude-sonnet-5-6" },
          role: { _tag: "Own", mode: "default", sessionScope: "persistent" },
        });
        const dev1 = decodeBot({
          id: "bot-dev-1",
          projectId: mainProject.id,
          name: "@dev1",
          target: { _tag: "Claude", model: "claude-sonnet-5-6" },
          role: { _tag: "Own", mode: "auto", sessionScope: "per_task" },
        });
        const dev2 = decodeBot({
          id: "bot-dev-2",
          projectId: mainProject.id,
          name: "@dev2",
          target: { _tag: "Gemini", model: "gemini-4-neon" },
          role: { _tag: "Own", mode: "auto", sessionScope: "per_task" },
        });
        yield* orch.registerBot(master);
        yield* orch.registerBot(dev1);
        yield* orch.registerBot(dev2);

        const wt1 = yield* orch.createWorkTask(
          { projectId: mainProject.id, title: "Feature A" },
          { _tag: "User" },
        );
        const wt2 = yield* orch.createWorkTask(
          { projectId: mainProject.id, title: "Feature B" },
          { _tag: "User" },
        );

        // Master is currently mid-turn while both delegated dev runs finish.
        const masterTaskId = yield* orch.delegateTask({
          botId: master.id,
          prompt: "hold master",
        });
        const d1 = yield* orch.dispatchWorkTask(
          { workTaskId: wt1.id, botId: dev1.id },
          { _tag: "Bot", botId: master.id },
        );
        const d2 = yield* orch.dispatchWorkTask(
          { workTaskId: wt2.id, botId: dev2.id },
          { _tag: "Bot", botId: master.id },
        );
        yield* orch.waitTask(d1.taskId);
        yield* orch.waitTask(d2.taskId);

        // Release master; both completion notices should coalesce into one inbox turn.
        yield* Deferred.succeed(masterGate, undefined);
        yield* orch.waitTask(masterTaskId);
        return yield* Deferred.await(wakeupDone);
      }).pipe(Effect.provide(layer)),
    );

    expect(wakeupPrompt).toContain("[Bot Inbox — 2 updates]");
    expect(wakeupPrompt).toContain("wt-1");
    expect(wakeupPrompt).toContain("wt-2");
    expect(wakeupPrompt).toContain("@dev1");
    expect(wakeupPrompt).toContain("@dev2");
  });

  it("delivers and queues peer bot messages and enforces MaxAutoBotTurns until human input", async () => {
    const busyGate = Deferred.makeUnsafe<void>();
    const drainedPrompt = Deferred.makeUnsafe<string>();

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (request) => {
        if (request.prompt === "hold target") {
          return Stream.unwrap(
            Deferred.await(busyGate).pipe(
              Effect.as(
                Stream.fromIterable([
                  SessionReady.make({ sessionId: decodeSessionId("target-sess") }),
                  TurnCompleted.make({ sessionId: decodeSessionId("target-sess") }),
                ]),
              ),
            ),
          );
        }
        if (request.prompt.includes("first queued")) {
          return Stream.unwrap(
            Deferred.succeed(drainedPrompt, request.prompt).pipe(
              Effect.as(
                Stream.fromIterable([
                  SessionReady.make({ sessionId: decodeSessionId("target-sess") }),
                  TurnCompleted.make({ sessionId: decodeSessionId("target-sess") }),
                ]),
              ),
            ),
          );
        }
        return Stream.fromIterable([
          SessionReady.make({ sessionId: decodeSessionId("peer-sess") }),
          TurnCompleted.make({ sessionId: decodeSessionId("peer-sess") }),
        ]);
      },
    });

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
      Layer.provide(Layer.succeed(MaxAutoBotTurns, 2)),
    );

    const { immediate, q1, q2, coalesced, limitReason, afterHuman } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);
        yield* orch.registerBot(claudeBot);
        yield* orch.registerBot(geminiBot);

        // Idle target: delivered immediately (auto turn #1)
        const immediate = yield* orch.sendBotMessage({
          fromBotId: claudeBot.id,
          toBotId: geminiBot.id,
          message: "Ping while idle",
        });
        if (immediate._tag === "Delivered") {
          yield* orch.waitTask(immediate.runId);
        }

        // Busy target: queued and coalesced into one turn when target finishes (auto turn #2)
        const holdId = yield* orch.delegateTask({
          botId: geminiBot.id,
          prompt: "hold target",
        });
        // Note: delegateTask above is human input, so auto-turn counter resets to 0.
        // Do one more immediate auto turn after hold completes, or queue 2 messages now:
        const q1 = yield* orch.sendBotMessage({
          fromBotId: claudeBot.id,
          toBotId: geminiBot.id,
          message: "first queued",
        });
        const q2 = yield* orch.sendBotMessage({
          fromBotId: claudeBot.id,
          toBotId: geminiBot.id,
          message: "second queued",
        });
        yield* Deferred.succeed(busyGate, undefined);
        yield* orch.waitTask(holdId);
        const coalesced = yield* Deferred.await(drainedPrompt);

        // Wait until that drained turn finishes, then send auto turn #2
        const secondAuto = yield* orch.sendBotMessage({
          fromBotId: claudeBot.id,
          toBotId: geminiBot.id,
          message: "hit limit",
        });
        if (secondAuto._tag === "Delivered") {
          yield* orch.waitTask(secondAuto.runId);
        }

        // Next peer message exceeds MaxAutoBotTurns = 2
        const limitReason = yield* orch
          .sendBotMessage({
            fromBotId: claudeBot.id,
            toBotId: geminiBot.id,
            message: "over limit",
          })
          .pipe(
            Effect.flip,
            Effect.map((e) => e.reason._tag),
          );

        // Human turn resets the counter so peer messaging works again
        const humanId = yield* orch.delegateTask({
          botId: geminiBot.id,
          prompt: "human reset",
        });
        yield* orch.waitTask(humanId);
        const afterHuman = yield* orch.sendBotMessage({
          fromBotId: claudeBot.id,
          toBotId: geminiBot.id,
          message: "works again",
        });
        if (afterHuman._tag === "Delivered") {
          yield* orch.waitTask(afterHuman.runId);
        }

        return { immediate, q1, q2, coalesced, limitReason, afterHuman };
      }).pipe(Effect.provide(layer)),
    );

    expect(immediate._tag).toBe("Delivered");
    expect(q1).toEqual({ _tag: "Queued", queueDepth: 1 });
    expect(q2).toEqual({ _tag: "Queued", queueDepth: 2 });
    expect(coalesced).toContain("first queued");
    expect(coalesced).toContain("second queued");
    expect(limitReason).toBe("AutoTurnLimitReached");
    expect(afterHuman._tag).toBe("Delivered");
  });

  it("wakes per_task delegator in its originating work-task session, caps delegation loops, and keeps cancelled bots stopped", async () => {
    const requests: Array<TurnRequest> = [];
    const builderGate = Deferred.makeUnsafe<void>();
    const childGate = Deferred.makeUnsafe<void>();
    const wakeupSeen = Deferred.makeUnsafe<TurnRequest>();

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (request) => {
        requests.push(request);
        if (request.prompt.includes("Feature X")) {
          return Stream.unwrap(
            Deferred.await(builderGate).pipe(
              Effect.as(
                Stream.fromIterable([
                  SessionReady.make({ sessionId: decodeSessionId("wt1-builder-sess") }),
                  TurnCompleted.make({ sessionId: decodeSessionId("wt1-builder-sess") }),
                ]),
              ),
            ),
          );
        }
        if (request.prompt.includes("Child for cancelled lead")) {
          return Stream.unwrap(
            Deferred.await(childGate).pipe(
              Effect.as(
                Stream.fromIterable([
                  SessionReady.make({ sessionId: decodeSessionId("child-sess") }),
                  TurnCompleted.make({ sessionId: decodeSessionId("child-sess") }),
                ]),
              ),
            ),
          );
        }
        if (request.prompt.startsWith("[Bot Inbox")) {
          return Stream.unwrap(
            Deferred.succeed(wakeupSeen, request).pipe(
              Effect.as(
                Stream.fromIterable([
                  SessionReady.make({
                    sessionId: request.target.sessionId ?? decodeSessionId("fallback-sess"),
                  }),
                  TurnCompleted.make({
                    sessionId: request.target.sessionId ?? decodeSessionId("fallback-sess"),
                  }),
                ]),
              ),
            ),
          );
        }
        return Stream.fromIterable([
          SessionReady.make({ sessionId: decodeSessionId("sub-sess") }),
          TurnCompleted.make({ sessionId: decodeSessionId("sub-sess") }),
        ]);
      },
    });

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
      Layer.provide(Layer.succeed(MaxAutoBotTurns, 2)),
    );

    const { wakeupReq, loopLimitReason, settledStatus, leadRunCountAfterCancel } =
      await Effect.runPromise(
        Effect.gen(function* () {
          const orch = yield* Orchestrator;
          yield* orch.registerProject(mainProject);
          const builder = decodeBot({
            id: "bot-builder",
            projectId: mainProject.id,
            name: "@builder",
            target: { _tag: "Claude", model: "claude-sonnet-5-6" },
            role: { _tag: "Own", mode: "auto", sessionScope: "per_task" },
          });
          const reviewer = decodeBot({
            id: "bot-rev",
            projectId: mainProject.id,
            name: "@reviewer",
            target: { _tag: "Gemini", model: "gemini-4-neon" },
            role: { _tag: "Own", mode: "plan", sessionScope: "per_run" },
          });
          yield* orch.registerBot(builder);
          yield* orch.registerBot(reviewer);

          // 1. per_task builder starts wt1, delegates wt2 to reviewer, and must wake in wt1's session.
          const wt1 = yield* orch.createWorkTask(
            { projectId: mainProject.id, title: "Feature X" },
            { _tag: "User" },
          );
          const wt2 = yield* orch.createWorkTask(
            { projectId: mainProject.id, title: "Review sub-slice" },
            { _tag: "User" },
          );
          const bRun = yield* orch.dispatchWorkTask(
            { workTaskId: wt1.id, botId: builder.id },
            { _tag: "User" },
          );
          const rRun = yield* orch.dispatchWorkTask(
            { workTaskId: wt2.id, botId: reviewer.id },
            { _tag: "Bot", botId: builder.id },
          );
          yield* orch.waitTask(rRun.taskId);
          // Even a fast child run settles wt2 instead of leaving it stuck in_progress.
          const settledStatus = (yield* orch.getWorkTask(wt2.id)).status;

          yield* Deferred.succeed(builderGate, undefined);
          yield* orch.waitTask(bRun.taskId);
          const wakeupReq = yield* Deferred.await(wakeupSeen);

          // 2. Bot-initiated dispatch respects MaxAutoBotTurns = 2 (already used 1 for rRun + 1 for wakeup).
          const wt3 = yield* orch.createWorkTask(
            { projectId: mainProject.id, title: "Loop task" },
            { _tag: "User" },
          );
          const loopLimitReason = yield* orch
            .dispatchWorkTask(
              { workTaskId: wt3.id, botId: reviewer.id },
              { _tag: "Bot", botId: builder.id },
            )
            .pipe(
              Effect.flip,
              Effect.map((e) => e.reason._tag),
            );

          // 3. Cancelling a delegator drops its pending child callbacks so it stays stopped.
          const leadRun = yield* orch.delegateTask({
            botId: builder.id,
            prompt: "Feature X", // resets budget & blocks on already-resolved gate? Use a fresh gate?
          });
          yield* orch.waitTask(leadRun);
          const wt4 = yield* orch.createWorkTask(
            { projectId: mainProject.id, title: "Child for cancelled lead" },
            { _tag: "User" },
          );
          const leadHold = yield* orch.delegateTask({
            botId: builder.id,
            prompt: "Child for cancelled lead",
          });
          const childRun = yield* orch.dispatchWorkTask(
            { workTaskId: wt4.id, botId: reviewer.id },
            { _tag: "Bot", botId: builder.id },
          );
          yield* orch.cancelTask(leadHold);
          yield* Deferred.succeed(childGate, undefined);
          yield* orch.waitTask(childRun.taskId);
          yield* Effect.yieldNow;
          const leadRunCountAfterCancel = (yield* orch.listTasks()).filter(
            (t) => t.owner._tag === "Bot" && t.owner.botId === builder.id,
          ).length;

          return { wakeupReq, loopLimitReason, settledStatus, leadRunCountAfterCancel };
        }).pipe(Effect.provide(layer)),
      );

    // Builder woke up in wt1's session (not a blank Bot session).
    expect(wakeupReq.target.sessionId).toBe(decodeSessionId("wt1-builder-sess"));
    expect(settledStatus).toBe("in_review");
    expect(loopLimitReason).toBe("AutoTurnLimitReached");
    // Builder ran: bRun (1) + wakeup (2) + leadRun (3) + leadHold (4) — NO 5th run after cancel!
    expect(leadRunCountAfterCancel).toBe(4);
  });

  it("runs a bot as its shared role says now, and keeps roles in use", async () => {
    const requests: Array<TurnRequest> = [];
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (request) => {
        requests.push(request);
        return Stream.fromIterable([
          SessionReady.make({ sessionId: decodeSessionId(`harness-${requests.length}`) }),
          TurnCompleted.make({ sessionId: decodeSessionId(`harness-${requests.length}`) }),
        ]);
      },
    });
    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);
        const reviewer = (yield* orch.listRoles()).find((r) => r.id === "reviewer");
        if (reviewer === undefined) return yield* Effect.die("no reviewer role");
        const bot = decodeBot({
          id: "bot-reviewer",
          projectId: mainProject.id,
          name: "@reviewer",
          target: { _tag: "Claude", model: "claude-sonnet-5-6" },
          role: { _tag: "Shared", roleId: reviewer.id },
        });
        yield* orch.registerBot(bot);
        yield* orch.waitTask(yield* orch.delegateTask({ botId: bot.id, prompt: "Look" }));
        // Editing the role changes how the bot runs from its next run
        yield* orch.updateRole({ ...reviewer, mode: "default", systemPrompt: "New rules." });
        yield* orch.waitTask(yield* orch.delegateTask({ botId: bot.id, prompt: "Again" }));

        // A bot that keeps its session gets the change too, in that same session
        const lead = (yield* orch.listRoles()).find((r) => r.id === "lead");
        if (lead === undefined) return yield* Effect.die("no lead role");
        const leadBot = decodeBot({
          ...bot,
          id: "bot-lead",
          role: { _tag: "Shared", roleId: "lead" },
        });
        yield* orch.registerBot(leadBot);
        yield* orch.waitTask(yield* orch.delegateTask({ botId: leadBot.id, prompt: "Plan" }));
        yield* orch.updateRole({ ...lead, mode: "plan", systemPrompt: "Only plan." });
        yield* orch.waitTask(yield* orch.delegateTask({ botId: leadBot.id, prompt: "Plan more" }));
        // Writing straight into the bot's session follows the role too
        const leadSession = (yield* orch.listChatSessions()).find(
          (cs) => cs.owner._tag === "Bot" && cs.owner.botId === leadBot.id && !cs.archived,
        );
        if (leadSession === undefined) return yield* Effect.die("no lead session");
        yield* orch.updateRole({ ...lead, mode: "default", systemPrompt: "Chat freely." });
        yield* orch.waitTask(
          yield* orch.sendToChatSession({ chatSessionId: leadSession.id, prompt: "Hi" }),
        );
        // Turning the role fresh-every-run doesn't throw away a session it kept
        yield* orch.updateRole({ ...lead, mode: "default", sessionScope: "per_run" });
        yield* orch.waitTask(
          yield* orch.sendToChatSession({ chatSessionId: leadSession.id, prompt: "Still here?" }),
        );
        const keptLeadSession = yield* orch.getChatSession(leadSession.id);

        const inUse = yield* Effect.exit(orch.removeRole(reviewer.id));
        const unknownRole = yield* Effect.exit(
          orch.registerBot(
            decodeBot({ ...bot, id: "bot-lost", role: { _tag: "Shared", roleId: "nope" } }),
          ),
        );
        const made = yield* orch.createRole({
          ...reviewer,
          name: "Docs writer",
          shortName: "Docs",
          botName: "@docs",
        });
        const afterCreate = (yield* orch.listRoles()).map((r) => r.id);
        yield* orch.removeRole(made.id);
        const afterRemove = (yield* orch.listRoles()).map((r) => r.id);
        return { inUse, unknownRole, made, afterCreate, afterRemove, keptLeadSession };
      }).pipe(Effect.provide(layer)),
    );

    expect(requests.map((r) => [r.mode, r.systemPrompt])).toEqual([
      ["plan", expect.stringContaining("read-only")],
      ["default", "New rules."],
      ["default", expect.stringContaining("technical lead")],
      ["plan", "Only plan."],
      ["default", "Chat freely."],
      ["default", expect.stringContaining("technical lead")],
    ]);
    expect(outcome.keptLeadSession.archived).toBe(false);
    // The lead's second run resumed its first session
    expect(requests[3]?.target.sessionId).toBe("harness-3");
    const reasonOf = (exit: Exit.Exit<unknown, { readonly reason: { readonly _tag: string } }>) =>
      Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
        ? exit.cause.reasons[0].error.reason
        : undefined;
    expect(reasonOf(outcome.inUse)).toMatchObject({ _tag: "RoleInUse", botIds: ["bot-reviewer"] });
    expect(reasonOf(outcome.unknownRole)).toMatchObject({ _tag: "RoleNotFound", roleId: "nope" });
    expect(outcome.made.id).toBe("role-1");
    expect(outcome.afterCreate).toContain("role-1");
    expect(outcome.afterRemove).not.toContain("role-1");
  });

  it("renames, re-models and deletes bots and one-off chats", async () => {
    const requests: Array<TurnRequest> = [];
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (request) => {
        requests.push(request);
        return Stream.fromIterable([
          SessionReady.make({ sessionId: decodeSessionId(`harness-${requests.length}`) }),
          TurnCompleted.make({ sessionId: decodeSessionId(`harness-${requests.length}`) }),
        ]);
      },
    });
    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(fakeAdapter),
    );
    const reasonOf = (exit: Exit.Exit<unknown, { readonly reason: { readonly _tag: string } }>) =>
      Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
        ? exit.cause.reasons[0].error.reason._tag
        : undefined;
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(mainProject);
        const lead = decodeBot({
          id: "bot-lead",
          projectId: mainProject.id,
          name: "@lead",
          target: { _tag: "Claude", model: "claude-sonnet-5-6" },
          role: { _tag: "Own", mode: "default", sessionScope: "persistent" },
        });
        yield* orch.registerBot(lead);
        yield* orch.waitTask(yield* orch.delegateTask({ botId: lead.id, prompt: "One" }));

        // Another model on the same harness keeps the conversation
        const renamed = yield* orch.updateBot({
          botId: lead.id,
          name: decodeNonBlank("@boss"),
          target: { _tag: "Claude", model: "claude-opus-5-6" },
        });
        yield* orch.waitTask(yield* orch.delegateTask({ botId: lead.id, prompt: "Two" }));
        // Another harness starts afresh
        yield* orch.updateBot({
          botId: lead.id,
          name: renamed.name,
          target: { _tag: "Gemini", model: "gemini-helium" },
        });
        yield* orch.waitTask(yield* orch.delegateTask({ botId: lead.id, prompt: "Three" }));

        const botSession = (yield* orch.listChatSessions()).find(
          (cs) => cs.owner._tag === "Bot" && cs.owner.botId === lead.id,
        );
        if (Predicate.isUndefined(botSession)) return yield* Effect.die("no bot session");
        const notOneOff = yield* Effect.exit(
          orch.updateChatSession({
            chatSessionId: botSession.id,
            title: decodeNonBlank("Nope"),
            target: botSession.target,
          }),
        );

        const workTask = yield* orch.createWorkTask(
          { projectId: mainProject.id, title: decodeNonBlank("Ship it") },
          { _tag: "User" },
        );
        const dispatched = yield* orch.dispatchWorkTask(
          { workTaskId: workTask.id, botId: lead.id },
          { _tag: "User" },
        );
        yield* orch.waitTask(dispatched.taskId);
        yield* orch.removeBot(lead.id);
        const botsAfter = (yield* orch.listBots()).map((b) => b.id);
        const sessionsAfter = (yield* orch.listChatSessions()).filter(
          (cs) => cs.owner._tag !== "OneOff",
        );
        const runsAfter = yield* orch.listTasks();
        const releasedTask = yield* orch.getWorkTask(workTask.id);

        const chat = yield* orch.createChatSession({
          projectId: mainProject.id,
          title: decodeNonBlank("Scratch"),
          target: { _tag: "Claude", model: "claude-sonnet-5-6" },
          mode: "default",
        });
        yield* orch.waitTask(
          yield* orch.sendToChatSession({ chatSessionId: chat.id, prompt: decodeNonBlank("Hi") }),
        );
        const editedChat = yield* orch.updateChatSession({
          chatSessionId: chat.id,
          title: decodeNonBlank("Renamed"),
          target: { _tag: "Claude", model: "claude-opus-5-6" },
        });
        yield* orch.deleteChatSession(chat.id);
        const deletedChat = yield* Effect.exit(orch.getChatSession(chat.id));
        const chatRunsAfter = (yield* orch.listTasks()).filter(
          (t) => t.owner.chatSessionId === chat.id,
        );
        return {
          renamed,
          notOneOff,
          botsAfter,
          sessionsAfter,
          runsAfter,
          releasedTask,
          editedChat,
          deletedChat,
          chatRunsAfter,
        };
      }).pipe(Effect.provide(layer)),
    );

    expect(outcome.renamed.name).toBe("@boss");
    expect(
      requests.slice(0, 3).map((r) => [r.target._tag, r.target.model, r.target.sessionId]),
    ).toEqual([
      ["Claude", "claude-sonnet-5-6", undefined],
      ["Claude", "claude-opus-5-6", "harness-1"],
      ["Gemini", "gemini-helium", undefined],
    ]);
    expect(reasonOf(outcome.notOneOff)).toBe("ChatSessionNotOneOff");
    expect(outcome.botsAfter).not.toContain("bot-lead");
    expect(outcome.sessionsAfter).toEqual([]);
    expect(outcome.runsAfter).toEqual([]);
    expect(outcome.releasedTask.assignedBotId).toBeUndefined();
    expect(outcome.releasedTask.activity.at(-1)).toMatchObject({
      _tag: "Note",
      text: expect.stringContaining("@boss was deleted"),
    });
    expect(outcome.editedChat.owner).toEqual({ _tag: "OneOff", title: "Renamed" });
    // Same harness: the chat keeps its conversation
    expect(outcome.editedChat.target).toEqual({
      _tag: "Claude",
      model: "claude-opus-5-6",
      sessionId: "harness-5",
    });
    expect(reasonOf(outcome.deletedChat)).toBe("ChatSessionNotFound");
    expect(outcome.chatRunsAfter).toEqual([]);
  });
});
