import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { describe, expect, it } from "vitest";
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Predicate,
  Schema,
  Scope,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import {
  ClaudeModel,
  GeminiModel,
  ContextUsage,
  ContextUsageUpdated,
  HarnessError,
  NonBlankString,
  SessionId,
  SessionReady,
  TextDelta,
  ToolCallId,
  ToolStarted,
  ToolSucceeded,
  TurnCompleted,
  TurnFailed,
  type ForkRequest,
  type TurnRequest,
} from "../harness/schema.ts";
import { Orchestrator, OrchestratorMcpUrl } from "./Orchestrator.ts";
import {
  BotConfig,
  BotId,
  BotOwnRole,
  ChatSession,
  ChatSessionId,
  OneOffSessionOwner,
  ProjectConfig,
  ProjectId,
  TaskId,
  TaskRecord,
  UserActor,
} from "./schema.ts";
import { buildForkedChatSession } from "./forking.ts";
import { OrchestratorStore } from "./Store.ts";

const project = ProjectConfig.make({
  id: ProjectId.make("proj-fork"),
  name: NonBlankString.make("clankerscode"),
  cwd: NonBlankString.make("/tmp/project-fork"),
});

const makeBot = (overrides?: Partial<BotConfig>): BotConfig =>
  BotConfig.make({
    id: BotId.make("bot-lead"),
    projectId: project.id,
    name: NonBlankString.make("@lead"),
    target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
    role: BotOwnRole.make({
      mode: "default",
      workerSetup: "slim",
      systemPrompt: NonBlankString.make("You are the lead."),
    }),
    notes: "Prefer Effect v4.",
    ...overrides,
  });

const scratchDb = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "clankerscode-fork-" });
  return path.join(dir, "state.sqlite");
});

const rawSql = <A, E>(filename: string, body: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  body.pipe(Effect.provide(SqliteClient.layer({ filename })));

const runNode = <A, E>(
  body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) => Effect.runPromise(body.pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

/**
 * Stateful in-memory harness simulator that tracks per-session message memory
 * and implements eager native forking (snapshotting history at fork time).
 */
const makeStatefulHarness = () => {
  const historyBySession = new Map<string, Array<string>>();
  const runRequests: Array<TurnRequest> = [];
  const forkRequests: Array<ForkRequest> = [];
  let seq = 0;

  const adapter: HarnessAdapter["Service"] = {
    runTurn: (req) => {
      runRequests.push(req);
      const sessionId =
        req.target.sessionId ??
        SessionId.make(`${req.target._tag.toLowerCase()}-sess-${(seq += 1)}`);
      const prior = historyBySession.get(sessionId) ?? [];
      const next = [...prior, req.prompt];
      historyBySession.set(sessionId, next);
      const toolCallId = ToolCallId.make(`tc-${sessionId}-${next.length}`);
      return Stream.fromIterable([
        SessionReady.make({ sessionId }),
        ToolStarted.make({ toolCallId, name: "Read", input: { turn: next.length } }),
        ToolSucceeded.make({ toolCallId, detail: `read:${req.prompt}` }),
        ContextUsageUpdated.make({
          usage: ContextUsage.make({ usedTokens: next.length * 1000, maxTokens: 200_000 }),
        }),
        TextDelta.make({ text: `known=[${next.join("|")}]` }),
        TurnCompleted.make({ sessionId, costUsd: 0.05 }),
      ]);
    },
    forkSession: (req) =>
      Effect.sync(() => {
        forkRequests.push(req);
        const forkedId = SessionId.make(`fork-${req.sessionId}-${(seq += 1)}`);
        historyBySession.set(forkedId, [...(historyBySession.get(req.sessionId) ?? [])]);
        return forkedId;
      }),
  };

  return { adapter, historyBySession, runRequests, forkRequests };
};

describe("Conversation forking", () => {
  it("forks a one-off chat, snapshots history and tool traces, and keeps both sides independent", async () => {
    const harness = makeStatefulHarness();
    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(Layer.succeed(HarnessAdapter, harness.adapter)),
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(project);
        const source = yield* orch.createChatSession({
          projectId: project.id,
          title: NonBlankString.make("Refactor plan"),
          target: { _tag: "Claude", model: ClaudeModel.make("claude-opus-5-6") },
          mode: "plan",
          systemPrompt: NonBlankString.make("Review only."),
        });

        const t1 = yield* orch.sendToChatSession({
          chatSessionId: source.id,
          prompt: NonBlankString.make("secret: MANGO-42"),
        });
        yield* orch.waitTask(t1);

        const forked = yield* orch.forkChatSession({ chatSessionId: source.id });

        // Source moves on BEFORE the fork's first message.
        const t2 = yield* orch.sendToChatSession({
          chatSessionId: source.id,
          prompt: NonBlankString.make("source-only: ZEBRA-99"),
        });
        const srcTurn2 = yield* orch.waitTask(t2);

        // Fork receives its own first turn.
        const f1 = yield* orch.sendToChatSession({
          chatSessionId: forked.session.id,
          prompt: NonBlankString.make("fork-only: ORCHID-77"),
        });
        const forkTurn1 = yield* orch.waitTask(f1);

        // Source receives another turn after the fork has moved on.
        const t3 = yield* orch.sendToChatSession({
          chatSessionId: source.id,
          prompt: NonBlankString.make("check source"),
        });
        const srcTurn3 = yield* orch.waitTask(t3);

        const copiedTrace = yield* orch.getTaskTrace(forked.copiedTasks[0]!.id);
        const srcTrace = yield* orch.getTaskTrace(t1);

        return {
          source,
          forked,
          t1,
          t2,
          f1,
          t3,
          srcTurn2,
          forkTurn1,
          srcTurn3,
          copiedTrace,
          srcTrace,
        };
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    // Fork inherits project, model, folder, mode, system prompt, and context usage.
    expect(outcome.forked.session.projectId).toBe(project.id);
    expect(outcome.forked.session.owner).toEqual({
      _tag: "OneOff",
      title: "Fork of Refactor plan",
    });
    expect(outcome.forked.session.target._tag).toBe("Claude");
    expect(outcome.forked.session.target.model).toBe("claude-opus-5-6");
    expect(outcome.forked.session.cwd).toBe(project.cwd);
    expect(outcome.forked.session.mode).toBe("plan");
    expect(outcome.forked.session.systemPrompt).toBe("Review only.");
    expect(outcome.forked.session.contextUsage).toEqual({ usedTokens: 1000, maxTokens: 200_000 });
    expect(outcome.forked.session.forkedFrom?._tag).toBe("OneOff");
    expect(outcome.forked.session.forkedFrom?.sourceSessionId).toBe(outcome.source.id);
    expect(outcome.forked.session.forkedFrom?.sourceName).toBe("Refactor plan");

    // Distinct harness session id.
    expect(outcome.forked.session.target.sessionId).toBeDefined();
    expect(outcome.forked.session.target.sessionId).not.toBe("claude-sess-1");

    // Copied turns do NOT consume task-N ids and do NOT double-count costUsd.
    expect(outcome.t1).toBe("task-1");
    expect(outcome.t2).toBe("task-2");
    expect(outcome.f1).toBe("task-3");
    expect(outcome.t3).toBe("task-4");
    expect(outcome.forked.copiedTasks).toHaveLength(1);
    expect(outcome.forked.copiedTasks[0]?.id).toBe(`fork-${outcome.forked.session.id}-1`);
    expect(outcome.forked.copiedTasks[0]?.inheritedFrom).toEqual({
      sourceTaskId: "task-1",
      sourceSessionId: outcome.source.id,
      sourceName: "Refactor plan",
    });
    if (outcome.forked.copiedTasks[0]?.state._tag === "Done") {
      expect(outcome.forked.copiedTasks[0].state.costUsd).toBeUndefined();
    }

    // Tool trace was copied and opens independently.
    expect(outcome.copiedTrace).toEqual(outcome.srcTrace);

    // Bidirectional independence & snapshot semantics:
    // Fork knows MANGO-42, does NOT know ZEBRA-99 (sent to source after fork).
    expect(outcome.forkTurn1.state._tag).toBe("Done");
    if (outcome.forkTurn1.state._tag === "Done") {
      expect(outcome.forkTurn1.state.output).toBe("known=[secret: MANGO-42|fork-only: ORCHID-77]");
    }
    // Source knows MANGO-42 and ZEBRA-99, does NOT know ORCHID-77.
    expect(outcome.srcTurn3.state._tag).toBe("Done");
    if (outcome.srcTurn3.state._tag === "Done") {
      expect(outcome.srcTurn3.state.output).toBe(
        "known=[secret: MANGO-42|source-only: ZEBRA-99|check source]",
      );
    }
  });

  it("forks a bot's own conversation into a plain one-off chat without bot identity, notes, or work-task settling", async () => {
    const harness = makeStatefulHarness();
    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(Layer.succeed(HarnessAdapter, harness.adapter)),
      Layer.provide(
        Layer.succeed(OrchestratorMcpUrl, NonBlankString.make("http://127.0.0.1:4321/mcp")),
      ),
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(project);
        const bot = makeBot();
        yield* orch.registerBot(bot);

        // Run a work task in the bot's own conversation (session: "resume").
        const wt = yield* orch.createWorkTask(
          { projectId: project.id, title: NonBlankString.make("Investigate bug") },
          UserActor.make({}),
        );
        const { taskId: dispatchRunId } = yield* orch.dispatchWorkTask(
          { workTaskId: wt.id, botId: bot.id, session: "resume" },
          UserActor.make({}),
        );
        yield* orch.waitTask(dispatchRunId);

        const wtBeforeFork = yield* orch.getWorkTask(wt.id);
        const sessions = yield* orch.listChatSessions();
        const botSession = sessions.find(
          (s) => s.owner._tag === "Bot" && s.owner.botId === bot.id,
        )!;

        // Fork the bot's own conversation.
        const forked = yield* orch.forkChatSession({ chatSessionId: botSession.id });
        const wtAfterFork = yield* orch.getWorkTask(wt.id);

        // Update the bot's notes; the fork must NEVER receive them or get MCP tools.
        yield* orch.updateBot({
          botId: bot.id,
          name: bot.name,
          target: bot.target,
          notes: { before: "Prefer Effect v4.", after: "Secret updated bot notes." },
        });
        const forkRunId = yield* orch.sendToChatSession({
          chatSessionId: forked.session.id,
          prompt: NonBlankString.make("hello from fork"),
        });
        yield* orch.waitTask(forkRunId);
        const updateNotesOnFork = yield* Effect.flip(
          orch.updateNotes(forkRunId, "should not write bot notes"),
        );

        return {
          bot,
          botSession,
          forked,
          wtBeforeFork,
          wtAfterFork,
          forkRunRequest: harness.runRequests.at(-1)!,
          updateNotesOnFork,
        };
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    expect(outcome.forked.session.owner).toEqual({ _tag: "OneOff", title: "Fork of @lead" });
    expect(outcome.forked.session.forkedFrom).toEqual(
      expect.objectContaining({
        _tag: "Bot",
        sourceSessionId: outcome.botSession.id,
        sourceBotId: outcome.bot.id,
        sourceName: "@lead",
      }),
    );
    expect(outcome.forked.session.systemPrompt).toBe("You are the lead.");
    expect(outcome.forked.session.notesSeen).toBeUndefined();

    // Work task was NOT settled or modified again by copying the run.
    expect(outcome.wtAfterFork).toEqual(outcome.wtBeforeFork);

    // Fork's own turn gets NO bot notes header and NO orchestrator MCP server.
    expect(outcome.forkRunRequest.prompt).toBe("hello from fork");
    expect(outcome.forkRunRequest.mcpServers).toEqual([]);
    expect(outcome.updateNotesOnFork.reason._tag).toBe("TaskNotFound");
  });

  it("refuses forking worker sessions, archived sessions, sessions without a harness session, and busy sessions", async () => {
    const turnGate = await Effect.runPromise(Deferred.make<void>());
    const turnStarted = await Effect.runPromise(Deferred.make<void>());
    let allowBlock = false;

    const adapter: HarnessAdapter["Service"] = {
      runTurn: (req) => {
        const sessionId = req.target.sessionId ?? SessionId.make("sess-live");
        if (!allowBlock) {
          return Stream.fromIterable([
            SessionReady.make({ sessionId }),
            TextDelta.make({ text: "ok" }),
            TurnCompleted.make({ sessionId }),
          ]);
        }
        return Stream.unwrap(
          Effect.gen(function* () {
            yield* Deferred.succeed(turnStarted, undefined);
            yield* Deferred.await(turnGate);
            return Stream.fromIterable([
              SessionReady.make({ sessionId }),
              TurnCompleted.make({ sessionId }),
            ]);
          }),
        );
      },
      forkSession: (req) => Effect.succeed(SessionId.make(`fork-${req.sessionId}`)),
    };

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(Layer.succeed(HarnessAdapter, adapter)),
    );

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(project);
        const bot = makeBot();
        yield* orch.registerBot(bot);

        // 1. Fresh one-off chat without any harness session yet.
        const freshChat = yield* orch.createChatSession({
          projectId: project.id,
          title: NonBlankString.make("Empty chat"),
          target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
          mode: "default",
        });
        const noSessionErr = yield* Effect.flip(
          orch.forkChatSession({ chatSessionId: freshChat.id }),
        );

        // 2. Delegated worker session (session: "new").
        const wt = yield* orch.createWorkTask(
          { projectId: project.id, title: NonBlankString.make("Worker task") },
          UserActor.make({}),
        );
        const { taskId: workerRunId } = yield* orch.dispatchWorkTask(
          { workTaskId: wt.id, botId: bot.id, session: "new" },
          UserActor.make({}),
        );
        yield* orch.waitTask(workerRunId);
        const workerSession = (yield* orch.listChatSessions()).find(
          (s) => s.owner._tag === "WorkTask",
        )!;
        const workerErr = yield* Effect.flip(
          orch.forkChatSession({ chatSessionId: workerSession.id }),
        );

        // 3. Give freshChat a harness session, then start a busy turn and refuse forking mid-turn.
        const firstRun = yield* orch.sendToChatSession({
          chatSessionId: freshChat.id,
          prompt: NonBlankString.make("warm up"),
        });
        yield* orch.waitTask(firstRun);

        allowBlock = true;
        const busyRun = yield* orch.sendToChatSession({
          chatSessionId: freshChat.id,
          prompt: NonBlankString.make("long turn"),
        });
        yield* Deferred.await(turnStarted);
        const busyErr = yield* Effect.flip(orch.forkChatSession({ chatSessionId: freshChat.id }));
        yield* Deferred.succeed(turnGate, undefined);
        yield* orch.waitTask(busyRun);

        // 4. Archived session cannot be forked.
        yield* orch.archiveChatSession(freshChat.id);
        const archivedErr = yield* Effect.flip(
          orch.forkChatSession({ chatSessionId: freshChat.id }),
        );

        return { noSessionErr, workerErr, busyErr, archivedErr };
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    expect(results.noSessionErr.reason).toEqual(
      expect.objectContaining({ _tag: "ChatSessionNotForkable", reason: "no_harness_session" }),
    );
    expect(results.workerErr.reason).toEqual(
      expect.objectContaining({ _tag: "ChatSessionNotForkable", reason: "worker_session" }),
    );
    expect(results.busyErr.reason._tag).toBe("ChatSessionBusy");
    expect(results.archivedErr.reason._tag).toBe("ChatSessionArchived");
  });

  it("never writes to the source harness session when a fork's first turn fails or is cancelled, and retry succeeds", async () => {
    const sentToSessions: Array<{
      readonly sessionId: string | undefined;
      readonly prompt: string;
    }> = [];
    const cancelGate = await Effect.runPromise(Deferred.make<void>());
    const cancelStarted = await Effect.runPromise(Deferred.make<void>());
    let mode: "ok" | "fail" | "hang" = "ok";

    const adapter: HarnessAdapter["Service"] = {
      runTurn: (req) => {
        sentToSessions.push({ sessionId: req.target.sessionId, prompt: req.prompt });
        const sessionId = req.target.sessionId ?? SessionId.make("src-harness-1");
        if (mode === "fail") {
          return Stream.fail(
            new HarnessError({
              reason: new TurnFailed({ harness: "claude", message: "network hiccup" }),
            }),
          );
        }
        if (mode === "hang") {
          return Stream.unwrap(
            Effect.gen(function* () {
              yield* Deferred.succeed(cancelStarted, undefined);
              yield* Deferred.await(cancelGate);
              return Stream.fromIterable([
                SessionReady.make({ sessionId }),
                TurnCompleted.make({ sessionId }),
              ]);
            }),
          );
        }
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          TextDelta.make({ text: `ok:${req.prompt}` }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
      forkSession: () => Effect.succeed(SessionId.make("fork-harness-1")),
    };

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(Layer.succeed(HarnessAdapter, adapter)),
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(project);
        const source = yield* orch.createChatSession({
          projectId: project.id,
          title: NonBlankString.make("Source"),
          target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
          mode: "default",
        });
        const t1 = yield* orch.sendToChatSession({
          chatSessionId: source.id,
          prompt: NonBlankString.make("seed"),
        });
        yield* orch.waitTask(t1);

        const { session: fork } = yield* orch.forkChatSession({ chatSessionId: source.id });

        // First turn fails.
        mode = "fail";
        const failRunId = yield* orch.sendToChatSession({
          chatSessionId: fork.id,
          prompt: NonBlankString.make("first attempt"),
        });
        const failedTask = yield* orch.waitTask(failRunId);

        // Second turn is cancelled mid-flight.
        mode = "hang";
        const cancelRunId = yield* orch.sendToChatSession({
          chatSessionId: fork.id,
          prompt: NonBlankString.make("second attempt"),
        });
        yield* Deferred.await(cancelStarted);
        yield* orch.cancelTask(cancelRunId);
        const cancelledTask = yield* orch.waitTask(cancelRunId);

        // Third turn (retry) succeeds on the fork's own harness session.
        mode = "ok";
        const retryRunId = yield* orch.sendToChatSession({
          chatSessionId: fork.id,
          prompt: NonBlankString.make("third attempt"),
        });
        const retryTask = yield* orch.waitTask(retryRunId);
        const forkAfter = yield* orch.getChatSession(fork.id);

        return { failedTask, cancelledTask, retryTask, forkAfter };
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    expect(outcome.failedTask.state._tag).toBe("Failed");
    expect(outcome.cancelledTask.state._tag).toBe("Cancelled");
    expect(outcome.retryTask.state._tag).toBe("Done");
    expect(outcome.forkAfter.target.sessionId).toBe("fork-harness-1");

    // Source harness session was NEVER targeted by any of the fork's turns.
    expect(sentToSessions).toEqual([
      { sessionId: undefined, prompt: "seed" },
      { sessionId: "fork-harness-1", prompt: "first attempt" },
      { sessionId: "fork-harness-1", prompt: "second attempt" },
      { sessionId: "fork-harness-1", prompt: "third attempt" },
    ]);
  });

  it("persists forks, inherited turns, and tool traces across SQLite restarts and keeps either side intact on delete or reset", async () => {
    const harness = makeStatefulHarness();

    const result = await runNode(
      Effect.gen(function* () {
        const dbPath = yield* scratchDb;
        const makeLayer = () =>
          Orchestrator.layer.pipe(
            Layer.provide(OrchestratorStore.layerSqlite(dbPath)),
            Layer.provide(Layer.succeed(HarnessAdapter, harness.adapter)),
          );

        // Phase 1: create one-off chat + bot, run turns with tool calls, fork both, add own turn on chat fork.
        const ids = yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          yield* orch.registerProject(project);
          const bot = makeBot();
          yield* orch.registerBot(bot);

          const srcChat = yield* orch.createChatSession({
            projectId: project.id,
            title: NonBlankString.make("Alpha"),
            target: { _tag: "Gemini", model: GeminiModel.make("gemini-4-neon") },
            mode: "default",
          });
          const srcChatRun = yield* orch.sendToChatSession({
            chatSessionId: srcChat.id,
            prompt: NonBlankString.make("alpha turn 1"),
          });
          yield* orch.waitTask(srcChatRun);

          const chatFork = yield* orch.forkChatSession({ chatSessionId: srcChat.id });
          const chatForkOwnRun = yield* orch.sendToChatSession({
            chatSessionId: chatFork.session.id,
            prompt: NonBlankString.make("fork own turn"),
          });
          yield* orch.waitTask(chatForkOwnRun);

          // Bot conversation + fork.
          const botRun = yield* orch.delegateTask({
            botId: bot.id,
            prompt: NonBlankString.make("bot turn 1"),
          });
          yield* orch.waitTask(botRun);
          const botSession = (yield* orch.listChatSessions()).find(
            (s) => s.owner._tag === "Bot" && s.owner.botId === bot.id,
          )!;
          const botFork = yield* orch.forkChatSession({ chatSessionId: botSession.id });

          return {
            botId: bot.id,
            srcChatId: srcChat.id,
            srcChatRun,
            chatForkId: chatFork.session.id,
            chatForkCopiedId: chatFork.copiedTasks[0]!.id,
            chatForkOwnRun,
            botForkId: botFork.session.id,
            botForkCopiedId: botFork.copiedTasks[0]!.id,
          };
        }).pipe(Effect.scoped, Effect.provide(makeLayer()));

        // Phase 2: restart Orchestrator from the same SQLite DB; verify hydration and ordering.
        const afterRestart = yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          const sessions = yield* orch.listChatSessions();
          const chatFork = sessions.find((s) => s.id === ids.chatForkId)!;
          const chatForkTurns = (yield* orch.listTasks()).filter(
            (t) => t.owner.chatSessionId === ids.chatForkId,
          );
          const copiedTraceBeforeDelete = yield* orch.getTaskTrace(ids.chatForkCopiedId);

          // Delete source one-off chat -> fork and its copied turn + tool trace stay intact.
          yield* orch.deleteChatSession(ids.srcChatId);
          const copiedTraceAfterSourceDelete = yield* orch.getTaskTrace(ids.chatForkCopiedId);
          const chatForkTurnsAfterSourceDelete = (yield* orch.listTasks()).filter(
            (t) => t.owner.chatSessionId === ids.chatForkId,
          );

          // Reset source bot, then remove source bot -> bot fork and its copied turn + trace stay intact.
          yield* orch.resetBotSession(ids.botId);
          const botForkTraceAfterReset = yield* orch.getTaskTrace(ids.botForkCopiedId);
          yield* orch.removeBot(ids.botId);
          const botForkTraceAfterBotDelete = yield* orch.getTaskTrace(ids.botForkCopiedId);
          const botForkAfterBotDelete = yield* orch.getChatSession(ids.botForkId);

          // Fork-of-a-fork, then delete the fork itself -> middle & grandchild independence.
          const grandchild = yield* orch.forkChatSession({ chatSessionId: ids.chatForkId });
          yield* orch.deleteChatSession(ids.chatForkId);
          const grandchildTurns = (yield* orch.listTasks()).filter(
            (t) => t.owner.chatSessionId === grandchild.session.id,
          );
          const grandchildTrace = yield* orch.getTaskTrace(grandchild.copiedTasks[0]!.id);

          return {
            chatFork,
            chatForkTurns,
            copiedTraceBeforeDelete,
            copiedTraceAfterSourceDelete,
            chatForkTurnsAfterSourceDelete,
            botForkTraceAfterReset,
            botForkTraceAfterBotDelete,
            botForkAfterBotDelete,
            grandchildTurns,
            grandchildTrace,
          };
        }).pipe(Effect.scoped, Effect.provide(makeLayer()));

        return afterRestart;
      }),
    );

    expect(result.chatFork.forkedFrom?._tag).toBe("OneOff");
    expect(result.chatForkTurns.map((t) => Predicate.isNotUndefined(t.inheritedFrom))).toEqual([
      true,
      false,
    ]);
    expect(result.copiedTraceBeforeDelete).toHaveLength(1);
    expect(result.copiedTraceAfterSourceDelete).toEqual(result.copiedTraceBeforeDelete);
    expect(result.chatForkTurnsAfterSourceDelete).toHaveLength(2);
    expect(result.botForkTraceAfterReset).toHaveLength(1);
    expect(result.botForkTraceAfterBotDelete).toEqual(result.botForkTraceAfterReset);
    expect(result.botForkAfterBotDelete.owner).toEqual({
      _tag: "OneOff",
      title: "Fork of @lead",
    });
    expect(result.grandchildTurns).toHaveLength(2);
    expect(result.grandchildTrace).toHaveLength(1);
  });

  it("keeps source intact when deleting a fork, and decodes pre-fork legacy rows cleanly", async () => {
    const harness = makeStatefulHarness();

    const outcome = await runNode(
      Effect.gen(function* () {
        const dbPath = yield* scratchDb;
        const makeLayer = () =>
          Orchestrator.layer.pipe(
            Layer.provide(OrchestratorStore.layerSqlite(dbPath)),
            Layer.provide(Layer.succeed(HarnessAdapter, harness.adapter)),
          );

        // Seed a source chat + fork, then delete the fork and confirm source is untouched.
        const afterForkDelete = yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          yield* orch.registerProject(project);
          const source = yield* orch.createChatSession({
            projectId: project.id,
            title: NonBlankString.make("Keeper"),
            target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
            mode: "default",
          });
          const runId = yield* orch.sendToChatSession({
            chatSessionId: source.id,
            prompt: NonBlankString.make("keep me"),
          });
          yield* orch.waitTask(runId);

          const { session: fork } = yield* orch.forkChatSession({ chatSessionId: source.id });
          yield* orch.deleteChatSession(fork.id);

          const sourceAfter = yield* orch.getChatSession(source.id);
          const sourceTrace = yield* orch.getTaskTrace(runId);
          return { sourceAfter, sourceTrace };
        }).pipe(Effect.scoped, Effect.provide(makeLayer()));

        // Insert raw pre-fork JSON rows (no `forkedFrom` on chat_sessions, no `inheritedFrom` on tasks).
        const legacySessionJson = JSON.stringify({
          id: "sess-legacy",
          projectId: project.id,
          owner: { _tag: "OneOff", title: "Legacy chat" },
          target: {
            _tag: "Claude",
            model: ClaudeModel.make("claude-sonnet-5-6"),
            sessionId: "old-claude-1",
          },
          cwd: project.cwd,
          mode: "default",
          archived: false,
          createdAt: 100,
          updatedAt: 100,
        });
        const legacyTaskJson = JSON.stringify({
          id: "task-legacy",
          owner: { _tag: "OneOff", chatSessionId: "sess-legacy" },
          state: {
            _tag: "Done",
            prompt: "old prompt",
            output: "old answer",
            sessionId: "old-claude-1",
          },
        });
        yield* rawSql(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO chat_sessions (id, project_id, data, updated_at)
              VALUES ('sess-legacy', ${project.id}, ${legacySessionJson}, 100)`;
            yield* sql`INSERT INTO tasks (id, bot_id, chat_session_id, data, updated_at)
              VALUES ('task-legacy', NULL, 'sess-legacy', ${legacyTaskJson}, 100)`;
          }),
        );

        const decoded = yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          const legacySession = yield* orch.getChatSession(ChatSessionId.make("sess-legacy"));
          const legacyTask = yield* orch.getTask(TaskId.make("task-legacy"));
          return { legacySession, legacyTask };
        }).pipe(Effect.scoped, Effect.provide(makeLayer()));

        return { afterForkDelete, decoded };
      }),
    );

    expect(outcome.afterForkDelete.sourceAfter.owner).toEqual({
      _tag: "OneOff",
      title: "Keeper",
    });
    expect(outcome.afterForkDelete.sourceTrace).toHaveLength(1);
    expect(outcome.decoded.legacySession.forkedFrom).toBeUndefined();
    expect(outcome.decoded.legacyTask.inheritedFrom).toBeUndefined();

    // Direct schema decoding of legacy payloads also succeeds.
    const parsedSession = await Effect.runPromise(
      Schema.decodeUnknownEffect(ChatSession)({
        id: "sess-old",
        projectId: project.id,
        owner: { _tag: "OneOff", title: "Old" },
        target: { _tag: "Gemini", model: GeminiModel.make("gemini-4-neon") },
        cwd: project.cwd,
        mode: "plan",
        createdAt: 1,
        updatedAt: 1,
      }),
    );
    expect(parsedSession.forkedFrom).toBeUndefined();
    const parsedTask = await Effect.runPromise(
      Schema.decodeUnknownEffect(TaskRecord)({
        id: "task-old",
        owner: { _tag: "OneOff", chatSessionId: "sess-old" },
        state: { _tag: "Cancelled", prompt: "hi", output: "" },
      }),
    );
    expect(parsedTask.inheritedFrom).toBeUndefined();
  });

  it("applies pending bot edits before forking and does not block unrelated sessions during harness fork I/O", async () => {
    const forkStarted = await Effect.runPromise(Deferred.make<void>());
    const forkGate = await Effect.runPromise(Deferred.make<void>());
    let blockFork = false;
    let seq = 0;

    const adapter: HarnessAdapter["Service"] = {
      runTurn: (req) => {
        const sessionId = req.target.sessionId ?? SessionId.make(`sess-io-${(seq += 1)}`);
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          TextDelta.make({ text: `ok:${req.prompt}` }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
      forkSession: (req) =>
        Effect.gen(function* () {
          if (blockFork) {
            yield* Deferred.succeed(forkStarted, undefined);
            yield* Deferred.await(forkGate);
          }
          return SessionId.make(`fork-${req.sessionId}-${(seq += 1)}`);
        }),
    };

    const layer = Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(Layer.succeed(HarnessAdapter, adapter)),
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* Orchestrator;
        yield* orch.registerProject(project);
        const bot = makeBot();
        yield* orch.registerBot(bot);

        const r1 = yield* orch.delegateTask({
          botId: bot.id,
          prompt: NonBlankString.make("hello"),
        });
        yield* orch.waitTask(r1);
        const botSession = (yield* orch.listChatSessions()).find(
          (s) => s.owner._tag === "Bot" && s.owner.botId === bot.id,
        )!;

        // Same-harness model edit propagates to the fork without needing another turn first.
        yield* orch.updateBot({
          botId: bot.id,
          name: bot.name,
          target: { _tag: "Claude", model: ClaudeModel.make("claude-opus-5-6") },
        });
        const sameHarnessFork = yield* orch.forkChatSession({ chatSessionId: botSession.id });

        // Slow fork on one chat does NOT block an unrelated chat from running a turn.
        const chatA = yield* orch.createChatSession({
          projectId: project.id,
          title: NonBlankString.make("Chat A"),
          target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
          mode: "default",
        });
        const chatB = yield* orch.createChatSession({
          projectId: project.id,
          title: NonBlankString.make("Chat B"),
          target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
          mode: "default",
        });
        yield* orch.waitTask(
          yield* orch.sendToChatSession({
            chatSessionId: chatA.id,
            prompt: NonBlankString.make("seed A"),
          }),
        );

        blockFork = true;
        const forkFiber = yield* Effect.forkChild(
          orch.forkChatSession({ chatSessionId: chatA.id }),
        );
        yield* Deferred.await(forkStarted);
        const unrelatedRunId = yield* orch.sendToChatSession({
          chatSessionId: chatB.id,
          prompt: NonBlankString.make("unrelated B"),
        });
        const unrelatedTask = yield* orch.waitTask(unrelatedRunId);
        yield* Deferred.succeed(forkGate, undefined);
        const slowFork = yield* Fiber.join(forkFiber);
        blockFork = false;

        // Cross-harness bot edit drops the old harness session, so forking is refused until a new turn runs.
        yield* orch.updateBot({
          botId: bot.id,
          name: bot.name,
          target: { _tag: "Gemini", model: GeminiModel.make("gemini-4-neon") },
        });
        const crossHarnessErr = yield* Effect.flip(
          orch.forkChatSession({ chatSessionId: botSession.id }),
        );

        return { sameHarnessFork, unrelatedTask, slowFork, crossHarnessErr };
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    expect(outcome.sameHarnessFork.session.target.model).toBe("claude-opus-5-6");
    expect(outcome.unrelatedTask.state._tag).toBe("Done");
    expect(outcome.slowFork.session.owner).toEqual({ _tag: "OneOff", title: "Fork of Chat A" });
    expect(outcome.crossHarnessErr.reason).toEqual(
      expect.objectContaining({ _tag: "ChatSessionNotForkable", reason: "no_harness_session" }),
    );
  });

  it("keeps a bot's messages waiting and other bots free while its conversation is being forked", async () => {
    const harness = makeStatefulHarness();
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const forkStarted = yield* Deferred.make<void>();
        const forkGate = yield* Deferred.make<void>();
        const adapter: HarnessAdapter["Service"] = {
          ...harness.adapter,
          forkSession: (req) =>
            Deferred.succeed(forkStarted, undefined).pipe(
              Effect.andThen(Deferred.await(forkGate)),
              Effect.as(SessionId.make(`fork-${req.sessionId}`)),
            ),
        };
        return yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          yield* orch.registerProject(project);
          const lead = makeBot();
          const other = makeBot({
            id: BotId.make("bot-other"),
            name: NonBlankString.make("@other"),
          });
          yield* orch.registerBot(lead);
          yield* orch.registerBot(other);
          yield* orch.waitTask(
            yield* orch.delegateTask({ botId: lead.id, prompt: NonBlankString.make("hello") }),
          );
          const leadSession = (yield* orch.listChatSessions()).find(
            (session) => session.owner._tag === "Bot" && session.owner.botId === lead.id,
          )!;
          const newTask = (title: string) =>
            orch.createWorkTask(
              { projectId: project.id, title: NonBlankString.make(title) },
              UserActor.make({}),
            );
          const [forLead, forOther] = [yield* newTask("Lead"), yield* newTask("Other")];

          const fork = yield* Effect.forkChild(
            orch.forkChatSession({ chatSessionId: leadSession.id }),
          );
          yield* Deferred.await(forkStarted);
          const message = yield* orch.sendBotMessage({
            fromBotId: other.id,
            toBotId: lead.id,
            message: NonBlankString.make("ping"),
          });
          const waiting = yield* Effect.forkChild(
            orch.dispatchWorkTask(
              { workTaskId: forLead.id, botId: lead.id, session: "new" },
              UserActor.make({}),
            ),
          );
          yield* Effect.yieldNow;
          const dispatched = yield* orch.dispatchWorkTask(
            { workTaskId: forOther.id, botId: other.id, session: "new" },
            UserActor.make({}),
          );
          const otherRun = yield* orch.waitTask(dispatched.taskId);
          const promptsDuringFork = harness.runRequests.map((r) => r.prompt);
          yield* Fiber.interrupt(waiting);

          const delivered = yield* orch.events.pipe(
            Stream.filter(
              (e) =>
                e._tag === "TaskUpdated" &&
                e.task.state._tag === "Done" &&
                e.task.state.prompt.includes("ping"),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(forkGate, undefined);
          yield* Fiber.join(fork);
          yield* Fiber.join(delivered);
          return { message, otherRun, promptsDuringFork };
        }).pipe(
          Effect.provide(
            Orchestrator.layer.pipe(
              Layer.provide(OrchestratorStore.layerMemory),
              Layer.provide(Layer.succeed(HarnessAdapter, adapter)),
            ),
          ),
        );
      }).pipe(Effect.scoped, Effect.timeout("5 seconds")),
    );
    expect(outcome.message._tag).toBe("Queued");
    expect(outcome.otherRun.state._tag).toBe("Done");
    expect(outcome.promptsDuringFork.some((prompt) => prompt.includes("ping"))).toBe(false);
  });

  it("puts a fork back in plan mode when only the source's plan was approved", () => {
    const source = ChatSession.make({
      id: ChatSessionId.make("sess-plan"),
      projectId: project.id,
      owner: { _tag: "OneOff", title: NonBlankString.make("Plan") },
      target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
      cwd: project.cwd,
      mode: "default",
      setup: "full",
      planApproved: true,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    });
    const fork = buildForkedChatSession({
      id: ChatSessionId.make("sess-fork"),
      source,
      sourceOwner: OneOffSessionOwner.make({ title: NonBlankString.make("Plan") }),
      sourceName: NonBlankString.make("Plan"),
      title: NonBlankString.make("Fork"),
      forkedSessionId: SessionId.make("forked"),
      now: 2,
    });
    expect(fork).toMatchObject({ mode: "plan", planApproved: false, grants: [] });
  });

  it("waits for a finished run's harness process to close instead of refusing to fork", async () => {
    const harness = makeStatefulHarness();
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const closing = yield* Deferred.make<void>();
        const closeGate = yield* Deferred.make<void>();
        const adapter: HarnessAdapter["Service"] = {
          ...harness.adapter,
          runTurn: (req) =>
            Stream.unwrap(
              Effect.as(
                Effect.addFinalizer(() =>
                  Deferred.succeed(closing, undefined).pipe(
                    Effect.andThen(Deferred.await(closeGate)),
                  ),
                ),
                harness.adapter.runTurn(req),
              ),
            ),
        };
        return yield* Effect.gen(function* () {
          const orch = yield* Orchestrator;
          yield* orch.registerProject(project);
          const chat = yield* orch.createChatSession({
            projectId: project.id,
            title: NonBlankString.make("Chat"),
            target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
            mode: "default",
          });
          const taskId = yield* orch.sendToChatSession({
            chatSessionId: chat.id,
            prompt: NonBlankString.make("hello"),
          });
          yield* Deferred.await(closing);
          const shown = yield* orch.getTask(taskId);
          const fork = yield* Effect.forkChild(orch.forkChatSession({ chatSessionId: chat.id }));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(closeGate, undefined);
          const { session } = yield* Fiber.join(fork);
          return { shown, session, chat };
        }).pipe(
          Effect.provide(
            Orchestrator.layer.pipe(
              Layer.provide(OrchestratorStore.layerMemory),
              Layer.provide(Layer.succeed(HarnessAdapter, adapter)),
            ),
          ),
        );
      }).pipe(Effect.scoped, Effect.timeout("5 seconds")),
    );
    expect(outcome.shown.state._tag).toBe("Done");
    expect(outcome.session.forkedFrom?.sourceSessionId).toBe(outcome.chat.id);
  });
});
