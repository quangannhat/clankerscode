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
  HarnessId,
  HarnessStatus,
  UpdateBotInput,
} from "../shared/types.ts";
import {
  AdapterError,
  type ActiveTurnHandle,
  type AdapterEvent,
  type ApprovalDecision,
  type HarnessAdapter,
} from "./adapters/types.ts";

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
    readonly subscribeEvents: Stream.Stream<BotWireEvent>;
  }
>()("@clankers/BotManager") {}

function makeStarterBots(defaultCwd: string): ReadonlyArray<BotRecord> {
  const now = new Date().toISOString();
  return [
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

export function makeBotManagerLayer(
  adapters: ReadonlyArray<HarnessAdapter>,
  config: BotManagerConfig = {},
) {
  const defaultCwd = config.defaultCwd ?? process.cwd();
  const persistPath =
    config.persistPath === undefined
      ? path.join(defaultCwd, ".clankers", "bots.json")
      : config.persistPath;
  const adapterById = new Map<HarnessId, HarnessAdapter>(adapters.map((a) => [a.id, a]));

  return Layer.effect(
    BotManager,
    Effect.gen(function* () {
      const botsRef = yield* Ref.make(loadPersistedBots(persistPath, defaultCwd));
      const pubsub = yield* PubSub.unbounded<BotWireEvent>();
      const fiberMap = yield* FiberMap.make<string>();
      const activeHandles = new Map<string, ActiveTurnHandle>();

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
              yield* updateBotRecord(botId, (b) => {
                const messages = b.messages.map((m) => {
                  if (m.id !== assistantMessageId) return m;
                  const finalText = m.text || event.summary;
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
              break;
            }
          }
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
        sendMessage: (botId, text) =>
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

            const handle = yield* adapter.startTurn({
              botId,
              prompt: text,
              systemPrompt: bot.systemPrompt,
              model: bot.model,
              cwd: bot.cwd,
              mode: bot.mode,
              sessionId: bot.sessionId,
            });
            activeHandles.set(botId, handle);

            const turnFiber = handle.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.completed" || ev.type === "turn.failed"),
              Stream.runForEach((ev) => applyTurnEvent(botId, assistantMsgId, ev)),
              Effect.ensuring(
                Effect.sync(() => {
                  activeHandles.delete(botId);
                }),
              ),
              Effect.catchCause((cause) =>
                updateBotRecord(botId, (b) =>
                  b.status === "running" || b.status === "waiting_approval"
                    ? {
                        ...b,
                        status: "error",
                        error: String(cause),
                        pendingApprovals: [],
                        updatedAt: new Date().toISOString(),
                      }
                    : b,
                ),
              ),
            );

            yield* FiberMap.run(fiberMap, botId, turnFiber);
            return updated ?? bot;
          }),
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
        subscribeEvents: Stream.unwrap(
          Effect.gen(function* () {
            const bots = yield* Ref.get(botsRef).pipe(Effect.map((m) => Array.from(m.values())));
            const harnesses = yield* listHarnesses;
            const snapshot: BotWireEvent = { type: "snapshot", bots, harnesses };
            return Stream.concat(Stream.make(snapshot), Stream.fromPubSub(pubsub));
          }),
        ),
      };
    }),
  );
}
