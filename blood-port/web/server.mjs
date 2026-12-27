import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({
  options: {
    demo: { type: "boolean", default: false },
    host: { type: "string", default: process.env.HOST ?? "127.0.0.1" },
    port: { type: "string", default: process.env.PORT ?? "3000" },
  },
});

const root = fileURLToPath(new URL("..", import.meta.url));
const engine = resolve(root, process.env.BOARD_ENGINE ?? ".data/task-board");
const stateFile = resolve(root, process.env.BOARD_DATA ?? ".data/board.json");
const statuses = ["Todo", "InProgress", "InReview", "Blocked", "Done"];
const staticFiles = new Map([
  ["/", ["web/index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["web/app.js", "text/javascript; charset=utf-8"]],
  ["/style.css", ["web/style.css", "text/css; charset=utf-8"]],
  ["/mascot.svg", ["../src/ui/web/assets/clanker-mascot.svg", "image/svg+xml"]],
]);

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function command(tag, value) {
  return { [tag]: { 0: value } };
}

function runEngine(task, operation, now = Date.now()) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(engine, [], { stdio: ["pipe", "pipe", "pipe"], timeout: 5000 });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.resume();
    child.stdin.on("error", reject);
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        if (code !== 0) throw new Error("Blood engine exited unsuccessfully.");
        const response = JSON.parse(stdout);
        if (response.error) throw new RequestError(409, response.error);
        if (!response.task) throw new Error("Blood engine returned no task.");
        resolveResult(response);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify({ task, now, command: operation }));
  });
}

async function save(next) {
  await mkdir(dirname(stateFile), { recursive: true });
  const temporary = stateFile + ".tmp";
  await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
  await rename(temporary, stateFile);
}

async function load() {
  try {
    return JSON.parse(await readFile(stateFile, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return options.demo ? seedBoard() : { nextId: 1, tasks: [] };
  }
}

async function seedBoard() {
  const samples = [
    ["Add retry backoff to the event stream", "Reconnect after transient failures without replaying acknowledged events.", "Todo"],
    ["Document the local setup", "Write a short setup guide for contributors working across both harnesses.", "Todo"],
    ["Normalize harness event payloads", "Map provider-specific tool and message events to the shared event schema.", "InProgress", "Builder"],
    ["Verify work-task settlement", "Check that late reports are preserved when a previous run exits.", "InReview", "Reviewer"],
    ["Retry Jira project sync", "The mirror needs workspace credentials before sync can finish.", "Blocked", "Builder"],
    ["Port the work-task state machine", "Move task transitions and activity tracking into Blood.", "Done", "Builder"],
    ["Add the first parity checks", "Cover dispatch ordering, stale runs, and terminal outcomes.", "Done", "Reviewer"],
  ];
  const tasks = [];
  for (const [index, [title, description, status, bot]] of samples.entries()) {
    const id = "wt-" + (index + 1);
    const now = Date.now() - (samples.length - index) * 1000 * 60 * 7;
    let { task } = await runEngine(null, command("Create", { id, title, description }), now);
    if (bot) ({ task } = await runEngine(task, command("Dispatch", { bot, run: "demo-" + id }), now + 1000));
    if (status !== task.status) {
      ({ task } = await runEngine(task, command("Report", { status, details: null, note: null }), now + 2000));
    }
    tasks.push(task);
  }
  const result = { nextId: tasks.length + 1, tasks };
  await save(result);
  return result;
}

let state = await load();
let pending = Promise.resolve();

function text(value, label, max, required = false) {
  if (typeof value !== "string" || value.length > max || (required && !value.trim())) {
    throw new RequestError(400, label + " is required or exceeds " + max + " characters.");
  }
  return value.trim();
}

async function readBody(request) {
  if (!/^application\/json(?:;.*)?$/i.test(request.headers["content-type"] ?? "")) {
    throw new RequestError(415, "Send an application/json request.");
  }
  let body = "";
  request.setEncoding("utf8");
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 20_000) throw new RequestError(413, "Request body is too large.");
  }
  try {
    const value = JSON.parse(body);
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new RequestError(400, "Invalid request body.");
  }
}

async function mutate(id, action, body) {
  const current = id ? state.tasks.find((task) => task.id === id) : null;
  if (id && !current) throw new RequestError(404, "Work task not found.");
  let operation;
  switch (action) {
    case "create":
      operation = command("Create", {
        id: "wt-" + state.nextId,
        title: text(body.title, "Title", 120, true),
        description: text(body.description, "Description", 4000),
      });
      break;
    case "dispatch":
      operation = command("Dispatch", {
        bot: text(body.bot, "Bot name", 48, true),
        run: "run-" + randomUUID().slice(0, 12),
      });
      break;
    case "report": {
      if (!statuses.includes(body.status)) throw new RequestError(400, "Choose a valid task status.");
      operation = command("Report", {
        status: body.status,
        details: text(body.details, "Report", 4000),
        note: text(body.note, "Note", 1000) || null,
      });
      break;
    }
    case "settle": {
      const run = current.activity.findLast((item) => item.Dispatched)?.Dispatched[0].run_id.value;
      if (!run || run !== body.run) throw new RequestError(409, "This run is no longer active.");
      if (!["Done", "Failed", "Cancelled"].includes(body.outcome)) {
        throw new RequestError(400, "Choose a valid run outcome.");
      }
      const outcome = body.outcome === "Failed"
        ? command("Failed", text(body.error, "Failure reason", 1000, true))
        : body.outcome;
      operation = command("Settle", { run, outcome });
      break;
    }
  }
  const { task, summary } = await runEngine(current, operation);
  const next = current
    ? { ...state, tasks: state.tasks.map((item) => item.id === id ? task : item) }
    : { nextId: state.nextId + 1, tasks: [...state.tasks, task] };
  await save(next);
  state = next;
  return { task, summary };
}

function send(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'");
  try {
    const path = new URL(request.url, "http://localhost").pathname;
    if (request.method === "GET" && staticFiles.has(path)) {
      const [file, type] = staticFiles.get(path);
      const content = await readFile(resolve(root, file));
      response.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
      response.end(content);
      return;
    }
    if (path === "/api/tasks" && request.method === "GET") {
      send(response, 200, { tasks: state.tasks });
      return;
    }
    const match = /^\/api\/tasks\/(wt-\d+)\/(dispatch|report|settle)$/.exec(path);
    if (request.method === "POST" && (path === "/api/tasks" || match)) {
      const body = await readBody(request);
      const update = pending.then(() => mutate(match?.[1], match?.[2] ?? "create", body));
      pending = update.catch(() => {});
      send(response, match ? 200 : 201, await update);
      return;
    }
    send(response, 404, { error: "Page not found." });
  } catch (error) {
    if (error instanceof RequestError) {
      send(response, error.status, { error: error.message });
    } else {
      console.error(error);
      send(response, 500, { error: "Could not update the board. Check the local server." });
    }
  }
});

server.listen(Number(options.port), options.host);
