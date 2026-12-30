import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect, type Layer, Schedule } from "effect";
import { afterEach, beforeEach } from "vitest";
import { appLayer, type AppOptions, makeWorld } from "./world.ts";

export type AppServices = Layer.Success<ReturnType<typeof appLayer>>;

/** Polls real time until the condition holds. */
export const until = <E, R>(condition: Effect.Effect<boolean, E, R>, what: string) =>
  condition.pipe(
    Effect.orDie,
    Effect.flatMap((met) => (met ? Effect.void : Effect.fail("not yet"))),
    Effect.retry(Schedule.spaced("10 millis")),
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.die(`Timed out waiting for ${what}`),
    }),
  );

/** A fresh world and database per test, and a way to start the app on them any number of times. */
export const useTestApp = () => {
  let dir = "";
  const app = {
    world: makeWorld(),
    file: (name: string) => path.join(dir, name),
    layer: (options?: AppOptions) => appLayer(app.world, app.file("app.sqlite"), options),
    /** Starts the app, runs the effect and stops the app. */
    run: <A, E>(effect: Effect.Effect<A, E, AppServices>, options?: AppOptions): Promise<A> =>
      Effect.runPromise(effect.pipe(Effect.provide(app.layer(options)))),
  };
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "clankerscode-"));
    app.world = makeWorld();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  return app;
};
