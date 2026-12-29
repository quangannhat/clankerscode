import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, Predicate, Queue, Schema, Stream } from "effect";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import {
  type HarnessEvent,
  type PermissionMode,
  SessionId,
  SessionReady,
  TextDelta,
  TurnCompleted,
} from "../harness/schema.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import {
  BotConfig,
  type BotId,
  type ChatSessionId,
  type OrchestratorError,
  type PendingRequest,
  ProjectConfig,
} from "../orchestrator/schema.ts";
import { OrchestratorStore } from "../orchestrator/Store.ts";

/** The real store over a database that lives only as long as the test's layer. */
export const MemoryStore = OrchestratorStore.layerSqlite(":memory:").pipe(
  Layer.provide(NodeServices.layer),
  Layer.orDie,
);

export const mainProject = Schema.decodeUnknownSync(ProjectConfig)({
  id: "proj-main",
  name: "clankerscode",
  cwd: "/tmp/project",
});

const decodeBot = Schema.decodeUnknownSync(BotConfig);

/** A bot in `mainProject`: Claude in default mode with its own settings, unless `fields` says otherwise. */
export const makeBot = (fields: { readonly id: string } & Record<string, unknown>) =>
  decodeBot({
    projectId: mainProject.id,
    name: `@${fields.id.replace("bot-", "")}`,
    target: { _tag: "Claude", model: "claude-sonnet-5-6" },
    role: { _tag: "Own", mode: "default", workerSetup: "slim" },
    ...fields,
  });

export const claudeBot = makeBot({ id: "bot-claude" });
export const geminiBot = makeBot({
  id: "bot-gemini",
  target: { _tag: "Gemini", model: "gemini-4-neon" },
  role: { _tag: "Own", mode: "plan", workerSetup: "slim" },
});

/** An orchestrator over `adapter` that already has `mainProject`, `claudeBot` and `geminiBot`. */
export const orchestratorOver = (adapter: HarnessAdapter["Service"]) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const orch = yield* Orchestrator;
      yield* orch.registerProject(mainProject);
      yield* orch.registerBot(claudeBot);
      yield* orch.registerBot(geminiBot);
    }).pipe(Effect.orDie),
  ).pipe(
    Layer.provideMerge(Orchestrator.layer),
    Layer.provide(MemoryStore),
    Layer.provide(Layer.succeed(HarnessAdapter, adapter)),
  );

/** A whole turn that says `text`, if anything. */
export const reply = (id: string, text?: string): Stream.Stream<HarnessEvent> => {
  const sessionId = SessionId.make(id);
  return Stream.make(SessionReady.make({ sessionId })).pipe(
    Stream.concat(
      Predicate.isUndefined(text) ? Stream.empty : Stream.make(TextDelta.make({ text })),
    ),
    Stream.concat(Stream.make(TurnCompleted.make({ sessionId }))),
  );
};

/** `turn`, once `wait` is done. */
export const after = <A, E, B, E2>(wait: Effect.Effect<A, E>, turn: Stream.Stream<B, E2>) =>
  Stream.unwrap(Effect.as(wait, turn));

/** Why the orchestrator refused. */
export const refusal = <A>(effect: Effect.Effect<A, OrchestratorError>) =>
  Effect.map(Effect.flip(effect), (error) => error.reason._tag);

/** The requests runs pause for from now on, in order. */
export const watchRequests = Effect.gen(function* () {
  const orch = yield* Orchestrator;
  const requests = yield* Queue.unbounded<PendingRequest>();
  yield* orch.events.pipe(
    Stream.runForEach((event) =>
      event._tag === "ApprovalRequested" ? Queue.offer(requests, event.approval) : Effect.void,
    ),
    Effect.forkChild,
  );
  yield* Effect.yieldNow;
  return requests;
});

/** A one-off chat with Claude in `mainProject`. */
export const claudeChat = (title: string, mode: PermissionMode = "default") => ({
  projectId: mainProject.id,
  title,
  target: claudeBot.target,
  mode,
});

/** Has the bot take a turn, and waits for it to end. */
export const ask = Effect.fnUntraced(function* (botId: BotId, prompt: string) {
  const orch = yield* Orchestrator;
  return yield* orch.waitTask(yield* orch.delegateTask({ botId, prompt }));
});

/** Writes in a chat, and waits for the turn to end. */
export const say = Effect.fnUntraced(function* (chatSessionId: ChatSessionId, prompt: string) {
  const orch = yield* Orchestrator;
  return yield* orch.waitTask(yield* orch.sendToChatSession({ chatSessionId, prompt }));
});
