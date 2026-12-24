import { describe, expect, test } from "bun:test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { makeGeminiAdapter } from "./adapters/gemini.ts";
import { adfToPlainText, makeAcliJiraAdapter } from "./adapters/jira.ts";
import type { AdapterEvent, ApprovalDecision, HarnessAdapter } from "./adapters/types.ts";
import { BotManager, makeBotManagerLayer } from "./BotManager.ts";
import {
  formatBotAsExportBundle,
  formatBotAsMarkdown,
  normalizeClaudeSessionMessages,
  parseExportBundle,
} from "./conversationIO.ts";

function makeMockClaudeAdapter(): HarnessAdapter {
  return {
    id: "claude",
    label: "Mock Claude",
    isAvailable: Effect.succeed(true),
    startTurn: (input) =>
      Effect.gen(function* () {
        const q = yield* Queue.unbounded<AdapterEvent>();
        const approvals = new Map<string, Deferred.Deferred<ApprovalDecision>>();

        const sessionId = input.sessionId ?? "sess_claude_1";
        yield* Queue.offer(q, { type: "session.init", sessionId });

        if (input.prompt.includes("needs-approval")) {
          const approvalId = "appr_1";
          const d = yield* Deferred.make<ApprovalDecision>();
          approvals.set(approvalId, d);
          yield* Queue.offer(q, {
            type: "approval.requested",
            approval: {
              id: approvalId,
              botId: input.botId,
              toolName: "Bash",
              description: "Run ls",
              input: { cmd: "ls" },
              createdAt: new Date().toISOString(),
            },
          });
          yield* Effect.forkDetach(
            Effect.gen(function* () {
              const decision = yield* Deferred.await(d);
              const text = `approved:${decision}:${input.prompt}`;
              yield* Queue.offer(q, { type: "text.delta", text });
              yield* Queue.offer(q, { type: "turn.completed", summary: text, costUsd: 0.001 });
            }),
          );
        } else {
          const text = `reply:${sessionId}:${input.prompt}`;
          yield* Queue.offer(q, { type: "text.delta", text });
          yield* Queue.offer(q, { type: "turn.completed", summary: text, costUsd: 0.001 });
        }

        return {
          events: Stream.fromQueue(q),
          interrupt: () => Effect.void,
          respondApproval: (id, decision) =>
            Effect.gen(function* () {
              const d = approvals.get(id);
              if (d) yield* Deferred.succeed(d, decision);
            }),
        };
      }),
  };
}

describe("BotManager", () => {
  test("seeds starter bots, persists sessionId across turns, and resolves approvals", async () => {
    const layer = makeBotManagerLayer([makeMockClaudeAdapter()], { persistPath: null });

    const finalBot = await Effect.runPromise(
      Effect.gen(function* () {
        const manager = yield* BotManager;
        const bots = yield* manager.listBots;
        expect(bots.length).toBe(5);

        const triage = bots.find((b) => b.id === "bot_triage")!;
        yield* manager.sendMessage(triage.id, "needs-approval");

        let current = yield* manager.getBot(triage.id);
        for (let i = 0; i < 20 && current.pendingApprovals.length === 0; i++) {
          yield* Effect.sleep("10 millis");
          current = yield* manager.getBot(triage.id);
        }
        expect(current.status).toBe("waiting_approval");

        yield* manager.resolveApproval(triage.id, current.pendingApprovals[0]!.id, "allow");
        for (let i = 0; i < 20 && current.status !== "idle"; i++) {
          yield* Effect.sleep("10 millis");
          current = yield* manager.getBot(triage.id);
        }
        expect(current.sessionId).toBe("sess_claude_1");

        // Second turn reuses the same sessionId
        yield* manager.sendMessage(triage.id, "follow-up");
        for (let i = 0; i < 20 && current.messages.length < 4; i++) {
          yield* Effect.sleep("10 millis");
          current = yield* manager.getBot(triage.id);
        }
        for (let i = 0; i < 20 && current.status !== "idle"; i++) {
          yield* Effect.sleep("10 millis");
          current = yield* manager.getBot(triage.id);
        }
        return current;
      }).pipe(Effect.provide(layer)),
    );

    expect(finalBot.messages.length).toBe(4);
    expect(finalBot.messages[1]?.text).toBe("approved:allow:needs-approval");
    expect(finalBot.messages[3]?.text).toBe("reply:sess_claude_1:follow-up");
  });
});

describe("GeminiAdapter (agy acp)", () => {
  test("speaks ACP JSON-RPC over stdio with persistent session, approval, and streaming", async () => {
    const mockAcp = `
      const rl = require("readline").createInterface({ input: process.stdin });
      let promptRpcId = null;
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
        } else if (msg.method === "session/new") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy_sess_1" } }) + "\\n");
        } else if (msg.method === "session/prompt") {
          promptRpcId = msg.id;
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: 77,
            method: "session/request_permission",
            params: {
              sessionId: "agy_sess_1",
              toolCall: { toolCallId: "tc_1", title: "Read file" },
              options: [
                { optionId: "allow_once", kind: "allow_once" },
                { optionId: "reject_once", kind: "reject_once" }
              ]
            }
          }) + "\\n");
        } else if (msg.id === 77) {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "agy_sess_1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "neon:" + msg.result.outcome.optionId }
              }
            }
          }) + "\\n");
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: promptRpcId, result: { stopReason: "end_turn" } }) + "\\n");
        }
      });
    `;

    const adapter = makeGeminiAdapter({
      command: process.execPath,
      args: ["-e", mockAcp],
    });

    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const handle = yield* adapter.startTurn({
          botId: "bot_review",
          prompt: "review this",
          systemPrompt: "Be strict.",
          model: "gemini-4-neon",
          cwd: process.cwd(),
          mode: "plan",
          sessionId: null,
        });

        const collected: AdapterEvent[] = [];
        yield* handle.events.pipe(
          Stream.takeUntil((ev) => ev.type === "turn.completed" || ev.type === "turn.failed"),
          Stream.runForEach((ev) =>
            Effect.sync(() => {
              collected.push(ev);
            }),
          ),
        );
        if (adapter.closeSession) yield* adapter.closeSession("bot_review");
        return collected;
      }),
    );

    expect(events.map((e) => e.type)).toEqual(["session.init", "text.delta", "turn.completed"]);
    const done = events.find((e) => e.type === "turn.completed");
    expect(done?.type === "turn.completed" && done.summary).toBe("neon:allow_once");
  });
});

describe("Conversation Import & Export", () => {
  test("normalizes Claude Code session messages and ignores subagent messages", () => {
    const normalized = normalizeClaudeSessionMessages([
      {
        type: "user",
        uuid: "u1",
        session_id: "sess_1",
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: { role: "user", content: "Check package.json" },
      },
      {
        type: "assistant",
        uuid: "a1",
        session_id: "sess_1",
        parent_tool_use_id: "tool_parent",
        parent_agent_id: null,
        message: { role: "assistant", content: [{ type: "text", text: "Subagent internal" }] },
      },
      {
        type: "assistant",
        uuid: "a2",
        session_id: "sess_1",
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "t1", name: "Read" },
            { type: "text", text: "All good." },
          ],
        },
      },
    ]);

    expect(normalized.length).toBe(2);
    expect(normalized[0]?.role).toBe("user");
    expect(normalized[0]?.text).toBe("Check package.json");
    expect(normalized[1]?.role).toBe("assistant");
    expect(normalized[1]?.toolCalls.map((t) => t.name)).toEqual(["Read"]);
    expect(normalized[1]?.text).toBe("All good.");
  });

  test("round-trips export bundle and formats Markdown", async () => {
    const layer = makeBotManagerLayer([makeMockClaudeAdapter()], { persistPath: null });

    const { imported, md } = await Effect.runPromise(
      Effect.gen(function* () {
        const manager = yield* BotManager;
        const triage = yield* manager.getBot("bot_triage");
        yield* manager.sendMessage(triage.id, "hello export");
        let current = yield* manager.getBot(triage.id);
        for (let i = 0; i < 20 && current.status !== "idle"; i++) {
          yield* Effect.sleep("10 millis");
          current = yield* manager.getBot(triage.id);
        }

        const bundle = formatBotAsExportBundle(current);
        const parsed = parseExportBundle(JSON.parse(JSON.stringify(bundle)));
        const imported = yield* manager.importBot({
          ...parsed.bot,
          name: "Imported Triage",
        });
        const md = formatBotAsMarkdown(current);
        return { imported, md };
      }).pipe(Effect.provide(layer)),
    );

    expect(imported.name).toBe("Imported Triage");
    expect(imported.sessionId).toBe("sess_claude_1");
    expect(imported.messages.length).toBe(2);
    expect(md).toContain("# Triage Bot");
    expect(md).toContain("hello export");
  });
});

describe("Task Review Queue & Orchestrator Delegation", () => {
  test("dispatchTask transitions running -> needs_review -> done", async () => {
    const layer = makeBotManagerLayer([makeMockClaudeAdapter()], { persistPath: null });

    const { dispatched, finished, reviewed } = await Effect.runPromise(
      Effect.gen(function* () {
        const manager = yield* BotManager;
        const dispatched = yield* manager.dispatchTask({
          title: "Check auth",
          prompt: "Inspect login flow",
          assignedBotId: "bot_triage",
        });

        let tasks = yield* manager.listTasks;
        for (let i = 0; i < 30 && tasks[0]?.status === "running"; i++) {
          yield* Effect.sleep("10 millis");
          tasks = yield* manager.listTasks;
        }
        const finished = tasks[0]!;
        const reviewed = yield* manager.reviewTask(finished.id, "done");
        return { dispatched, finished, reviewed };
      }).pipe(Effect.provide(layer)),
    );

    expect(dispatched.status).toBe("running");
    expect(finished.status).toBe("needs_review");
    expect(finished.resultText).toContain("Inspect login flow");
    expect(reviewed.status).toBe("done");
    expect(reviewed.reviewedAt).not.toBeNull();
  });

  test("orchestrator delegates parallel tasks to Claude and Gemini workers into needs_review", async () => {
    const delegatingClaude: HarnessAdapter = {
      id: "claude",
      label: "Claude Code",
      isAvailable: Effect.succeed(true),
      startTurn: (input) =>
        Effect.succeed({
          events:
            input.botId === "bot_orchestrator"
              ? Stream.make(
                  { type: "session.init" as const, sessionId: "sess_orch_1" },
                  {
                    type: "turn.completed" as const,
                    summary: [
                      "Delegating 2 subtasks in parallel:",
                      "```delegate",
                      JSON.stringify([
                        {
                          bot: "Triage Bot",
                          title: "Reproduce bug",
                          prompt: "Reproduce the login crash",
                        },
                        {
                          bot: "Review Bot",
                          title: "Audit Effect code",
                          prompt: "Review BotManager.ts",
                        },
                      ]),
                      "```",
                    ].join("\n"),
                  },
                )
              : Stream.make({
                  type: "turn.completed" as const,
                  summary: `Claude worker done: ${input.prompt}`,
                }),
          interrupt: () => Effect.void,
          respondApproval: () => Effect.void,
        }),
    };

    const geminiWorker: HarnessAdapter = {
      id: "gemini",
      label: "Gemini",
      isAvailable: Effect.succeed(true),
      startTurn: (input) =>
        Effect.succeed({
          events: Stream.make({
            type: "turn.completed" as const,
            summary: `Gemini worker done: ${input.prompt}`,
          }),
          interrupt: () => Effect.void,
          respondApproval: () => Effect.void,
        }),
    };

    const layer = makeBotManagerLayer([delegatingClaude, geminiWorker], { persistPath: null });

    const tasks = await Effect.runPromise(
      Effect.gen(function* () {
        const manager = yield* BotManager;
        yield* manager.sendMessage("bot_orchestrator", "Run triage and code review in parallel");
        let list = yield* manager.listTasks;
        for (
          let i = 0;
          i < 40 && (list.length < 2 || list.some((t) => t.status === "running"));
          i++
        ) {
          yield* Effect.sleep("10 millis");
          list = yield* manager.listTasks;
        }
        return list;
      }).pipe(Effect.provide(layer)),
    );

    expect(tasks.length).toBe(2);
    expect(tasks.every((t) => t.status === "needs_review")).toBe(true);
    expect(tasks.every((t) => t.delegatedByBotId === "bot_orchestrator")).toBe(true);
    const byBot = new Map(tasks.map((t) => [t.assignedBotId, t]));
    expect(byBot.get("bot_triage")?.resultText).toContain("Claude worker done");
    expect(byBot.get("bot_review")?.resultText).toContain("Gemini worker done");
  });

  test("all bots receive teammate roster in systemPrompt for cross-bot messaging", async () => {
    let capturedSystemPrompt = "";
    const capturingClaude: HarnessAdapter = {
      id: "claude",
      label: "Claude Code",
      isAvailable: Effect.succeed(true),
      startTurn: (input) => {
        capturedSystemPrompt = input.systemPrompt;
        return Effect.succeed({
          events: Stream.make({ type: "turn.completed" as const, summary: "sent" }),
          interrupt: () => Effect.void,
          respondApproval: () => Effect.void,
        });
      },
    };

    const layer = makeBotManagerLayer([capturingClaude], { persistPath: null });
    await Effect.runPromise(
      Effect.gen(function* () {
        const manager = yield* BotManager;
        yield* manager.sendMessage("bot_triage", "Send a message to Review Bot");
        yield* Effect.sleep("20 millis");
      }).pipe(Effect.provide(layer)),
    );

    expect(capturedSystemPrompt).toContain("Review Bot");
    expect(capturedSystemPrompt).toContain("```delegate");
  });

  test("acli Jira adapter parses auth, converts ADF, and imports queued tasks", async () => {
    const adf = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Problem" }] },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Folder move fails with " },
            { type: "text", text: "400" },
          ],
        },
      ],
    };
    expect(adfToPlainText(adf)).toBe("## Problem\n\nFolder move fails with 400");

    const mockCli = `
      const args = process.argv.slice(2);
      if (args.includes("auth") && args.includes("status")) {
        console.log("✓ Authenticated\\n  Site: example.atlassian.net\\n  Email: dev@example.com");
        process.exit(0);
      }
      if (args.includes("search")) {
        console.log(JSON.stringify([{
          key: "PROJ-42",
          fields: {
            summary: "Fix folder move",
            status: { name: "In Progress" },
            priority: { name: "High" },
            issuetype: { name: "Bug" },
            description: ${JSON.stringify(adf)},
          }
        }]));
        process.exit(0);
      }
    `;

    const jira = makeAcliJiraAdapter({ command: process.execPath, baseArgs: ["-e", mockCli] });
    const status = await Effect.runPromise(jira.getAuthStatus);
    expect(status.authenticated).toBe(true);
    expect(status.site).toBe("example.atlassian.net");
    expect(status.email).toBe("dev@example.com");

    const first = await Effect.runPromise(jira.searchWithStatus("assignee = currentUser()"));
    expect(first.cached).toBe(false);
    expect(first.issues.length).toBe(1);
    const issues = first.issues;
    expect(issues[0]?.key).toBe("PROJ-42");
    expect(issues[0]?.url).toBe("https://example.atlassian.net/browse/PROJ-42");
    expect(issues[0]?.description).toContain("Folder move fails with 400");

    const second = await Effect.runPromise(jira.searchWithStatus("assignee = currentUser()"));
    expect(second.cached).toBe(true);
    expect(second.issues.length).toBe(1);

    const refreshed = await Effect.runPromise(
      jira.searchWithStatus("assignee = currentUser()", { refresh: true }),
    );
    expect(refreshed.cached).toBe(false);

    const layer = makeBotManagerLayer([makeMockClaudeAdapter()], { persistPath: null });
    const { queued, started } = await Effect.runPromise(
      Effect.gen(function* () {
        const manager = yield* BotManager;
        const issue = issues[0]!;
        const queued = yield* manager.dispatchTask({
          title: `[${issue.key}] ${issue.summary}`,
          prompt: issue.description,
          assignedBotId: "bot_triage",
          externalKey: issue.key,
          ...(issue.url ? { externalUrl: issue.url } : {}),
          autoRun: false,
        });
        const started = yield* manager.runQueuedTask(queued.id);
        return { queued, started };
      }).pipe(Effect.provide(layer)),
    );

    expect(queued.status).toBe("queued");
    expect(queued.externalKey).toBe("PROJ-42");
    expect(started.status).toBe("running");
  });
});
