import * as http from "node:http";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Stream from "effect/Stream";
import type {
  CreateBotInput,
  CreateTaskInput,
  ImportClaudeSessionInput,
  UpdateBotInput,
} from "../shared/types.ts";
import { makeClaudeAdapter } from "./adapters/claude.ts";
import { makeGeminiAdapter } from "./adapters/gemini.ts";
import { makeAcliJiraAdapter } from "./adapters/jira.ts";
import type { ApprovalDecision } from "./adapters/types.ts";
import { BotManager, makeBotManagerLayer } from "./BotManager.ts";
import {
  buildPortableHandoffPrompt,
  formatBotAsExportBundle,
  formatBotAsMarkdown,
  listExternalClaudeSessions,
  loadExternalClaudeMessages,
  parseExportBundle,
} from "./conversationIO.ts";

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(body));
}

export function createBotsServer(port = Number(process.env.PORT ?? 4310)) {
  const layer = makeBotManagerLayer([makeClaudeAdapter(), makeGeminiAdapter()]);
  const jiraAdapter = makeAcliJiraAdapter();
  const runtime = ManagedRuntime.make(layer);

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const pathname = url.pathname;

    try {
      if (req.method === "GET" && pathname === "/api/bots") {
        const [bots, harnesses] = await runtime.runPromise(
          Effect.flatMap(BotManager, (m) => Effect.all([m.listBots, m.listHarnesses])),
        );
        return sendJson(res, 200, { bots, harnesses });
      }

      if (req.method === "POST" && pathname === "/api/bots") {
        const body = (await readJson(req)) as CreateBotInput;
        const bot = await runtime.runPromise(Effect.flatMap(BotManager, (m) => m.createBot(body)));
        return sendJson(res, 201, { bot });
      }

      const botPatchMatch = pathname.match(/^\/api\/bots\/([^/]+)$/);
      if (req.method === "PATCH" && botPatchMatch?.[1]) {
        const botId = decodeURIComponent(botPatchMatch[1]);
        const body = (await readJson(req)) as UpdateBotInput;
        const bot = await runtime.runPromise(
          Effect.flatMap(BotManager, (m) => m.updateBot(botId, body)),
        );
        return sendJson(res, 200, { bot });
      }

      if (req.method === "DELETE" && botPatchMatch?.[1]) {
        const botId = decodeURIComponent(botPatchMatch[1]);
        await runtime.runPromise(Effect.flatMap(BotManager, (m) => m.deleteBot(botId)));
        return sendJson(res, 200, { ok: true });
      }

      const msgMatch = pathname.match(/^\/api\/bots\/([^/]+)\/messages$/);
      if (req.method === "POST" && msgMatch?.[1]) {
        const botId = decodeURIComponent(msgMatch[1]);
        const body = (await readJson(req)) as { message?: string };
        const bot = await runtime.runPromise(
          Effect.flatMap(BotManager, (m) => m.sendMessage(botId, String(body.message ?? ""))),
        );
        return sendJson(res, 200, { bot });
      }

      const stopMatch = pathname.match(/^\/api\/bots\/([^/]+)\/stop$/);
      if (req.method === "POST" && stopMatch?.[1]) {
        const botId = decodeURIComponent(stopMatch[1]);
        await runtime.runPromise(Effect.flatMap(BotManager, (m) => m.stopBot(botId)));
        return sendJson(res, 200, { ok: true });
      }

      const resetMatch = pathname.match(/^\/api\/bots\/([^/]+)\/reset$/);
      if (req.method === "POST" && resetMatch?.[1]) {
        const botId = decodeURIComponent(resetMatch[1]);
        const bot = await runtime.runPromise(Effect.flatMap(BotManager, (m) => m.resetBot(botId)));
        return sendJson(res, 200, { bot });
      }

      const approvalMatch = pathname.match(/^\/api\/bots\/([^/]+)\/approvals\/([^/]+)$/);
      if (req.method === "POST" && approvalMatch?.[1] && approvalMatch[2]) {
        const botId = decodeURIComponent(approvalMatch[1]);
        const approvalId = decodeURIComponent(approvalMatch[2]);
        const body = (await readJson(req)) as { decision?: ApprovalDecision };
        await runtime.runPromise(
          Effect.flatMap(BotManager, (m) =>
            m.resolveApproval(botId, approvalId, body.decision ?? "deny"),
          ),
        );
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "GET" && pathname === "/api/import/claude-sessions") {
        const sessions = await listExternalClaudeSessions(25);
        return sendJson(res, 200, { sessions });
      }

      if (req.method === "POST" && pathname === "/api/import/claude-sessions") {
        const body = (await readJson(req)) as ImportClaudeSessionInput;
        const targetHarness = body.targetHarness ?? "claude";
        const messages = await loadExternalClaudeMessages(body.sessionId, body.cwd);
        const name = body.name?.trim() || `Imported (${body.sessionId.slice(0, 6)})`;
        const basePrompt = `You are ${name}. Continue helping the user with this imported conversation.`;
        const botCwd = body.cwd || process.cwd();
        const bot = await runtime.runPromise(
          Effect.flatMap(BotManager, (m) =>
            m.importBot({
              project: body.project?.trim() || path.basename(botCwd) || "clankerscode",
              name,
              role:
                targetHarness === "claude"
                  ? "Imported Claude Code session"
                  : "Converted from Claude Code (Gemini handoff)",
              systemPrompt:
                targetHarness === "claude"
                  ? basePrompt
                  : buildPortableHandoffPrompt(basePrompt, messages),
              avatar: targetHarness === "claude" ? "duck_ceo" : "octo_dev",
              accentColor: targetHarness === "claude" ? "#d97757" : "#4f8ff7",
              harness: targetHarness,
              model: targetHarness === "claude" ? "claude-haiku-5-5" : "gemini-4-neon",
              cwd: botCwd,
              mode: "plan",
              sessionId: targetHarness === "claude" ? body.sessionId : null,
              messages,
            }),
          ),
        );
        return sendJson(res, 201, { bot });
      }

      if (req.method === "POST" && pathname === "/api/import/bundle") {
        const raw = await readJson(req);
        const bundle = parseExportBundle(raw);
        const bot = await runtime.runPromise(
          Effect.flatMap(BotManager, (m) =>
            m.importBot({
              ...bundle.bot,
              mode: bundle.bot.mode ?? "plan",
            }),
          ),
        );
        return sendJson(res, 201, { bot });
      }

      const exportMatch = pathname.match(/^\/api\/bots\/([^/]+)\/export$/);
      if (req.method === "GET" && exportMatch?.[1]) {
        const botId = decodeURIComponent(exportMatch[1]);
        const format = url.searchParams.get("format") === "md" ? "md" : "json";
        const bot = await runtime.runPromise(Effect.flatMap(BotManager, (m) => m.getBot(botId)));
        const slug =
          bot.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "") || bot.id;
        if (format === "md") {
          res.writeHead(200, {
            "Content-Type": "text/markdown; charset=utf-8",
            "Content-Disposition": `attachment; filename="${slug}.md"`,
            "Access-Control-Allow-Origin": "*",
          });
          res.end(formatBotAsMarkdown(bot));
        } else {
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": `attachment; filename="${slug}.clankers.json"`,
            "Access-Control-Allow-Origin": "*",
          });
          res.end(JSON.stringify(formatBotAsExportBundle(bot), null, 2));
        }
        return;
      }

      if (req.method === "GET" && pathname === "/api/tasks") {
        const tasks = await runtime.runPromise(Effect.flatMap(BotManager, (m) => m.listTasks));
        return sendJson(res, 200, { tasks });
      }

      if (req.method === "POST" && pathname === "/api/tasks") {
        const body = (await readJson(req)) as CreateTaskInput;
        const task = await runtime.runPromise(
          Effect.flatMap(BotManager, (m) => m.dispatchTask(body)),
        );
        return sendJson(res, 201, { task });
      }

      const taskRunMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/run$/);
      if (req.method === "POST" && taskRunMatch?.[1]) {
        const taskId = decodeURIComponent(taskRunMatch[1]);
        const body = (await readJson(req)) as { assignedBotId?: string };
        const task = await runtime.runPromise(
          Effect.flatMap(BotManager, (m) => m.runQueuedTask(taskId, body.assignedBotId)),
        );
        return sendJson(res, 200, { task });
      }

      const taskReviewMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/review$/);
      if (req.method === "POST" && taskReviewMatch?.[1]) {
        const taskId = decodeURIComponent(taskReviewMatch[1]);
        const body = (await readJson(req)) as { action?: "done" | "reopen" };
        const task = await runtime.runPromise(
          Effect.flatMap(BotManager, (m) => m.reviewTask(taskId, body.action ?? "done")),
        );
        return sendJson(res, 200, { task });
      }

      const taskDeleteMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (req.method === "DELETE" && taskDeleteMatch?.[1]) {
        const taskId = decodeURIComponent(taskDeleteMatch[1]);
        await runtime.runPromise(Effect.flatMap(BotManager, (m) => m.deleteTask(taskId)));
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "GET" && pathname === "/api/jira/status") {
        const status = await Effect.runPromise(jiraAdapter.getAuthStatus);
        return sendJson(res, 200, { status });
      }

      if (req.method === "GET" && pathname === "/api/jira/issues") {
        const jql =
          url.searchParams.get("jql")?.trim() ||
          "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC";
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? 20) || 20));
        const status = await Effect.runPromise(jiraAdapter.getAuthStatus);
        if (!status.available || !status.authenticated) {
          return sendJson(res, 200, { status, issues: [] });
        }
        const issues = await Effect.runPromise(jiraAdapter.searchIssues(jql, limit));
        return sendJson(res, 200, { status, issues });
      }

      if (req.method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "Access-Control-Allow-Origin": "*",
        });

        const controller = new AbortController();
        req.on("close", () => controller.abort());

        void runtime
          .runPromise(
            Effect.gen(function* () {
              const manager = yield* BotManager;
              yield* manager.subscribeEvents.pipe(
                Stream.takeUntil(() => controller.signal.aborted),
                Stream.runForEach((ev) =>
                  Effect.sync(() => {
                    if (!controller.signal.aborted) {
                      res.write(`data: ${JSON.stringify(ev)}\n\n`);
                    }
                  }),
                ),
              );
            }),
          )
          .catch(() => {
            // Client disconnected
          });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  return {
    server,
    port,
    start: () =>
      new Promise<void>((resolve) => {
        server.listen(port, "127.0.0.1", () => resolve());
      }),
    stop: async () => {
      server.close();
      await runtime.dispose();
    },
  };
}
