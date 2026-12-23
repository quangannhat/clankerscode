import { listSessions } from "@anthropic-ai/claude-agent-sdk";
import { NodeRuntime } from "@effect/platform-node";
import * as Effect from "effect/Effect";

const program = Effect.gen(function* () {
  const sessions = yield* Effect.tryPromise({
    try: () => listSessions({ limit: 5 }),
    catch: (cause) => cause,
  });

  yield* Effect.forEach(sessions, (s) =>
    Effect.log(`${s.sessionId} | ${s.cwd ?? "?"} | ${s.summary ?? s.firstPrompt ?? "(no title)"}`),
  );
});

NodeRuntime.runMain(program);
