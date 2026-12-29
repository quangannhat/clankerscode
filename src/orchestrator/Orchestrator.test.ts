import {
  mainProject,
  makeBot,
  claudeBot,
  geminiBot,
  orchestratorOver,
  reply,
  after,
  refusal,
  watchRequests,
  claudeChat,
  ask,
  say,
} from "../testing/orchestrator.ts";
import { describe, expect, it } from "vitest";
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Queue,
  Schema,
  type Scope,
  Stream,
  References,
} from "effect";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import {
  ClaudeModel,
  ContextCompacted,
  GeminiModel,
  HarnessError,
  RateLimitUpdated,
  SessionId,
  SessionReady,
  SubagentUpdated,
  StartupFailed,
  TextDelta,
  ToolCallId,
  ToolFailed,
  ToolStarted,
  ToolSucceeded,
  TurnCompleted,
  UsageWindow,
  type TurnRequest,
} from "../harness/schema.ts";
import {
  AlwaysAllowOffer,
  ApprovalAllow,
  ApprovalAllowAlways,
  ApprovalDeny,
  ApprovalPrompt,
  ClaudeAcceptEditsGrant,
  PlanApprove,
  PlanFinishReadOnly,
  PlanPrompt,
  QuestionAnswer,
  QuestionAnswered,
  QuestionItem,
  QuestionOption,
  QuestionPrompt,
} from "../harness/userRequests.ts";
import { MaxAutoBotTurns, MaxDelegationWait } from "./delegation.ts";
import { Orchestrator } from "./Orchestrator.ts";
import {
  ApprovalId,
  BotActor,
  BotConfig,
  BotId,
  MAX_TOOL_INPUT_CHARS,
  MAX_TOOL_RESULT_CHARS,
  TaskId,
  SystemActor,
  UserActor,
  type WorkTaskId,
} from "./schema.ts";

const decodeBotId = Schema.decodeUnknownSync(BotId);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeApprovalId = Schema.decodeUnknownSync(ApprovalId);
const decodeSessionId = Schema.decodeUnknownSync(SessionId);
const decodeToolCallId = Schema.decodeUnknownSync(ToolCallId);

describe("Orchestrator", () => {
  it("runs parallel tasks across Claude and Gemini bots and persists sessionId for resume", async () => {
    const requests: Array<TurnRequest> = [];

    const layer = orchestratorOver({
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

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

        const [t1, t2] = yield* Effect.all([
          orch.delegateTask({ botId: claudeBot.id, prompt: "Review PR" }),
          orch.delegateTask({ botId: geminiBot.id, prompt: "Write tests" }),
        ]);

        const [r1, r2] = yield* Effect.all([orch.waitTask(t1), orch.waitTask(t2)]);

        const r3 = yield* ask(claudeBot.id, "Follow up");

        return { r1, r2, r3 };
      }).pipe(Effect.provide(layer)),
    );

    expect(result.r1.state).toMatchObject({
      _tag: "Done",
      output: "[Claude] Review PR",
      sessionId: decodeSessionId("claude-sess-1"),
    });

    expect(result.r2.state).toMatchObject({
      _tag: "Done",
      output: "[Gemini] Write tests",
      sessionId: decodeSessionId("gemini-sess-1"),
    });

    expect(result.r3.state._tag).toBe("Done");
    expect(requests[0]?.cwd).toBe(mainProject.cwd);
    expect(requests[2]?.target.sessionId).toBe(decodeSessionId("claude-sess-1"));
  });

  it("bridges interactive approvals via WaitingApproval -> resolveApproval -> Done", async () => {
    const layer = orchestratorOver({
      runTurn: (request, onApproval) => {
        const sessionId = decodeSessionId("sess-appr");
        return Stream.unwrap(
          Effect.gen(function* () {
            const decision = onApproval
              ? yield* onApproval(
                  ApprovalPrompt.make({ toolName: "Edit", input: { file: "a.ts" } }),
                )
              : ApprovalDeny.make({});
            return reply(sessionId, `decision=${decision._tag}`);
          }),
        );
      },
    });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

        const approvalQueue = yield* watchRequests;

        const taskId = yield* orch.delegateTask({
          botId: claudeBot.id,
          prompt: "Apply fix",
        });

        const reqEvent = yield* Queue.take(approvalQueue);
        const waiting = yield* orch.getTask(taskId);
        expect(waiting.state._tag).toBe("WaitingApproval");
        yield* orch.resolveApproval(reqEvent.id, ApprovalAllow.make({}));

        const done = yield* orch.waitTask(taskId);
        return done;
      }).pipe(Effect.provide(layer)),
    );

    expect(result.state).toMatchObject({ _tag: "Done", output: "decision=Allow" });
  });

  it("cancels an in-flight task and transitions state to Cancelled", async () => {
    const layer = orchestratorOver({
      runTurn: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const gate = yield* Deferred.make<void>();
            yield* Deferred.await(gate);
            return Stream.empty;
          }),
        ),
    });

    const cancelled = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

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
    const layer = orchestratorOver({
      runTurn: (_request, onApproval) =>
        Stream.unwrap(
          Effect.gen(function* () {
            if (onApproval) {
              yield* onApproval(
                ApprovalPrompt.make({ toolName: "Bash", input: { command: "ls" } }),
              );
            }
            return Stream.empty;
          }),
        ),
    });

    const { cancelled, states, resolveAfterCancel } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

        const states: Array<string> = [];
        yield* orch.events.pipe(
          Stream.runForEach((e) =>
            Effect.sync(() => {
              if (e._tag === "TaskUpdated") states.push(e.task.state._tag);
            }),
          ),
          Effect.forkChild,
        );
        const approvalQueue = yield* watchRequests;

        const taskId = yield* orch.delegateTask({
          botId: claudeBot.id,
          prompt: "Wait for approval",
        });

        const reqEvent = yield* Queue.take(approvalQueue);
        yield* orch.cancelTask(taskId);
        const cancelled = yield* orch.waitTask(taskId);

        const resolveAfterCancel = yield* Effect.exit(
          orch.resolveApproval(reqEvent.id, ApprovalAllow.make({})),
        );

        return { cancelled, states, resolveAfterCancel };
      }).pipe(Effect.provide(layer)),
    );

    expect(cancelled.state._tag).toBe("Cancelled");
    expect(states).toEqual(["Running", "WaitingApproval", "Cancelled"]);
    expect(Exit.isFailure(resolveAfterCancel)).toBe(true);
  });

  it("maps HarnessError to Failed and enforces typed OrchestratorError cases", async () => {
    const layer = orchestratorOver({
      runTurn: () =>
        Stream.fail(
          new HarnessError({
            reason: new StartupFailed({ harness: "claude", message: "missing cli" }),
          }),
        ),
    });

    const { failedTask, dupExit, missingBotExit, missingTaskExit, missingApprExit } =
      await Effect.runPromise(
        Effect.gen(function* () {
          const orch = yield* Orchestrator;

          const failedTask = yield* ask(claudeBot.id, "Run");

          const dupExit = yield* Effect.exit(orch.registerBot(claudeBot));
          const missingBotExit = yield* Effect.exit(
            orch.delegateTask({ botId: decodeBotId("nope"), prompt: "Run" }),
          );
          const missingTaskExit = yield* Effect.exit(orch.getTask(decodeTaskId("nope")));
          const missingApprExit = yield* Effect.exit(
            orch.resolveApproval(decodeApprovalId("nope"), ApprovalAllow.make({})),
          );

          return { failedTask, dupExit, missingBotExit, missingTaskExit, missingApprExit };
        }).pipe(Effect.provide(layer)),
      );

    expect(failedTask.state).toMatchObject({ _tag: "Failed", error: "missing cli" });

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

    const layer = orchestratorOver({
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

    const { r1, r2 } = await Effect.runPromise(
      Effect.gen(function* () {
        const r1 = yield* ask(claudeBot.id, "Early exit");

        const r2 = yield* ask(claudeBot.id, "Defect");

        return { r1, r2 };
      }).pipe(Effect.provide(layer)),
    );

    expect(r1.state).toMatchObject({
      _tag: "Failed",
      error: expect.stringContaining("without TurnCompleted"),
      output: "partial-1",
      sessionId: earlySessionId,
    });

    expect(r2.state).toMatchObject({
      _tag: "Failed",
      error: expect.stringContaining("unexpected crash"),
      output: "partial-2",
      sessionId: defectSessionId,
    });
  });

  it("keeps terminal states immutable and preserves partial output and sessionId on Cancelled", async () => {
    const doneSessionId = decodeSessionId("sess-done-imm");
    const cancelSessionId = decodeSessionId("sess-cancel-partial");
    const cancelStarted = await Effect.runPromise(Deferred.make<void>());

    const layer = orchestratorOver({
      runTurn: (request) => {
        if (request.prompt === "Finish then fail") {
          return reply(doneSessionId, "final answer").pipe(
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

    const { doneTask, afterCancelDone, cancelledTask } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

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
    expect(cancelledTask.state).toMatchObject({
      _tag: "Cancelled",
      output: "partial-before-cancel",
      sessionId: cancelSessionId,
    });
  });

  it("publishes a run's native subagents as live activity", async () => {
    const sessionId = decodeSessionId("sess-subagent");
    const update = Schema.decodeUnknownSync(SubagentUpdated)({
      _tag: "SubagentUpdated",
      subagent: { id: "sub-1", description: "Find callers", status: "running", totalTokens: 0 },
    });
    const layer = orchestratorOver({
      runTurn: () =>
        Stream.make(SessionReady.make({ sessionId }), update, TurnCompleted.make({ sessionId })),
    });

    const { taskId, seen } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        const subFiber = yield* orch.events.pipe(
          Stream.filter((e) => e._tag === "TaskSubagentUpdated"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        const taskId = yield* orch.delegateTask({ botId: claudeBot.id, prompt: "Search" });
        return { taskId, seen: yield* Fiber.join(subFiber) };
      }).pipe(Effect.provide(layer)),
    );

    expect(seen).toEqual([{ _tag: "TaskSubagentUpdated", taskId, subagent: update.subagent }]);
  });

  it("tracks multiple concurrent approvals and returns to Running only when all resolve", async () => {
    const sessionId = decodeSessionId("sess-parallel-appr");
    const layer = orchestratorOver({
      runTurn: (_request, onApproval) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const decisions = onApproval
              ? yield* Effect.all(
                  [
                    onApproval(ApprovalPrompt.make({ toolName: "Edit", input: { file: "a.ts" } })),
                    onApproval(ApprovalPrompt.make({ toolName: "Bash", input: { command: "ls" } })),
                  ],
                  { concurrency: "unbounded" },
                )
              : [ApprovalDeny.make({}), ApprovalDeny.make({})];
            return Stream.fromIterable([
              SessionReady.make({ sessionId }),
              TextDelta.make({ text: decisions.map((d) => d._tag).join(",") }),
              TurnCompleted.make({ sessionId }),
            ]);
          }),
        ),
    });

    const { bothPendingCount, afterFirstState, finalTask } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

        const approvals = yield* watchRequests;

        const taskId = yield* orch.delegateTask({
          botId: claudeBot.id,
          prompt: "Parallel tools",
        });

        const { id: firstId } = yield* Queue.take(approvals);
        const { id: secondId } = yield* Queue.take(approvals);

        const bothWaiting = yield* orch.getTask(taskId);
        const bothPendingCount =
          bothWaiting.state._tag === "WaitingApproval" ? bothWaiting.state.approvals.length : 0;

        yield* orch.resolveApproval(firstId, ApprovalAllow.make({}));
        yield* Effect.yieldNow;
        const afterFirst = yield* orch.getTask(taskId);
        const afterFirstState = afterFirst.state;

        yield* orch.resolveApproval(secondId, ApprovalDeny.make({}));
        const finalTask = yield* orch.waitTask(taskId);

        return { bothPendingCount, afterFirstState, finalTask };
      }).pipe(Effect.provide(layer)),
    );

    expect(bothPendingCount).toBe(2);
    expect(afterFirstState._tag).toBe("WaitingApproval");
    if (afterFirstState._tag === "WaitingApproval") {
      expect(afterFirstState.approvals).toHaveLength(1);
    }
    expect(finalTask.state).toMatchObject({ _tag: "Done", output: "Allow,Deny" });
  });

  it("enforces single active turn per bot with BotBusy and releases after completion", async () => {
    const gate = await Effect.runPromise(Deferred.make<void>());
    const sessionId = decodeSessionId("sess-busy");

    const layer = orchestratorOver({
      runTurn: (request) =>
        Stream.unwrap(
          Effect.gen(function* () {
            if (request.prompt === "First") {
              yield* Deferred.await(gate);
            }
            return reply(sessionId, request.prompt);
          }),
        ),
    });

    const { busyExit, secondDone } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

        const t1 = yield* orch.delegateTask({ botId: claudeBot.id, prompt: "First" });
        const busyExit = yield* Effect.exit(
          orch.delegateTask({ botId: claudeBot.id, prompt: "Second while busy" }),
        );

        yield* Deferred.succeed(gate, undefined);
        yield* orch.waitTask(t1);

        const secondDone = yield* ask(claudeBot.id, "Second after done");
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

  it("resumes a bot's work on a task by default, or starts a fresh worker when asked", async () => {
    const requests: Array<TurnRequest> = [];
    let seq = 0;

    const layer = orchestratorOver({
      runTurn: (request) => {
        requests.push(request);
        seq += 1;
        const sessionId = request.target.sessionId ?? decodeSessionId(`harness-sess-${seq}`);
        return reply(sessionId, "ok");
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

        const fullWorkers = makeBot({
          ...claudeBot,
          id: "bot-full",
          role: { _tag: "Own", mode: "default", workerSetup: "full" },
        });
        yield* orch.registerBot(fullWorkers);

        const newTask = (title: string) =>
          orch
            .createWorkTask({ projectId: mainProject.id, title }, { _tag: "User" })
            .pipe(Effect.map((wt) => wt.id));
        const wt1 = yield* newTask("Task 1");
        const wt2 = yield* newTask("Task 2");
        const dispatch = Effect.fnUntraced(function* (
          workTaskId: WorkTaskId,
          session?: "resume" | "new",
          botId = claudeBot.id,
        ) {
          const input = Predicate.isUndefined(session)
            ? { workTaskId, botId }
            : { workTaskId, botId, session };
          const { taskId } = yield* orch.dispatchWorkTask(input, { _tag: "User" });
          yield* orch.waitTask(taskId);
        });

        yield* ask(claudeBot.id, "Chat");
        yield* dispatch(wt1); // 1: the bot's own conversation
        yield* dispatch(wt1, "new"); // 2: a fresh worker
        yield* dispatch(wt1); // 3: back to that worker
        yield* dispatch(wt2, "resume"); // 4: no worker on this task, so its own conversation
        yield* dispatch(wt1, "new"); // 5: another fresh worker
        yield* dispatch(wt1); // 6: the latest worker
        yield* orch.resetBotSession(claudeBot.id);
        yield* dispatch(wt1); // 7: everything was reset
        yield* dispatch(wt2, "new", fullWorkers.id); // 8: its role asks for full workers
      }).pipe(Effect.provide(layer)),
    );

    expect(requests.map((r) => r.target.sessionId ?? "fresh")).toEqual([
      "fresh",
      "harness-sess-1",
      "fresh",
      "harness-sess-3",
      "harness-sess-1",
      "fresh",
      "harness-sess-6",
      "fresh",
      "fresh",
    ]);
    expect(requests.map((r) => r.setup)).toEqual([
      "full",
      "full",
      "slim",
      "slim",
      "full",
      "slim",
      "slim",
      "full",
      "full",
    ]);
  });

  it("supports one-off chat sessions with resume, approvals, and parallel execution", async () => {
    const requests: Array<TurnRequest> = [];
    const botGate = Deferred.makeUnsafe<void>();

    const layer = orchestratorOver({
      runTurn: (request, onApproval) => {
        requests.push(request);
        const sessionId = request.target.sessionId ?? decodeSessionId("one-off-sess-1");
        if (request.prompt === "hold bot") {
          return after(Deferred.await(botGate), reply("bot-sess"));
        }
        return Stream.unwrap(
          Effect.gen(function* () {
            if (request.prompt === "needs approval" && onApproval) {
              yield* onApproval(ApprovalPrompt.make({ toolName: "Bash", input: { cmd: "ls" } }));
            }
            return reply(sessionId, `reply:${request.prompt}`);
          }),
        );
      },
    });

    const { r1, r2, archived, approvalOwner } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

        // Start a long-running bot turn; one-off session should run in parallel without BotBusy.
        const botTaskId = yield* orch.delegateTask({ botId: claudeBot.id, prompt: "hold bot" });

        const session = yield* orch.createChatSession(claudeChat("Scratchpad"));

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
          yield* orch.resolveApproval(approval.approval.id, ApprovalAllow.make({}));
        }

        const r1 = yield* orch.waitTask(t1);
        const r2 = yield* say(session.id, "follow up");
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

    const layer = orchestratorOver({
      runTurn: () => after(Deferred.await(gate), reply("edge-sess")),
    });

    const { busySendReason, busyArchiveReason, busyResetReason, archivedSendReason } =
      await Effect.runPromise(
        Effect.gen(function* () {
          const orch = yield* Orchestrator;

          const session = yield* orch.createChatSession(claudeChat("Busy check"));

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
            .pipe(refusal);
          const busyArchiveReason = yield* orch.archiveChatSession(session.id).pipe(refusal);
          const busyResetReason = yield* orch.resetBotSession(claudeBot.id).pipe(refusal);

          yield* Deferred.succeed(gate, undefined);
          yield* orch.waitTask(t1);
          yield* orch.waitTask(botTask);

          yield* orch.archiveChatSession(session.id);
          const archivedSendReason = yield* orch
            .sendToChatSession({ chatSessionId: session.id, prompt: "after archive" })
            .pipe(refusal);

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

    const layer = orchestratorOver({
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
                reply("slow-close-sess"),
                Stream.fromEffect(
                  Deferred.succeed(firstTurnCompleted, undefined).pipe(
                    Effect.andThen(Deferred.await(teardownGate)),
                  ),
                ).pipe(Stream.flatMap(() => Stream.empty)),
              );
            }
            return reply("slow-close-sess");
          }),
        ),
    });

    const archived = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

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
        const session = yield* orch.createChatSession(claudeChat("Slow teardown"));
        yield* say(session.id, "quick");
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

    const layer = orchestratorOver({
      runTurn: (request) => {
        promptsByBot.push({ prompt: request.prompt, sessionId: request.target.sessionId });
        if (request.prompt === "hold master") {
          return after(Deferred.await(masterGate), reply("master-sess"));
        }
        if (request.prompt.startsWith("[Bot Inbox")) {
          return after(Deferred.succeed(wakeupDone, request.prompt), reply("master-sess"));
        }
        return reply("dev-sess");
      },
    });

    const wakeupPrompt = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

        const master = makeBot({
          id: "bot-master",
        });
        const dev1 = makeBot({
          id: "bot-dev-1",
          name: "@dev1",
          role: { _tag: "Own", mode: "auto", workerSetup: "slim" },
        });
        const dev2 = makeBot({
          id: "bot-dev-2",
          name: "@dev2",
          target: { _tag: "Gemini", model: GeminiModel.make("gemini-4-neon") },
          role: { _tag: "Own", mode: "auto", workerSetup: "slim" },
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

    const layer = orchestratorOver({
      runTurn: (request) => {
        if (request.prompt === "hold target") {
          return after(Deferred.await(busyGate), reply("target-sess"));
        }
        if (request.prompt.includes("first queued")) {
          return after(Deferred.succeed(drainedPrompt, request.prompt), reply("target-sess"));
        }
        return reply("peer-sess");
      },
    }).pipe(Layer.provide(Layer.succeed(MaxAutoBotTurns, 2)));

    const { immediate, q1, q2, coalesced, limitReason, afterHuman } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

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
          .pipe(refusal);

        // Human turn resets the counter so peer messaging works again
        yield* ask(geminiBot.id, "human reset");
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

  it("wakes a delegating worker in its own session, caps delegation loops, and keeps cancelled bots stopped", async () => {
    const requests: Array<TurnRequest> = [];
    const builderGate = Deferred.makeUnsafe<void>();
    const childGate = Deferred.makeUnsafe<void>();
    const wakeupSeen = Deferred.makeUnsafe<TurnRequest>();

    const layer = orchestratorOver({
      runTurn: (request) => {
        requests.push(request);
        if (request.prompt.includes("Feature X")) {
          return after(Deferred.await(builderGate), reply("wt1-builder-sess"));
        }
        if (request.prompt.includes("Child for cancelled lead")) {
          return after(Deferred.await(childGate), reply("child-sess"));
        }
        if (request.prompt.startsWith("[Bot Inbox")) {
          return after(
            Deferred.succeed(wakeupSeen, request),
            reply(request.target.sessionId ?? decodeSessionId("fallback-sess")),
          );
        }
        return reply("sub-sess");
      },
    }).pipe(Layer.provide(Layer.succeed(MaxAutoBotTurns, 2)));

    const { wakeupReq, loopLimitReason, settledStatus, leadRunCountAfterCancel } =
      await Effect.runPromise(
        Effect.gen(function* () {
          const orch = yield* Orchestrator;
          const builder = makeBot({
            id: "bot-builder",
            role: { _tag: "Own", mode: "auto", workerSetup: "slim" },
          });
          const reviewer = makeBot({
            id: "bot-rev",
            name: "@reviewer",
            target: { _tag: "Gemini", model: GeminiModel.make("gemini-4-neon") },
            role: { _tag: "Own", mode: "plan", workerSetup: "slim" },
          });
          yield* orch.registerBot(builder);
          yield* orch.registerBot(reviewer);

          // 1. A fresh builder worker starts wt1, delegates wt2 to reviewer, and must wake in wt1's session.
          const wt1 = yield* orch.createWorkTask(
            { projectId: mainProject.id, title: "Feature X" },
            { _tag: "User" },
          );
          const wt2 = yield* orch.createWorkTask(
            { projectId: mainProject.id, title: "Review sub-slice" },
            { _tag: "User" },
          );
          const bRun = yield* orch.dispatchWorkTask(
            { workTaskId: wt1.id, botId: builder.id, session: "new" },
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
            .pipe(refusal);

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
    const layer = orchestratorOver({
      runTurn: (request) => {
        requests.push(request);
        return Stream.fromIterable([
          SessionReady.make({ sessionId: decodeSessionId(`harness-${requests.length}`) }),
          TurnCompleted.make({ sessionId: decodeSessionId(`harness-${requests.length}`) }),
        ]);
      },
    });
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        const reviewer = (yield* orch.listRoles()).find((r) => r.id === "reviewer");
        if (reviewer === undefined) return yield* Effect.die("no reviewer role");
        const bot = makeBot({
          id: "bot-reviewer",
          role: { _tag: "Shared", roleId: reviewer.id },
        });
        yield* orch.registerBot(bot);
        yield* ask(bot.id, "Look");
        // Editing the role changes how the bot runs from its next run
        yield* orch.updateRole({ ...reviewer, mode: "default", systemPrompt: "New rules." });
        yield* ask(bot.id, "Again");

        // A bot that keeps its session gets the change too, in that same session
        const lead = (yield* orch.listRoles()).find((r) => r.id === "lead");
        if (lead === undefined) return yield* Effect.die("no lead role");
        const leadBot = makeBot({
          ...bot,
          id: "bot-lead",
          role: { _tag: "Shared", roleId: "lead" },
        });
        yield* orch.registerBot(leadBot);
        yield* ask(leadBot.id, "Plan");
        yield* orch.updateRole({ ...lead, mode: "plan", systemPrompt: "Only plan." });
        yield* ask(leadBot.id, "Plan more");
        // Writing straight into the bot's session follows the role too
        const leadSession = (yield* orch.listChatSessions()).find(
          (cs) => cs.owner._tag === "Bot" && cs.owner.botId === leadBot.id && !cs.archived,
        );
        if (leadSession === undefined) return yield* Effect.die("no lead session");
        yield* orch.updateRole({ ...lead, mode: "default", systemPrompt: "Chat freely." });
        yield* say(leadSession.id, "Hi");
        const keptLeadSession = yield* orch.getChatSession(leadSession.id);

        const inUse = yield* Effect.exit(orch.removeRole(reviewer.id));
        const unknownRole = yield* Effect.exit(
          orch.registerBot(
            makeBot({ ...bot, id: "bot-lost", role: { _tag: "Shared", roleId: "nope" } }),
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
    const layer = orchestratorOver({
      runTurn: (request) => {
        requests.push(request);
        return Stream.fromIterable([
          SessionReady.make({ sessionId: decodeSessionId(`harness-${requests.length}`) }),
          TurnCompleted.make({ sessionId: decodeSessionId(`harness-${requests.length}`) }),
        ]);
      },
    });
    const reasonOf = (exit: Exit.Exit<unknown, { readonly reason: { readonly _tag: string } }>) =>
      Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
        ? exit.cause.reasons[0].error.reason._tag
        : undefined;
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        const lead = makeBot({
          id: "bot-lead",
        });
        yield* orch.registerBot(lead);
        yield* ask(lead.id, "One");

        // Another model on the same harness keeps the conversation
        const renamed = yield* orch.updateBot({
          botId: lead.id,
          name: "@boss",
          target: { _tag: "Claude", model: ClaudeModel.make("claude-opus-5-6") },
        });
        yield* ask(lead.id, "Two");
        // Another harness starts afresh
        yield* orch.updateBot({
          botId: lead.id,
          name: renamed.name,
          target: { _tag: "Gemini", model: GeminiModel.make("gemini-helium") },
        });
        yield* ask(lead.id, "Three");

        const botSession = (yield* orch.listChatSessions()).find(
          (cs) => cs.owner._tag === "Bot" && cs.owner.botId === lead.id,
        );
        if (Predicate.isUndefined(botSession)) return yield* Effect.die("no bot session");
        const notOneOff = yield* Effect.exit(
          orch.updateChatSession({
            chatSessionId: botSession.id,
            title: "Nope",
            target: botSession.target,
          }),
        );

        const workTask = yield* orch.createWorkTask(
          { projectId: mainProject.id, title: "Ship it" },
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

        const chat = yield* orch.createChatSession(claudeChat("Scratch"));
        yield* say(chat.id, "Hi");
        const editedChat = yield* orch.updateChatSession({
          chatSessionId: chat.id,
          title: "Renamed",
          target: { _tag: "Claude", model: ClaudeModel.make("claude-opus-5-6") },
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
      model: ClaudeModel.make("claude-opus-5-6"),
      sessionId: "harness-5",
    });
    expect(reasonOf(outcome.deletedChat)).toBe("ChatSessionNotFound");
    expect(outcome.chatRunsAfter).toEqual([]);
  });
});

it("keeps every change when several land on one work task at once", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const orch = yield* Orchestrator;
      const { id } = yield* orch.createWorkTask(
        { projectId: mainProject.id, title: "Busy" },
        UserActor.make({}),
      );
      const notes = ["one", "two", "three"];
      yield* Effect.forEach(
        notes,
        (note) => orch.updateWorkTask({ id, note }, SystemActor.make({})),
        { concurrency: "unbounded" },
      );
      const { activity } = yield* orch.getWorkTask(id);
      expect(activity.flatMap((a) => (a._tag === "Note" ? [a.text] : []))).toEqual(notes);
    }).pipe(
      Effect.provide(orchestratorOver({ runTurn: () => Stream.empty })),
      // Lets another fiber run after every single step.
      Effect.provideService(References.MaxOpsBeforeYield, 1),
    ),
  ));

describe("delegateAndWait", () => {
  const sessionId = decodeSessionId("harness-1");
  const lead = claudeBot;
  const worker = geminiBot;

  /** @lead holds its turn open; the worker answers once `workerGate` opens. */
  const setup = Effect.fnUntraced(function* (options?: { readonly wait?: Duration.Input }) {
    const leadPrompts = yield* Queue.unbounded<string>();
    const leadGate = yield* Deferred.make<void>();
    const workerGate = yield* Deferred.make<void>();
    const adapter = HarnessAdapter.of({
      runTurn: (request) => {
        const isWorker = request.target._tag === "Gemini";
        const callId = decodeToolCallId("call-1");
        return Stream.fromEffectDrain(
          isWorker ? Effect.void : Queue.offer(leadPrompts, request.prompt),
        ).pipe(
          Stream.concat(Stream.make(SessionReady.make({ sessionId }))),
          Stream.concat(
            isWorker
              ? Stream.make(
                  TextDelta.make({ text: "Looking around." }),
                  ToolStarted.make({ toolCallId: callId, name: "Read", input: {} }),
                  ToolSucceeded.make({ toolCallId: callId }),
                  TextDelta.make({ text: "\n\n" }),
                  TextDelta.make({ text: "The bug is " }),
                  TextDelta.make({ text: "on line 7." }),
                )
              : Stream.empty,
          ),
          Stream.concat(Stream.fromEffectDrain(Deferred.await(isWorker ? workerGate : leadGate))),
          Stream.concat(Stream.make(TurnCompleted.make({ sessionId }))),
        );
      },
    });
    const ctx = yield* Layer.build(
      orchestratorOver(adapter).pipe(
        Layer.provide(
          Layer.succeed(MaxDelegationWait, Duration.fromInputUnsafe(options?.wait ?? "10 seconds")),
        ),
      ),
    );
    const orch = Context.get(ctx, Orchestrator);
    const task = yield* orch.createWorkTask(
      { projectId: mainProject.id, title: "Find the bug" },
      { _tag: "User" },
    );
    const leadRun = yield* orch.delegateTask({ botId: lead.id, prompt: "Go" });
    yield* Queue.take(leadPrompts);
    const input = { workTaskId: task.id, botId: worker.id };
    return { orch, task, input, leadRun, leadPrompts, leadGate, workerGate };
  });

  /** Delegates in the background, once the worker's run is recorded on the task. */
  const startWaiting = Effect.fnUntraced(function* (s: Effect.Success<ReturnType<typeof setup>>) {
    const waiting = yield* Effect.forkChild(s.orch.delegateAndWait(s.input, lead.id));
    yield* s.orch
      .getWorkTask(s.task.id)
      .pipe(
        Effect.delay("1 millis"),
        Effect.repeat({ until: (task) => task.status === "in_progress" }),
      );
    return waiting;
  });

  /** Ends the lead's turn, then returns the next prompt it gets, if one comes soon. */
  const nextLeadPrompt = Effect.fnUntraced(function* (s: Effect.Success<ReturnType<typeof setup>>) {
    yield* Deferred.succeed(s.leadGate, undefined);
    return yield* Queue.take(s.leadPrompts).pipe(Effect.timeoutOption("100 millis"));
  });

  const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Effect.scoped(effect));

  it("returns the worker's final answer, saves it as the report, and skips the inbox", () =>
    run(
      Effect.gen(function* () {
        const s = yield* setup();
        const waiting = yield* startWaiting(s);
        yield* Deferred.succeed(s.workerGate, undefined);
        const reply = yield* Fiber.join(waiting);
        expect(reply).toMatchObject({
          _tag: "Finished",
          outcome: "Done",
          summary: "[in_review] The bug is on line 7.",
          workTask: { status: "in_review", details: "The bug is on line 7." },
        });
        expect(Option.isNone(yield* nextLeadPrompt(s))).toBe(true);
      }),
    ));

  it("keeps a report the worker wrote itself", () =>
    run(
      Effect.gen(function* () {
        const s = yield* setup();
        const waiting = yield* startWaiting(s);
        yield* s.orch.updateWorkTask(
          { id: s.task.id, status: "done", details: "Long report" },
          { _tag: "Bot", botId: worker.id },
        );
        yield* Deferred.succeed(s.workerGate, undefined);
        const reply = yield* Fiber.join(waiting);
        expect(reply).toMatchObject({
          summary: "[done] The bug is on line 7.",
          workTask: { status: "done", details: "Long report" },
        });
      }),
    ));

  it("still saves the answer when the worker wrote a report on some other task", () =>
    run(
      Effect.gen(function* () {
        const s = yield* setup();
        const other = yield* s.orch.createWorkTask(
          { projectId: mainProject.id, title: "Other" },
          { _tag: "User" },
        );
        const waiting = yield* startWaiting(s);
        yield* s.orch.updateWorkTask(
          { id: other.id, details: "Unrelated" },
          { _tag: "Bot", botId: worker.id },
        );
        yield* Deferred.succeed(s.workerGate, undefined);
        expect((yield* Fiber.join(waiting)).workTask.details).toBe("The bug is on line 7.");
      }),
    ));

  it("tells the waiting lead when the worker is cancelled", () =>
    run(
      Effect.gen(function* () {
        const s = yield* setup();
        const waiting = yield* startWaiting(s);
        const workerRun = (yield* s.orch.listTasks()).find((t) => t.id !== s.leadRun);
        if (Predicate.isNotUndefined(workerRun)) yield* s.orch.cancelTask(workerRun.id);
        expect(yield* Fiber.join(waiting)).toMatchObject({
          _tag: "Finished",
          outcome: "Cancelled",
          workTask: { status: "blocked" },
        });
      }),
    ));

  it("hands the result to the inbox, once, when the worker outlasts the wait", () =>
    run(
      Effect.gen(function* () {
        const s = yield* setup({ wait: "20 millis" });
        const reply = yield* s.orch.delegateAndWait(s.input, lead.id);
        expect(reply._tag).toBe("StillRunning");
        yield* Deferred.succeed(s.workerGate, undefined);
        const woken = yield* nextLeadPrompt(s);
        expect(Option.getOrElse(woken, () => "")).toContain("The bug is on line 7.");
        const again = yield* Queue.take(s.leadPrompts).pipe(Effect.timeoutOption("100 millis"));
        expect(Option.isNone(again)).toBe(true);
      }),
    ));

  it("hands the result to the inbox when the wait is cut off, unless the lead was cancelled", () =>
    run(
      Effect.gen(function* () {
        for (const cancelled of [false, true]) {
          const s = yield* setup();
          const waiting = yield* startWaiting(s);
          if (cancelled) yield* s.orch.cancelTask(s.leadRun);
          yield* Fiber.interrupt(waiting);
          yield* Deferred.succeed(s.workerGate, undefined);
          expect(Option.isSome(yield* nextLeadPrompt(s))).toBe(!cancelled);
          const settled = yield* s.orch.getWorkTask(s.task.id);
          expect(settled.details).toBe("The bug is on line 7.");
        }
      }),
    ));
});

describe("bot notes", () => {
  it("reach each conversation once, survive a reset, and never overwrite someone else's edit", async () => {
    const prompts: Array<string> = [];
    const gate = Deferred.makeUnsafe<void>();
    const holding = Deferred.makeUnsafe<void>();
    const layer = orchestratorOver({
      runTurn: (request) => {
        prompts.push(request.prompt);
        const sessionId = request.target.sessionId ?? decodeSessionId(`h-${prompts.length}`);
        return Stream.make(SessionReady.make({ sessionId })).pipe(
          Stream.concat(
            request.prompt.endsWith("hold")
              ? Stream.fromEffectDrain(
                  Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(gate))),
                )
              : request.prompt === "compact"
                ? Stream.make(ContextCompacted.make({}))
                : request.prompt.endsWith("fail")
                  ? Stream.fail(
                      new HarnessError({
                        reason: new StartupFailed({ harness: "claude", message: "no quota" }),
                      }),
                    )
                  : Stream.empty,
          ),
          Stream.concat(Stream.make(TurnCompleted.make({ sessionId }))),
        );
      },
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        const start = (prompt: string) =>
          orch.delegateTask({ botId: claudeBot.id, prompt: prompt });
        const turn = (prompt: string) => Effect.flatMap(start(prompt), orch.waitTask);
        const userEdit = (before: string, after: string) =>
          orch.updateBot({
            botId: claudeBot.id,
            name: claudeBot.name,
            target: claudeBot.target,
            notes: { before, after },
          });

        yield* userEdit("", "Use tabs.");
        yield* turn("one");
        yield* turn("two");
        expect(prompts[0]).toContain("[Your Notes]");
        expect(prompts[0]).toContain("Use tabs.");
        expect(prompts[1]).toBe("two");

        // A user edit mid-turn wins over the bot's older copy; the bot then merges
        const held = yield* start("hold");
        yield* Deferred.await(holding);
        yield* userEdit("Use tabs.", "Use spaces.");
        const refused = yield* Effect.flip(orch.updateNotes(held, "Use tabs. Be brief."));
        expect(refused.reason).toMatchObject({ _tag: "BotNotesChanged", current: "Use spaces." });
        yield* orch.updateNotes(held, "Use spaces. Be brief.");
        expect(yield* refusal(userEdit("Use spaces.", "Mine"))).toBe("BotNotesChanged");
        yield* Deferred.succeed(gate, undefined);
        yield* orch.waitTask(held);

        // It wrote them itself, so they aren't repeated; a user's edit is announced
        yield* turn("three");
        expect(prompts.at(-1)).toBe("three");
        yield* userEdit("Use spaces. Be brief.", "Be brief.");
        yield* turn("four");
        expect(prompts.at(-1)).toContain("changed since you last saw them");

        // Sent again once compaction may have dropped them, or a turn carrying them failed
        yield* turn("compact");
        yield* turn("fail");
        yield* turn("after");
        for (const sent of prompts.slice(-2)) expect(sent).toContain("[Your Notes]");

        // Another harness starts a new conversation; another model on the same one doesn't
        const moveTo = (target: BotConfig["target"]) =>
          orch.updateBot({ botId: claudeBot.id, name: claudeBot.name, target });
        yield* moveTo({ _tag: "Claude", model: ClaudeModel.make("claude-opus-5-6") });
        yield* turn("same harness");
        expect(prompts.at(-1)).toBe("same harness");
        yield* moveTo(geminiBot.target);
        yield* turn("new harness");
        expect(prompts.at(-1)).toContain("[Your Notes]");

        yield* orch.resetBotSession(claudeBot.id);
        // A slash command must stay first, so the notes wait a turn
        yield* turn("/review");
        expect(prompts.at(-1)).toBe("/review");
        yield* turn("five");
        expect(prompts.at(-1)).toContain("[Your Notes]");
        expect(prompts.at(-1)).toContain("Be brief.");
      }).pipe(Effect.provide(layer)),
    );
  });

  it("records dispatch notes in activity, guards user status changes while a run is active, and supports accept/reopen/send-back", async () => {
    const holdGate = Deferred.makeUnsafe<void>();
    const holding = Deferred.makeUnsafe<void>();
    const prompts: Array<string> = [];
    const layer = orchestratorOver({
      runTurn: (req) => {
        prompts.push(req.prompt);
        const sessionId = req.target.sessionId ?? decodeSessionId("sess-settle");
        if (req.prompt.includes("Initial brief")) {
          return Stream.concat(
            Stream.fromEffect(
              Deferred.succeed(holding, undefined).pipe(
                Effect.andThen(Deferred.await(holdGate)),
                Effect.as(SessionReady.make({ sessionId })),
              ),
            ),
            Stream.fromIterable([
              TextDelta.make({ text: "First pass done." }),
              TurnCompleted.make({ sessionId }),
            ]),
          );
        }
        return reply(sessionId, "Fixed after feedback.");
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        const user = UserActor.make({});
        const task = yield* orch.createWorkTask(
          { projectId: mainProject.id, title: "Hold this task" },
          user,
        );

        const first = yield* orch.dispatchWorkTask(
          { workTaskId: task.id, botId: claudeBot.id, note: "Initial brief" },
          user,
        );
        yield* Deferred.await(holding);
        // Dispatch note was recorded before StatusChanged and Dispatched
        expect(first.workTask.activity.slice(-3).map((a) => a._tag)).toEqual([
          "Note",
          "StatusChanged",
          "Dispatched",
        ]);

        // While the run is active, a user cannot change the status, but the bot still can via MCP
        const busyErr = yield* Effect.flip(
          orch.updateWorkTask({ id: task.id, status: "done" }, user),
        );
        expect(busyErr.reason._tag).toBe("WorkTaskBusy");
        yield* orch.updateWorkTask(
          { id: task.id, note: "Working on it" },
          BotActor.make({ botId: claudeBot.id }),
        );

        // Let the first run finish -> settles to in_review
        yield* Deferred.succeed(holdGate, undefined);
        yield* orch.waitTask(first.taskId);
        expect((yield* orch.getWorkTask(task.id)).status).toBe("in_review");

        // Send back resumes the bot's session with the comment in instructions and in activity
        const sentBack = yield* orch.dispatchWorkTask(
          {
            workTaskId: task.id,
            botId: claudeBot.id,
            session: "resume",
            note: "Please add edge-case tests",
          },
          user,
        );
        yield* orch.waitTask(sentBack.taskId);
        const afterSendBack = yield* orch.getWorkTask(task.id);
        expect(afterSendBack.activity).toContainEqual(
          expect.objectContaining({
            _tag: "Note",
            actor: { _tag: "User" },
            text: "Please add edge-case tests",
          }),
        );
        expect(afterSendBack.status).toBe("in_review");
        expect(prompts.at(-1)).toContain("Please add edge-case tests");

        // Accept (in_review -> done), reopen (done -> todo), mark blocked, reopen (blocked -> todo)
        expect((yield* orch.updateWorkTask({ id: task.id, status: "done" }, user)).status).toBe(
          "done",
        );
        expect((yield* orch.updateWorkTask({ id: task.id, status: "todo" }, user)).status).toBe(
          "todo",
        );
        expect((yield* orch.updateWorkTask({ id: task.id, status: "blocked" }, user)).status).toBe(
          "blocked",
        );
        expect((yield* orch.updateWorkTask({ id: task.id, status: "todo" }, user)).status).toBe(
          "todo",
        );
      }).pipe(Effect.provide(layer)),
    );
  });

  it("does not record a send-back comment when dispatch fails with BotBusy", async () => {
    const busyGate = Deferred.makeUnsafe<void>();
    const busyStarted = Deferred.makeUnsafe<void>();
    const layer = orchestratorOver({
      runTurn: (req) => {
        const sessionId = decodeSessionId("sess-busy");
        if (req.prompt === "occupy bot") {
          return Stream.concat(
            Stream.fromEffect(
              Deferred.succeed(busyStarted, undefined).pipe(
                Effect.andThen(Deferred.await(busyGate)),
                Effect.as(SessionReady.make({ sessionId })),
              ),
            ),
            Stream.make(TurnCompleted.make({ sessionId })),
          );
        }
        return reply(sessionId, "done");
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        const user = UserActor.make({});
        const task = yield* orch.createWorkTask(
          { projectId: mainProject.id, title: "Review me" },
          user,
        );
        const first = yield* orch.dispatchWorkTask(
          { workTaskId: task.id, botId: claudeBot.id },
          user,
        );
        yield* orch.waitTask(first.taskId);
        const beforeBusy = yield* orch.getWorkTask(task.id);
        expect(beforeBusy.status).toBe("in_review");

        const busyRun = yield* orch.delegateTask({
          botId: claudeBot.id,
          prompt: "occupy bot",
        });
        yield* Deferred.await(busyStarted);

        const failed = yield* Effect.flip(
          orch.dispatchWorkTask(
            {
              workTaskId: task.id,
              botId: claudeBot.id,
              session: "resume",
              note: "Should not be saved",
            },
            user,
          ),
        );
        expect(failed.reason._tag).toBe("BotBusy");
        const afterFailed = yield* orch.getWorkTask(task.id);
        expect(afterFailed.status).toBe("in_review");
        expect(afterFailed.activity).toEqual(beforeBusy.activity);

        yield* Deferred.succeed(busyGate, undefined);
        yield* orch.waitTask(busyRun);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("persists ordered tool traces with clipping, interrupts unfinished tools on cancel, and removes traces on deletion", async () => {
    const cancelGate = Deferred.makeUnsafe<void>();
    const toolStarted = Deferred.makeUnsafe<void>();
    const longInput = "x".repeat(MAX_TOOL_INPUT_CHARS + 20);
    const longError = "e".repeat(MAX_TOOL_RESULT_CHARS + 20);

    const layer = orchestratorOver({
      runTurn: (req) => {
        const sessionId = decodeSessionId("sess-tools");
        if (req.prompt === "cancel mid tool") {
          return Stream.concat(
            Stream.fromIterable([
              SessionReady.make({ sessionId }),
              ToolStarted.make({
                toolCallId: decodeToolCallId("tc-done"),
                name: "Read",
                input: { path: "a.ts" },
              }),
              ToolSucceeded.make({
                toolCallId: decodeToolCallId("tc-done"),
                detail: "contents",
              }),
              ToolStarted.make({
                toolCallId: decodeToolCallId("tc-hang"),
                name: "Bash",
                input: { cmd: "sleep 60" },
              }),
              TextDelta.make({ text: "partial before cancel" }),
            ]),
            Stream.fromEffect(
              Deferred.succeed(toolStarted, undefined).pipe(
                Effect.andThen(Deferred.await(cancelGate)),
                Effect.as(TurnCompleted.make({ sessionId })),
              ),
            ),
          );
        }
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          ToolStarted.make({
            toolCallId: decodeToolCallId("tc-1"),
            name: "Write",
            input: longInput,
          }),
          ToolFailed.make({
            toolCallId: decodeToolCallId("tc-1"),
            error: longError,
          }),
          ToolStarted.make({
            toolCallId: decodeToolCallId("tc-2"),
            name: "Read",
            input: { path: "b.ts" },
          }),
          ToolSucceeded.make({
            toolCallId: decodeToolCallId("tc-2"),
          }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

        // 1. Clipped input & error, plus Succeeded without detail
        const run1 = yield* orch.delegateTask({
          botId: claudeBot.id,
          prompt: "clip me",
        });
        const done1 = yield* orch.waitTask(run1);
        expect(done1.toolCount).toBe(2);
        const trace1 = yield* orch.getTaskTrace(run1);
        expect(trace1).toEqual([
          {
            toolCallId: "tc-1",
            name: "Write",
            input: { text: longInput.slice(0, MAX_TOOL_INPUT_CHARS), clipped: true },
            outcome: {
              _tag: "Failed",
              error: { text: longError.slice(0, MAX_TOOL_RESULT_CHARS), clipped: true },
            },
          },
          {
            toolCallId: "tc-2",
            name: "Read",
            input: { text: JSON.stringify({ path: "b.ts" }, null, 2), clipped: false },
            outcome: { _tag: "Succeeded" },
          },
        ]);

        // 2. Unfinished tool call becomes Interrupted on cancel, both persisted and emitted live
        const eventsFiber = yield* orch.events.pipe(
          Stream.takeUntil((e) => e._tag === "TaskUpdated" && e.task.state._tag === "Cancelled"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        const run2 = yield* orch.delegateTask({
          botId: claudeBot.id,
          prompt: "cancel mid tool",
        });
        yield* Deferred.await(toolStarted);
        yield* orch.cancelTask(run2);
        const cancelled = yield* orch.waitTask(run2);
        const events = yield* Fiber.join(eventsFiber);

        expect(cancelled.state._tag).toBe("Cancelled");
        expect(cancelled.toolCount).toBe(2);
        expect(yield* orch.getTaskTrace(run2)).toEqual([
          {
            toolCallId: "tc-done",
            name: "Read",
            input: { text: JSON.stringify({ path: "a.ts" }, null, 2), clipped: false },
            outcome: { _tag: "Succeeded", detail: { text: "contents", clipped: false } },
          },
          {
            toolCallId: "tc-hang",
            name: "Bash",
            input: { text: JSON.stringify({ cmd: "sleep 60" }, null, 2), clipped: false },
            outcome: { _tag: "Interrupted" },
          },
        ]);
        expect(events).toContainEqual(
          expect.objectContaining({
            _tag: "TaskToolFinished",
            taskId: run2,
            toolCallId: "tc-hang",
            outcome: { _tag: "Interrupted" },
          }),
        );

        // 3. Removing the bot removes its runs and traces
        yield* orch.removeBot(claudeBot.id);
        const missing = yield* Effect.flip(orch.getTaskTrace(run1));
        expect(missing.reason._tag).toBe("TaskNotFound");
      }).pipe(Effect.provide(layer)),
    );
  });

  it("applies a bot's updated thinkingLevel from the next turn without losing sessionId, and forwards RateLimitUpdated", async () => {
    const seenTargets: Array<TurnRequest["target"]> = [];
    const layer = orchestratorOver({
      runTurn: (request) => {
        seenTargets.push(request.target);
        const sid = request.target.sessionId ?? decodeSessionId("sess-think-1");
        return Stream.fromIterable([
          SessionReady.make({ sessionId: sid }),
          RateLimitUpdated.make({
            harness: "claude",
            window: UsageWindow.make({
              id: "five_hour",
              label: "5-hour session",
              usedPercent: 85,
              resetsAt: 1800000000000,
              limitHit: false,
            }),
          }),
          TextDelta.make({ text: "done" }),
          TurnCompleted.make({ sessionId: sid }),
        ]);
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

        const rateLimitFiber = yield* orch.events.pipe(
          Stream.filter((e) => e._tag === "RateLimitObserved"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* ask(claudeBot.id, "first");
        yield* orch.updateBot({
          botId: claudeBot.id,
          name: claudeBot.name,
          target: {
            _tag: "Claude",
            model: ClaudeModel.make("claude-sonnet-5-6"),
            thinkingLevel: "xhigh",
          },
        });
        yield* ask(claudeBot.id, "second");

        const observed = yield* Fiber.join(rateLimitFiber);
        expect(observed).toHaveLength(1);
        expect(seenTargets).toEqual([
          { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
          {
            _tag: "Claude",
            model: ClaudeModel.make("claude-sonnet-5-6"),
            thinkingLevel: "xhigh",
            sessionId: "sess-think-1",
          },
        ]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("persists Always allow grants across turns, clears them on reset or harness switch, and rejects invalid AllowAlways", async () => {
    const seenRequests: Array<TurnRequest> = [];
    const sessionId = decodeSessionId("sess-grants");
    const editGrant = ClaudeAcceptEditsGrant.make({});

    const layer = orchestratorOver({
      runTurn: (request, onRequest) => {
        seenRequests.push(request);
        return Stream.unwrap(
          Effect.gen(function* () {
            if (request.prompt === "grant edits" && onRequest) {
              yield* onRequest(
                ApprovalPrompt.make({
                  toolName: "Edit",
                  input: { file_path: "a.ts" },
                  alwaysAllow: AlwaysAllowOffer.make({
                    label: "Allow auto-accept file edits for this conversation",
                    grants: [editGrant],
                  }),
                }),
              );
            } else if (request.prompt === "no always allow" && onRequest) {
              yield* onRequest(
                ApprovalPrompt.make({
                  toolName: "Bash",
                  input: { command: "rm x" },
                }),
              );
            }
            return reply(sessionId, "ok");
          }),
        );
      },
    });

    const invalidExit = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

        const queue = yield* watchRequests;

        // Turn 1: Always allow persists grant on ChatSession
        const t1 = yield* orch.delegateTask({ botId: claudeBot.id, prompt: "grant edits" });
        const ev1 = yield* Queue.take(queue);
        yield* orch.resolveApproval(ev1.id, ApprovalAllowAlways.make({}));
        yield* orch.waitTask(t1);

        // Turn 2: receives persisted grant
        yield* ask(claudeBot.id, "follow up");

        // Turn 3: approval without alwaysAllow rejects AllowAlways without dropping the pending request
        const t3 = yield* orch.delegateTask({ botId: claudeBot.id, prompt: "no always allow" });
        const ev3 = yield* Queue.take(queue);
        let badExit: Exit.Exit<void, unknown> | undefined;
        badExit = yield* Effect.exit(orch.resolveApproval(ev3.id, ApprovalAllowAlways.make({})));
        // Request is still pending and can still be resolved with Allow
        yield* orch.resolveApproval(ev3.id, ApprovalAllow.make({}));
        yield* orch.waitTask(t3);

        // Reset clears grants on the next conversation
        yield* orch.resetBotSession(claudeBot.id);
        yield* ask(claudeBot.id, "after reset");

        return badExit;
      }).pipe(Effect.provide(layer)),
    );

    expect(seenRequests[0]?.grants).toEqual([]);
    expect(seenRequests[1]?.grants).toEqual([editGrant]);
    expect(seenRequests[3]?.grants).toEqual([]);
    expect(invalidExit && Exit.isFailure(invalidExit)).toBe(true);
  });

  it("switches Own-role bot and one-off chat to default on plan approval, but keeps shared read-only roles in plan mode", async () => {
    const seenRequests: Array<TurnRequest> = [];
    const sessionId = decodeSessionId("sess-plan");

    const layer = orchestratorOver({
      runTurn: (request, onRequest) => {
        seenRequests.push(request);
        return Stream.unwrap(
          Effect.gen(function* () {
            if (request.prompt === "propose plan" && onRequest) {
              const res = yield* onRequest(
                PlanPrompt.make({
                  plan: "1. Update README",
                  canApprove: request.allowPlanApproval === true,
                }),
              );
              return reply(sessionId, `plan:${res._tag}`);
            }
            return reply(sessionId, `mode:${request.mode}`);
          }),
        );
      },
    });

    const reviewerBot = makeBot({
      id: "bot-reviewer",
      role: { _tag: "Shared", roleId: "reviewer" },
    });

    const ownPlanBot = makeBot({
      id: "bot-own-plan",
      name: "@planner",
      role: { _tag: "Own", mode: "plan", workerSetup: "slim" },
    });

    const { reviewerApproveExit, ownAfterResetMode } = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerBot(reviewerBot);
        yield* orch.registerBot(ownPlanBot);

        const queue = yield* watchRequests;

        // 1. Shared read-only role cannot approve plan
        const revTask = yield* orch.delegateTask({ botId: reviewerBot.id, prompt: "propose plan" });
        const revEv = yield* Queue.take(queue);
        let reviewerApproveExit: Exit.Exit<void, unknown> | undefined;
        expect(revEv._tag).toBe("Plan");
        if (revEv._tag === "Plan") expect(revEv.canApprove).toBe(false);
        reviewerApproveExit = yield* Effect.exit(
          orch.resolveApproval(revEv.id, PlanApprove.make({})),
        );
        yield* orch.resolveApproval(revEv.id, PlanFinishReadOnly.make({}));
        yield* orch.waitTask(revTask);
        // Next turn on reviewer stays in plan mode
        yield* ask(reviewerBot.id, "next turn");

        // 2. Bot with Own plan role can approve -> switches to default for that conversation, survives followBotRole
        const ownTask = yield* orch.delegateTask({ botId: ownPlanBot.id, prompt: "propose plan" });
        const ownEv = yield* Queue.take(queue);
        expect(ownEv._tag).toBe("Plan");
        if (ownEv._tag === "Plan") expect(ownEv.canApprove).toBe(true);
        yield* orch.resolveApproval(ownEv.id, PlanApprove.make({}));
        yield* orch.waitTask(ownTask);
        // Next turn in the SAME conversation uses default mode (never auto)
        yield* ask(ownPlanBot.id, "implement");

        // After reset, a new conversation starts in plan mode again
        yield* orch.resetBotSession(ownPlanBot.id);
        yield* ask(ownPlanBot.id, "fresh chat");
        const ownAfterResetMode = seenRequests.at(-1)?.mode;

        // 3. One-off chat in plan mode can approve -> switches to default
        const oneOff = yield* orch.createChatSession(claudeChat("Plan chat", "plan"));
        const oneOffTask = yield* orch.sendToChatSession({
          chatSessionId: oneOff.id,
          prompt: "propose plan",
        });
        const oneOffEv = yield* Queue.take(queue);
        yield* orch.resolveApproval(oneOffEv.id, PlanApprove.make({}));
        yield* orch.waitTask(oneOffTask);
        yield* say(oneOff.id, "go");

        // Another harness starts a new conversation, which the approval doesn't cover
        yield* orch.updateChatSession({
          chatSessionId: oneOff.id,
          title: "Plan chat",
          target: { _tag: "Gemini", model: GeminiModel.make("gemini-helium") },
        });
        yield* say(oneOff.id, "elsewhere");

        return { reviewerApproveExit, ownAfterResetMode };
      }).pipe(Effect.provide(layer)),
    );

    expect(reviewerApproveExit && Exit.isFailure(reviewerApproveExit)).toBe(true);
    // Requests: [rev plan, rev next, own plan, own implement, own fresh, oneOff plan, oneOff go, oneOff elsewhere]
    expect(
      seenRequests.map((r) => ({ mode: r.mode, allowPlanApproval: r.allowPlanApproval })),
    ).toEqual([
      { mode: "plan", allowPlanApproval: false },
      { mode: "plan", allowPlanApproval: false },
      { mode: "plan", allowPlanApproval: true },
      { mode: "default", allowPlanApproval: true },
      { mode: "plan", allowPlanApproval: true },
      { mode: "plan", allowPlanApproval: true },
      { mode: "default", allowPlanApproval: true },
      { mode: "plan", allowPlanApproval: true },
    ]);
    expect(ownAfterResetMode).toBe("plan");
  });

  it("supports mixed concurrent pending requests (approval + question) and instructs workers on blocked questions", async () => {
    const prompts: Array<string> = [];
    const sessionId = decodeSessionId("sess-mixed");
    const layer = orchestratorOver({
      runTurn: (request, onRequest) => {
        prompts.push(request.prompt);
        return Stream.unwrap(
          Effect.gen(function* () {
            if (request.prompt === "both" && onRequest) {
              const [a, q] = yield* Effect.all(
                [
                  onRequest(ApprovalPrompt.make({ toolName: "Edit", input: {} })),
                  onRequest(
                    QuestionPrompt.make({
                      questions: [
                        QuestionItem.make({
                          id: "q1",
                          question: "Continue?",
                          options: [QuestionOption.make({ label: "Yes" })],
                          multiSelect: false,
                          allowFreeText: false,
                        }),
                      ],
                    }),
                  ),
                ],
                { concurrency: "unbounded" },
              );
              return reply(sessionId, `${a._tag}+${q._tag}`);
            }
            return reply(sessionId, "done");
          }),
        );
      },
    });

    const done = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;

        const requested = yield* watchRequests;

        const t = yield* orch.delegateTask({ botId: claudeBot.id, prompt: "both" });
        const e1 = yield* Queue.take(requested);
        const e2 = yield* Queue.take(requested);

        const waiting = yield* orch.getTask(t);
        expect(waiting.state._tag).toBe("WaitingApproval");
        if (waiting.state._tag === "WaitingApproval") {
          expect(waiting.state.approvals.map((a) => a._tag).sort()).toEqual([
            "Approval",
            "Question",
          ]);
        }

        for (const ev of [e1, e2]) {
          if (ev._tag === "Approval") {
            yield* orch.resolveApproval(ev.id, ApprovalAllow.make({}));
          } else if (ev._tag === "Question") {
            yield* orch.resolveApproval(
              ev.id,
              QuestionAnswered.make({
                answers: [
                  QuestionAnswer.make({
                    questionId: "q1",
                    selectedLabels: ["Yes"],
                  }),
                ],
              }),
            );
          }
        }
        const finished = yield* orch.waitTask(t);

        const wt = yield* orch.createWorkTask(
          { projectId: mainProject.id, title: "Clarify spec" },
          UserActor.make({}),
        );
        const dispatched = yield* orch.dispatchWorkTask(
          { workTaskId: wt.id, botId: claudeBot.id, session: "new" },
          UserActor.make({}),
        );
        yield* orch.waitTask(dispatched.taskId);
        return finished;
      }).pipe(Effect.provide(layer)),
    );

    expect(done.state).toMatchObject({ _tag: "Done", output: "Allow+Answered" });
    const workTaskPrompt = prompts.at(-1) ?? "";
    expect(workTaskPrompt).toContain('"blocked"');
    expect(workTaskPrompt).toContain("question");
  });
});
