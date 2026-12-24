import { Effect } from "effect";

const program = Effect.gen(function* () {
  yield* Effect.log("OK");
});

void Effect.runPromise(program);
