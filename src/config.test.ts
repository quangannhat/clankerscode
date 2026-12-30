import { writeFileSync } from "node:fs";
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { AppConfig } from "./config.ts";
import { useTestApp } from "./testing/app.ts";
import { testConfig } from "./testing/world.ts";

const app = useTestApp();
const load = (file: string) =>
  Effect.runPromise(
    Effect.result(
      AppConfig.pipe(
        Effect.provide(AppConfig.layerFile(file).pipe(Layer.provide(NodeServices.layer))),
      ),
    ),
  );

describe("AppConfig", () => {
  it("accepts the example that people copy", async () => {
    expect(await load("config.example.json")).toMatchObject({ _tag: "Success" });
  });

  it("says what to do when the file is missing", async () => {
    expect(await load(app.file("none.json"))).toMatchObject({
      failure: { message: expect.stringContaining("Copy config.example.json") },
    });
  });

  it("refuses a cron expression that would never run", async () => {
    const file = app.file("config.json");
    const tickets = { ...testConfig.tickets, scanCron: "every day" };
    writeFileSync(file, JSON.stringify({ ...testConfig, tickets }));
    expect(await load(file)).toMatchObject({
      failure: { message: expect.stringMatching(/valid cron expression[\s\S]*scanCron/) },
    });
  });
});
