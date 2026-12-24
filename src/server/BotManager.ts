import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type {
  BotMessage,
  BotRecord,
  BotWireEvent,
  CreateBotInput,
  CreateTaskInput,
  HarnessId,
  HarnessStatus,
  TaskRecord,
  UpdateBotInput,
} from "../shared/types.ts";
import {
  AdapterError,
  type ActiveTurnHandle,
  type AdapterEvent,
  type ApprovalDecision,
  type HarnessAdapter,
} from "./adapters/types.ts";
import {
  buildDelegationSystemPrompt,
  parseDelegationBlocks,
  summarizeResult,
} from "./delegation.ts";

export class BotManagerError extends Schema.TaggedError<BotManagerError>()("BotManagerError", {
  message: Schema.String,
}) {}

export interface BotManagerConfig {
  readonly persistPath?: string | null;
  readonly defaultCwd?: string;
}

export interface ImportBotInput {
  readonly project?: string;
  readonly name: string;
  readonly role: string;
  readonly systemPrompt: string;
  readonly avatar: string;
  readonly accentColor: string;
  readonly harness: HarnessId;
  readonly model: string;
  readonly cwd: string;
  readonly mode: BotRecord["mode"];
  readonly sessionId: string | null;
  readonly messages: ReadonlyArray<BotMessage>;
}

export class BotManager extends Context.Service<
  BotManager,
  {
    readonly listBots: Effect.Effect<ReadonlyArray<BotRecord>>;
    readonly listHarnesses: Effect.Effect<ReadonlyArray<HarnessStatus>>;
    readonly getBot: (botId: string) => Effect.Effect<BotRecord, BotManagerError>;
    readonly createBot: (input: CreateBotInput) => Effect.Effect<BotRecord>;
    readonly importBot: (input: ImportBotInput) => Effect.Effect<BotRecord>;
    readonly updateBot: (
      botId: string,
      input: UpdateBotInput,
    ) => Effect.Effect<BotRecord, BotManagerError>;
    readonly deleteBot: (botId: string) => Effect.Effect<void, BotManagerError>;
    readonly sendMessage: (
      botId: string,
      text: string,
    ) => Effect.Effect<BotRecord, BotManagerError | AdapterError>;
    readonly stopBot: (botId: string) => Effect.Effect<void, BotManagerError>;
    readonly resetBot: (botId: string) => Effect.Effect<BotRecord, BotManagerError>;
    readonly resolveApproval: (
      botId: string,
      approvalId: string,
      decision: ApprovalDecision,
    ) => Effect.Effect<void, BotManagerError>;
    readonly listTasks: Effect.Effect<ReadonlyArray<TaskRecord>>;
    readonly dispatchTask: (
      input: CreateTaskInput,
    ) => Effect.Effect<TaskRecord, BotManagerError | AdapterError>;
    readonly runQueuedTask: (
      taskId: string,
      assignedBotId?: string,
    ) => Effect.Effect<TaskRecord, BotManagerError | AdapterError>;
    readonly reviewTask: (
      taskId: string,
      action: "done" | "reopen",
    ) => Effect.Effect<TaskRecord, BotManagerError>;
    readonly deleteTask: (taskId: string) => Effect.Effect<void, BotManagerError>;
    readonly subscribeEvents: Stream.Stream<BotWireEvent>;
  }
>()("@clankers/BotManager") {}

function makeStarterBots(defaultCwd: string): ReadonlyArray<BotRecord> {
  const now = new Date().toISOString();
  return [
    {
      id: "bot_orchestrator",
      project: "clankerscode",
      name: "Orchestrator",
      role: "Orchestrator — delegates parallel work",
      systemPrompt:
        "You are the lead Orchestrator. Break complex requests into crisp parallel subtasks for your worker bots so your own context stays lean.",
      avatar: "tin_clanker",
      accentColor: "#3b82f6",
      harness: "claude",
      model: "claude-sonnet-4-6",
      cwd: defaultCwd,
      mode: "plan",
      status: "idle",
      sessionId: null,
      lastPreview: "Ready to delegate tasks",
      updatedAt: now,
      messages: [],
      pendingApprovals: [],
      error: null,
    },
    {
      id: "bot_triage",
      project: "clankerscode",
      name: "Triage Bot",
      role: "Bug triage & quick diagnosis",
      systemPrompt:
        "You are Triage Bot. Reproduce issues, pinpoint root causes quickly, and report crisp findings.",
      avatar: "duck_ceo",
      accentColor: "#f59e0b",
      harness: "claude",
      model: "claude-haiku-5-5",
      cwd: defaultCwd,
      mode: "plan",
      status: "idle",
      sessionId: null,
      lastPreview: "Ready to triage issues",
      updatedAt: now,
      messages: [],
      pendingApprovals: [],
      error: null,
    },
    {
      id: "bot_review",
      project: "clankerscode",
      name: "Review Bot",
      role: "Strict Effect-TS & code reviewer",
      systemPrompt:
        "You are Review Bot. Review diffs and designs for correctness, Effect v4 idioms, and edge cases.",
      avatar: "octo_dev",
      accentColor: "#ec4899",
      harness: "gemini",
      model: "gemini-4-neon",
      cwd: defaultCwd,
      mode: "plan",
      status: "idle",
      sessionId: null,
      lastPreview: "Ready for reviews",
      updatedAt: now,
      messages: [],
      pendingApprovals: [],
      error: null,
    },
    {
      id: "bot_architect",
      project: "clankerscode",
      name: "Architect Bot",
      role: "System design & planning",
      systemPrompt:
        "You are Architect Bot. Keep designs minimal, push complexity to adapter boundaries, and fight bloat.",
      avatar: "fox_arch",
      accentColor: "#f97316",
      harness: "claude",
      model: "claude-sonnet-4-6",
      cwd: defaultCwd,
      mode: "plan",
      status: "idle",
      sessionId: null,
      lastPreview: "Ready to design systems",
      updatedAt: now,
      messages: [],
      pendingApprovals: [],
      error: null,
    },
    {
      id: "bot_docs",
      project: "sandbox-lab",
      name: "Docs Bot",
      role: "Concise docs & specs",
      systemPrompt:
        "You are Docs Bot. Write clear, scannable specs and docs without filler or drift.",
      avatar: "owl_docs",
      accentColor: "#8b5cf6",
      harness: "gemini",
      model: "gemini-4-neon",
      cwd: defaultCwd,
      mode: "plan",
      status: "idle",
      sessionId: null,
      lastPreview: "Ready to write docs",
      updatedAt: now,
      messages: [],
      pendingApprovals: [],
      error: null,
    },
  ];
}

function loadPersistedBots(persistPath: string | null, defaultCwd: string): Map<string, BotRecord> {
  if (persistPath && fs.existsSync(persistPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(persistPath, "utf8")) as ReadonlyArray<BotRecord>;
      if (Array.isArray(raw) && raw.length > 0) {
        return new Map(
          raw.map((b) => [
            b.id,
            {
              ...b,
              project: b.project || path.basename(b.cwd || defaultCwd) || "clankerscode",
              status: b.status === "running" || b.status === "waiting_approval" ? "idle" : b.status,
              pendingApprovals: [],
            },
          ]),
        );
      }
    } catch {
      // Fall back to starter bots if file is corrupt
    }
  }
  return new Map(makeStarterBots(defaultCwd).map((b) => [b.id, b]));
}

function savePersistedBots(persistPath: string | null, map: ReadonlyMap<string, BotRecord>) {
  if (!persistPath) return;
  try {
    fs.mkdirSync(path.dirname(persistPath), { recursive: true });
    fs.writeFileSync(persistPath, JSON.stringify(Array.from(map.values()), null, 2));
  } catch {
    // Best-effort persistence
  }
}

function loadPersistedTasks(persistPath: string | null): Map<string, TaskRecord> {
  if (persistPath && fs.existsSync(persistPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(persistPath, "utf8")) as ReadonlyArray<TaskRecord>;
      if (Array.isArray(raw)) {
        return new Map(
          raw.map((t) => [
            t.id,
            {
              ...t,
              status: t.status === "running" || t.status === "queued" ? "error" : t.status,
              error:
                t.status === "running" || t.status === "queued"
                  ? "Interrupted by server restart"
                  : t.error,
            },
          ]),
        );
      }
    } catch {
      // Ignore corrupt tasks file
    }
  }
  return new Map();
}

function savePersistedTasks(persistPath: string | null, map: ReadonlyMap<string, TaskRecord>) {
  if (!persistPath) return;
  try {
    fs.mkdirSync(path.dirname(persistPath), { recursive: true });
    fs.writeFileSync(persistPath, JSON.stringify(Array.from(map.values()), null, 2));
  } catch {
    // Best-effort persistence
  }
}

export function makeBotManagerLayer(
  adapters: ReadonlyArray<HarnessAdapter>,
  config: BotManagerConfig = {},
) {
  const defaultCwd = config.defaultCwd ?? process.cwd();
  const persistPath =
    config.persistPath === undefined
      ? path.join(defaultCwd, ".clankers", "bots.json")
      : config.persistPath;
  const tasksPersistPath = persistPath ? path.join(path.dirname(persistPath), "tasks.json") : null;
  const adapterById = new Map<HarnessId, HarnessAdapter>(adapters.map((a) => [a.id, a]));

  return Layer.effect(
    BotManager,
    Effect.gen(function* () {
      const botsRef = yield* Ref.make(loadPersistedBots(persistPath, defaultCwd));
      const tasksRef = yield* Ref.make(loadPersistedTasks(tasksPersistPath));
      const pubsub = yield* PubSub.unbounded<BotWireEvent>();
      const fiberMap = yield* FiberMap.make<string>();
      const activeHandles = new Map<string, ActiveTurnHandle>();

      const sortTasks = (map: ReadonlyMap<string, TaskRecord>): ReadonlyArray<TaskRecord> =>
        Array.from(map.values()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

      const updateTaskRecord = (
        taskId: string,
        updater: (task: TaskRecord) => TaskRecord,
      ): Effect.Effect<TaskRecord | undefined> =>
        Effect.gen(function* () {
          let updated: TaskRecord | undefined;
          let snapshot: Map<string, TaskRecord> | undefined;
          yield* Ref.update(tasksRef, (map) => {
            const current = map.get(taskId);
            if (!current) return map;
            updated = updater(current);
            const next = new Map(map);
            next.set(taskId, updated);
            snapshot = next;
            return next;
          });
          if (updated && snapshot) {
            savePersistedTasks(tasksPersistPath, snapshot);
            yield* PubSub.publish(pubsub, { type: "task.updated", task: updated });
          }
          return updated;
        });

      const listHarnesses: Effect.Effect<ReadonlyArray<HarnessStatus>> = Effect.forEach(
        adapters,
        (a) =>
          a.isAvailable.pipe(
            Effect.map((available): HarnessStatus => ({ id: a.id, label: a.label, available })),
          ),
      );

      const getBot = (botId: string): Effect.Effect<BotRecord, BotManagerError> =>
        Ref.get(botsRef).pipe(
          Effect.flatMap((map) => {
            const bot = map.get(botId);
            return bot
              ? Effect.succeed(bot)
              : Effect.fail(new BotManagerError({ message: `Bot ${botId} not found` }));
          }),
        );

      const updateBotRecord = (
        botId: string,
        updater: (bot: BotRecord) => BotRecord,
      ): Effect.Effect<BotRecord | undefined> =>
        Effect.gen(function* () {
          let updated: BotRecord | undefined;
          let snapshot: Map<string, BotRecord> | undefined;
          yield* Ref.update(botsRef, (map) => {
            const current = map.get(botId);
            if (!current) return map;
            updated = updater(current);
            const next = new Map(map);
            next.set(botId, updated);
            snapshot = next;
            return next;
          });
          if (updated && snapshot) {
            savePersistedBots(persistPath, snapshot);
            yield* PubSub.publish(pubsub, { type: "bot.updated", bot: updated });
          }
          return updated;
        });

      const applyTurnEvent = (
        botId: string,
        assistantMessageId: string,
        event: AdapterEvent,
        linkedTaskId?: string,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          const now = new Date().toISOString();
          switch (event.type) {
            case "session.init": {
              yield* updateBotRecord(botId, (b) => ({
                ...b,
                sessionId: event.sessionId,
                updatedAt: now,
              }));
              break;
            }
            case "text.delta": {
              yield* PubSub.publish(pubsub, {
                type: "bot.delta",
                botId,
                messageId: assistantMessageId,
                text: event.text,
              });
              yield* Ref.update(botsRef, (map) => {
                const b = map.get(botId);
                if (!b) return map;
                const nextMessages = b.messages.map((m) =>
                  m.id === assistantMessageId ? { ...m, text: m.text + event.text } : m,
                );
                const latestText =
                  nextMessages.find((m) => m.id === assistantMessageId)?.text ?? "";
                const next = new Map(map);
                next.set(botId, {
                  ...b,
                  messages: nextMessages,
                  lastPreview: latestText.trim().split("\n").pop()?.slice(0, 80) || b.lastPreview,
                  updatedAt: now,
                });
                return next;
              });
              break;
            }
            case "tool.started": {
              yield* updateBotRecord(botId, (b) => ({
                ...b,
                messages: b.messages.map((m) =>
                  m.id === assistantMessageId
                    ? {
                        ...m,
                        toolCalls: [
                          ...m.toolCalls,
                          {
                            id: event.toolCallId,
                            name: event.name,
                            status: "running",
                            ...(event.detail !== undefined ? { detail: event.detail } : {}),
                          },
                        ],
                      }
                    : m,
                ),
                updatedAt: now,
              }));
              break;
            }
            case "tool.completed": {
              yield* updateBotRecord(botId, (b) => ({
                ...b,
                messages: b.messages.map((m) =>
                  m.id === assistantMessageId
                    ? {
                        ...m,
                        toolCalls: m.toolCalls.map((tc) =>
                          tc.id === event.toolCallId
                            ? { ...tc, status: event.isError ? "error" : "done" }
                            : tc,
                        ),
                      }
                    : m,
                ),
                updatedAt: now,
              }));
              break;
            }
            case "approval.requested": {
              yield* updateBotRecord(botId, (b) => ({
                ...b,
                status: "waiting_approval",
                pendingApprovals: [...b.pendingApprovals, event.approval],
                lastPreview: `Approval: ${event.approval.toolName}`,
                updatedAt: now,
              }));
              break;
            }
            case "turn.completed": {
              let completedText = event.summary;
              yield* updateBotRecord(botId, (b) => {
                const messages = b.messages.map((m) => {
                  if (m.id !== assistantMessageId) return m;
                  const finalText = m.text || event.summary;
                  completedText = finalText;
                  return {
                    ...m,
                    text: finalText,
                    ...(event.costUsd !== undefined ? { costUsd: event.costUsd } : {}),
                  };
                });
                const finalMsg = messages.find((m) => m.id === assistantMessageId);
                return {
                  ...b,
                  status: "idle",
                  pendingApprovals: [],
                  messages,
                  lastPreview: finalMsg?.text.trim().split("\n").pop()?.slice(0, 80) || b.role,
                  updatedAt: now,
                };
              });

              if (linkedTaskId) {
                yield* updateTaskRecord(linkedTaskId, (t) => ({
                  ...t,
                  status: "needs_review",
                  resultText: completedText,
                  summary: summarizeResult(completedText),
                  error: null,
                  updatedAt: now,
                }));
              }

              const directives = parseDelegationBlocks(completedText);
              if (directives.length > 0) {
                const allBots = yield* Ref.get(botsRef).pipe(
                  Effect.map((m) => Array.from(m.values())),
                );
                for (const directive of directives) {
                  const needle = directive.bot.toLowerCase();
                  const target = allBots.find(
                    (candidate) =>
                      candidate.id !== botId &&
                      (candidate.id === directive.bot || candidate.name.toLowerCase() === needle),
                  );
                  if (target) {
                    yield* FiberMap.run(
                      fiberMap,
                      `delegate_${crypto.randomUUID().slice(0, 8)}`,
                      dispatchTask({
                        title: directive.title,
                        prompt: directive.prompt,
                        assignedBotId: target.id,
                        delegatedByBotId: botId,
                      }).pipe(Effect.ignore),
                    );
                  }
                }
              }
              break;
            }
            case "turn.failed": {
              yield* updateBotRecord(botId, (b) => ({
                ...b,
                status: "error",
                error: event.error,
                pendingApprovals: [],
                lastPreview: `Error: ${event.error.slice(0, 60)}`,
                updatedAt: now,
              }));
              if (linkedTaskId) {
                yield* updateTaskRecord(linkedTaskId, (t) => ({
                  ...t,
                  status: "error",
                  error: event.error,
                  summary: `Failed: ${event.error.slice(0, 120)}`,
                  updatedAt: now,
                }));
              }
              break;
            }
          }
        });

      const startBotTurn = (
        botId: string,
        text: string,
        linkedTaskId?: string,
      ): Effect.Effect<BotRecord, BotManagerError | AdapterError> =>
        Effect.gen(function* () {
          const bot = yield* getBot(botId);
          if (bot.status === "running" || bot.status === "waiting_approval") {
            return yield* Effect.fail(
              new BotManagerError({ message: `${bot.name} is already busy` }),
            );
          }
          const adapter = adapterById.get(bot.harness);
          if (!adapter) {
            return yield* Effect.fail(
              new AdapterError({
                harness: bot.harness,
                message: `Unknown harness: ${bot.harness}`,
              }),
            );
          }

          const now = new Date().toISOString();
          const userMsg: BotMessage = {
            id: `msg_${crypto.randomUUID().slice(0, 8)}`,
            role: "user",
            text,
            toolCalls: [],
            createdAt: now,
          };
          const assistantMsgId = `msg_${crypto.randomUUID().slice(0, 8)}`;
          const assistantMsg: BotMessage = {
            id: assistantMsgId,
            role: "assistant",
            text: "",
            toolCalls: [],
            createdAt: now,
          };

          const updated = yield* updateBotRecord(botId, (b) => ({
            ...b,
            status: "running",
            error: null,
            pendingApprovals: [],
            messages: [...b.messages, userMsg, assistantMsg],
            lastPreview: text.slice(0, 80),
            updatedAt: now,
          }));

          const allBots = yield* Ref.get(botsRef).pipe(Effect.map((m) => Array.from(m.values())));
          const effectivePrompt = buildDelegationSystemPrompt(
            bot.systemPrompt,
            allBots.filter((b) => b.id !== botId),
          );

          const handle = yield* adapter.startTurn({
            botId,
            prompt: text,
            systemPrompt: effectivePrompt,
            model: bot.model,
            cwd: bot.cwd,
            mode: bot.mode,
            sessionId: bot.sessionId,
          });
          activeHandles.set(botId, handle);

          const turnFiber = handle.events.pipe(
            Stream.takeUntil((ev) => ev.type === "turn.completed" || ev.type === "turn.failed"),
            Stream.runForEach((ev) => applyTurnEvent(botId, assistantMsgId, ev, linkedTaskId)),
            Effect.ensuring(
              Effect.sync(() => {
                activeHandles.delete(botId);
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                yield* updateBotRecord(botId, (b) =>
                  b.status === "running" || b.status === "waiting_approval"
                    ? {
                        ...b,
                        status: "error",
                        error: String(cause),
                        pendingApprovals: [],
                        updatedAt: new Date().toISOString(),
                      }
                    : b,
                );
                if (linkedTaskId) {
                  yield* updateTaskRecord(linkedTaskId, (t) =>
                    t.status === "running"
                      ? {
                          ...t,
                          status: "error",
                          error: String(cause),
                          summary: `Failed: ${String(cause).slice(0, 120)}`,
                          updatedAt: new Date().toISOString(),
                        }
                      : t,
                  );
                }
              }),
            ),
          );

          yield* FiberMap.run(fiberMap, botId, turnFiber);
          return updated ?? bot;
        });

      const dispatchTask = (
        input: CreateTaskInput,
      ): Effect.Effect<TaskRecord, BotManagerError | AdapterError> =>
        Effect.gen(function* () {
          const targetBot = yield* getBot(input.assignedBotId);
          const now = new Date().toISOString();
          const shouldRun = input.autoRun !== false;
          const task: TaskRecord = {
            id: `task_${crypto.randomUUID().slice(0, 8)}`,
            title: input.title.trim(),
            prompt: input.prompt.trim(),
            project: targetBot.project,
            assignedBotId: targetBot.id,
            delegatedByBotId: input.delegatedByBotId ?? null,
            ...(input.externalKey !== undefined ? { externalKey: input.externalKey } : {}),
            ...(input.externalUrl !== undefined ? { externalUrl: input.externalUrl } : {}),
            status: shouldRun ? "running" : "queued",
            summary: shouldRun
              ? "In progress..."
              : input.externalKey
                ? `Imported ${input.externalKey} — ready to start`
                : "Queued — ready to start",
            resultText: "",
            error: null,
            createdAt: now,
            updatedAt: now,
            reviewedAt: null,
          };

          let snapshot: Map<string, TaskRecord> | undefined;
          yield* Ref.update(tasksRef, (map) => {
            const next = new Map(map);
            next.set(task.id, task);
            snapshot = next;
            return next;
          });
          if (snapshot) savePersistedTasks(tasksPersistPath, snapshot);
          yield* PubSub.publish(pubsub, { type: "task.updated", task });

          if (shouldRun) {
            yield* startBotTurn(targetBot.id, task.prompt, task.id).pipe(
              Effect.tapError((err) =>
                updateTaskRecord(task.id, (t) => ({
                  ...t,
                  status: "error",
                  error: err.message,
                  summary: `Failed to start: ${err.message}`,
                  updatedAt: new Date().toISOString(),
                })),
              ),
            );
          }

          return task;
        });

      const runQueuedTask = (
        taskId: string,
        assignedBotId?: string,
      ): Effect.Effect<TaskRecord, BotManagerError | AdapterError> =>
        Effect.gen(function* () {
          const existing = yield* Ref.get(tasksRef).pipe(
            Effect.flatMap((m) => {
              const t = m.get(taskId);
              return t
                ? Effect.succeed(t)
                : Effect.fail(new BotManagerError({ message: `Task ${taskId} not found` }));
            }),
          );
          const targetBotId = assignedBotId?.trim() || existing.assignedBotId;
          const targetBot = yield* getBot(targetBotId);
          const now = new Date().toISOString();
          const runningTask = yield* updateTaskRecord(taskId, (t) => ({
            ...t,
            assignedBotId: targetBot.id,
            project: targetBot.project,
            status: "running",
            summary: "In progress...",
            error: null,
            updatedAt: now,
          }));
          yield* startBotTurn(targetBot.id, existing.prompt, taskId).pipe(
            Effect.tapError((err) =>
              updateTaskRecord(taskId, (t) => ({
                ...t,
                status: "error",
                error: err.message,
                summary: `Failed to start: ${err.message}`,
                updatedAt: new Date().toISOString(),
              })),
            ),
          );
          return runningTask ?? existing;
        });

      return {
        listBots: Ref.get(botsRef).pipe(Effect.map((m) => Array.from(m.values()))),
        listHarnesses,
        getBot,
        createBot: (input) =>
          Effect.gen(function* () {
            const now = new Date().toISOString();
            const botCwd = input.cwd?.trim() || defaultCwd;
            const bot: BotRecord = {
              id: `bot_${crypto.randomUUID().slice(0, 8)}`,
              project: input.project?.trim() || path.basename(botCwd) || "clankerscode",
              name: input.name.trim(),
              role: input.role.trim(),
              systemPrompt:
                input.systemPrompt?.trim() ||
                `You are ${input.name.trim()}. Role: ${input.role.trim()}.`,
              avatar: input.avatar || "tin_clanker",
              accentColor: input.accentColor || "#58a6ff",
              harness: input.harness,
              model:
                input.model || (input.harness === "claude" ? "claude-haiku-5-5" : "gemini-4-neon"),
              cwd: botCwd,
              mode: input.mode ?? "plan",
              status: "idle",
              sessionId: null,
              lastPreview: input.role.trim(),
              updatedAt: now,
              messages: [],
              pendingApprovals: [],
              error: null,
            };
            let snapshot: Map<string, BotRecord> | undefined;
            yield* Ref.update(botsRef, (map) => {
              const next = new Map(map);
              next.set(bot.id, bot);
              snapshot = next;
              return next;
            });
            if (snapshot) savePersistedBots(persistPath, snapshot);
            yield* PubSub.publish(pubsub, { type: "bot.updated", bot });
            return bot;
          }),
        importBot: (input) =>
          Effect.gen(function* () {
            const now = new Date().toISOString();
            const lastMsg = input.messages.at(-1);
            const bot: BotRecord = {
              id: `bot_${crypto.randomUUID().slice(0, 8)}`,
              project: input.project?.trim() || path.basename(input.cwd) || "clankerscode",
              name: input.name.trim(),
              role: input.role.trim(),
              systemPrompt: input.systemPrompt,
              avatar: input.avatar,
              accentColor: input.accentColor,
              harness: input.harness,
              model: input.model,
              cwd: input.cwd,
              mode: input.mode,
              status: "idle",
              sessionId: input.sessionId,
              lastPreview:
                lastMsg?.text.trim().split("\n").pop()?.slice(0, 80) ||
                `Imported (${input.messages.length} msgs)`,
              updatedAt: now,
              messages: input.messages,
              pendingApprovals: [],
              error: null,
            };
            let snapshot: Map<string, BotRecord> | undefined;
            yield* Ref.update(botsRef, (map) => {
              const next = new Map(map);
              next.set(bot.id, bot);
              snapshot = next;
              return next;
            });
            if (snapshot) savePersistedBots(persistPath, snapshot);
            yield* PubSub.publish(pubsub, { type: "bot.updated", bot });
            return bot;
          }),
        updateBot: (botId, input) =>
          Effect.gen(function* () {
            const existing = yield* getBot(botId);
            const harnessChanged =
              input.harness !== undefined && input.harness !== existing.harness;
            if (harnessChanged) {
              const prevAdapter = adapterById.get(existing.harness);
              if (prevAdapter?.closeSession) {
                yield* prevAdapter.closeSession(botId);
              }
            }
            const updated = yield* updateBotRecord(botId, (b) => ({
              ...b,
              ...(input.project !== undefined ? { project: input.project } : {}),
              ...(input.harness !== undefined ? { harness: input.harness } : {}),
              ...(input.model !== undefined ? { model: input.model } : {}),
              ...(input.mode !== undefined ? { mode: input.mode } : {}),
              ...(input.role !== undefined ? { role: input.role } : {}),
              ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
              ...(harnessChanged ? { sessionId: null } : {}),
              updatedAt: new Date().toISOString(),
            }));
            return updated ?? existing;
          }),
        deleteBot: (botId) =>
          Effect.gen(function* () {
            const existing = yield* getBot(botId);
            const handle = activeHandles.get(botId);
            if (handle) {
              yield* handle.interrupt();
              activeHandles.delete(botId);
            }
            yield* FiberMap.remove(fiberMap, botId);
            const adapter = adapterById.get(existing.harness);
            if (adapter?.closeSession) {
              yield* adapter.closeSession(botId);
            }
            let snapshot: Map<string, BotRecord> | undefined;
            yield* Ref.update(botsRef, (map) => {
              const next = new Map(map);
              next.delete(botId);
              snapshot = next;
              return next;
            });
            if (snapshot) savePersistedBots(persistPath, snapshot);
            yield* PubSub.publish(pubsub, { type: "bot.deleted", botId });
          }),
        sendMessage: (botId, text) => startBotTurn(botId, text),
        stopBot: (botId) =>
          Effect.gen(function* () {
            yield* getBot(botId);
            const handle = activeHandles.get(botId);
            if (handle) {
              yield* handle.interrupt();
              activeHandles.delete(botId);
            }
            yield* FiberMap.remove(fiberMap, botId);
            yield* updateBotRecord(botId, (b) => ({
              ...b,
              status: "idle",
              pendingApprovals: [],
              updatedAt: new Date().toISOString(),
            }));
          }),
        resetBot: (botId) =>
          Effect.gen(function* () {
            const bot = yield* getBot(botId);
            const handle = activeHandles.get(botId);
            if (handle) {
              yield* handle.interrupt();
              activeHandles.delete(botId);
            }
            yield* FiberMap.remove(fiberMap, botId);
            const adapter = adapterById.get(bot.harness);
            if (adapter?.closeSession) {
              yield* adapter.closeSession(botId);
            }
            const updated = yield* updateBotRecord(botId, (b) => ({
              ...b,
              status: "idle",
              sessionId: null,
              messages: [],
              pendingApprovals: [],
              error: null,
              lastPreview: b.role,
              updatedAt: new Date().toISOString(),
            }));
            return updated ?? bot;
          }),
        resolveApproval: (botId, approvalId, decision) =>
          Effect.gen(function* () {
            yield* getBot(botId);
            const handle = activeHandles.get(botId);
            if (!handle) {
              return yield* Effect.fail(
                new BotManagerError({ message: `No active turn for bot ${botId}` }),
              );
            }
            yield* handle.respondApproval(approvalId, decision);
            yield* updateBotRecord(botId, (b) => {
              const remaining = b.pendingApprovals.filter((a) => a.id !== approvalId);
              return {
                ...b,
                pendingApprovals: remaining,
                status: remaining.length === 0 ? "running" : "waiting_approval",
                updatedAt: new Date().toISOString(),
              };
            });
          }),
        listTasks: Ref.get(tasksRef).pipe(Effect.map(sortTasks)),
        dispatchTask,
        runQueuedTask,
        reviewTask: (taskId, action) =>
          Effect.gen(function* () {
            const existing = yield* Ref.get(tasksRef).pipe(
              Effect.flatMap((m) => {
                const task = m.get(taskId);
                return task
                  ? Effect.succeed(task)
                  : Effect.fail(new BotManagerError({ message: `Task ${taskId} not found` }));
              }),
            );
            const now = new Date().toISOString();
            const updated = yield* updateTaskRecord(taskId, (t) => ({
              ...t,
              status: action === "done" ? "done" : "needs_review",
              reviewedAt: action === "done" ? now : null,
              updatedAt: now,
            }));
            return updated ?? existing;
          }),
        deleteTask: (taskId) =>
          Effect.gen(function* () {
            const exists = yield* Ref.get(tasksRef).pipe(Effect.map((m) => m.has(taskId)));
            if (!exists) {
              return yield* Effect.fail(
                new BotManagerError({ message: `Task ${taskId} not found` }),
              );
            }
            let snapshot: Map<string, TaskRecord> | undefined;
            yield* Ref.update(tasksRef, (map) => {
              const next = new Map(map);
              next.delete(taskId);
              snapshot = next;
              return next;
            });
            if (snapshot) savePersistedTasks(tasksPersistPath, snapshot);
            yield* PubSub.publish(pubsub, { type: "task.deleted", taskId });
          }),
        subscribeEvents: Stream.unwrap(
          Effect.gen(function* () {
            const bots = yield* Ref.get(botsRef).pipe(Effect.map((m) => Array.from(m.values())));
            const harnesses = yield* listHarnesses;
            const tasks = yield* Ref.get(tasksRef).pipe(Effect.map(sortTasks));
            const snapshot: BotWireEvent = { type: "snapshot", bots, harnesses, tasks };
            return Stream.concat(Stream.make(snapshot), Stream.fromPubSub(pubsub));
          }),
        ),
      };
    }),
  );
}
