import { DateTime, Effect, Option, Stream } from "effect";
import { describe, expect, it } from "vitest";
import { NonBlankString } from "../domain/common.ts";
import type { RecapId, RecapState } from "../domain/recap.ts";
import { PrId } from "../domain/ticket.ts";
import { ReadModel } from "../runtime/ReadModel.ts";
import { until, useTestApp } from "../testing/app.ts";
import { testConfig } from "../testing/world.ts";
import { startRecap, Workbench } from "./Workbench.ts";

const app = useTestApp();
const friday = "friday-recap";
const row = Array.from({ length: 11 }, (_, index) => `cell ${index + 1}`).join("\t");
const at = DateTime.makeUnsafe("2026-12-25T10:00:00Z");

const latest = (id: RecapId) => Effect.flatMap(ReadModel, (readModel) => readModel.latestRecap(id));
const reach = (tag: RecapState["_tag"], id: RecapId = friday) =>
  until(
    Effect.map(latest(id), (run) => Option.exists(run, ({ state }) => state._tag === tag)),
    `${id} ${tag}`,
  );
const run = (id: RecapId = friday) => Effect.asVoid(startRecap(id, at, "scheduled"));

describe("RecapWorkflow", () => {
  it("turns the week's work into rows", async () => {
    app.world.llmAnswer = row;
    const pr = {
      prId: PrId.make(42),
      title: "Fix the export",
      status: "completed",
      repository: "App",
      created: DateTime.makeUnsafe("2026-11-01T00:00:00Z"),
      closed: Option.some(DateTime.makeUnsafe("2026-12-23T00:00:00Z")),
    };
    const old = { ...pr, prId: PrId.make(1), closed: Option.some(pr.created) };
    app.world.pullRequests = [pr, old];
    const saved = await app.run(
      Effect.andThen(run(), Effect.andThen(reach("Succeeded"), latest(friday))),
    );

    expect(saved).toMatchObject({ value: { state: { output: { tsv: row, warnings: [] } } } });
    const input = app.world.llmInputs[0]?.input ?? "";
    expect(input).toContain("- EMS-7 [To Do] Fix the export");
    expect(input).toContain("- #42 [completed] (App, 2026-12-23) Fix the export");
    expect(input).not.toContain("#1 ");
    expect(input).toContain("- abc1234|2026-12-24|fix: export");
  });

  it("lists the same commit once across clones", async () => {
    app.world.llmAnswer = row;
    await app.run(Effect.andThen(run(), reach("Succeeded")));
    expect(app.world.llmInputs[0]?.input.match(/abc1234/g)).toHaveLength(1);
  });

  it("runs once per scheduled time, also after a restart", async () => {
    app.world.llmAnswer = row;
    await app.run(Effect.andThen(run(), Effect.andThen(run(), reach("Succeeded"))));
    await app.run(Effect.andThen(run(), Effect.sleep("200 millis")));
    expect(app.world.llmInputs).toHaveLength(1);
  });

  it("carries on with a warning when one source is down", async () => {
    app.world.llmAnswer = row;
    app.world.jiraError = "Not signed in";
    const saved = await app.run(
      Effect.andThen(run(), Effect.andThen(reach("Succeeded"), latest(friday))),
    );
    expect(saved).toMatchObject({
      value: { state: { output: { warnings: ["Jira tickets assigned to me: Not signed in"] } } },
    });
    expect(app.world.llmInputs[0]?.input).toContain("(unavailable)");
  });

  it("fails without asking the model when every source is down", async () => {
    app.world.jiraError = app.world.azureError = app.world.gitError = "offline";
    await app.run(Effect.andThen(run(), reach("Failed")));
    expect(app.world.llmInputs).toHaveLength(0);
  });

  it.each([
    ["the model fails", { llmError: "Usage limit reached" }, "Usage limit reached"],
    ["the model returns nothing", { llmAnswer: "" }, "The model returned no rows"],
  ])("fails when %s, and keeps the last good rows", async (_, change, error) => {
    app.world.llmAnswer = row;
    const success = await app.run(
      Effect.gen(function* () {
        yield* run();
        yield* reach("Succeeded");
        Object.assign(app.world, change);
        const workbench = yield* Workbench;
        yield* workbench.runRecap(friday);
        yield* reach("Failed");
        expect(yield* latest(friday)).toMatchObject({ value: { state: { error } } });
        const readModel = yield* ReadModel;
        return yield* readModel.latestRecapSuccess(friday);
      }),
    );
    expect(success).toMatchObject({ value: { state: { output: { tsv: row } } } });
  });
});

describe("schedules", () => {
  const everySecond = NonBlankString.make("* * * * * *");

  it("fires on its cron, and not while paused", async () => {
    const { recaps, tickets } = testConfig;
    app.world.config = {
      ...testConfig,
      tickets: { ...tickets, scanCron: everySecond },
      recaps: {
        ...recaps,
        friday: { ...recaps.friday, cron: everySecond },
        monthly: { ...recaps.monthly, cron: everySecond },
      },
    };
    app.world.llmAnswer = row;
    // Paused in an earlier run of the app, so this also shows that a pause is kept.
    await app.run(
      Effect.flatMap(Workbench, (workbench) => workbench.setPaused("monthly-recap", true)),
    );
    await app.run(
      Effect.gen(function* () {
        const readModel = yield* ReadModel;
        yield* reach("Succeeded", friday);
        yield* until(Effect.map(readModel.jiraSync, Option.isSome), "a Jira sync");
        expect(yield* latest("monthly-recap")).toEqual(Option.none());

        const workbench = yield* Workbench;
        yield* workbench.setPaused("monthly-recap", false);
        yield* reach("Succeeded", "monthly-recap");
      }),
      { schedules: true },
    );
  });

  it("shows the next run, or that it is paused", async () => {
    const dashboards = await app.run(
      Effect.gen(function* () {
        const workbench = yield* Workbench;
        const now = Stream.runHead(workbench.dashboard).pipe(Effect.map(Option.getOrThrow));
        const before = yield* now;
        yield* workbench.setPaused(friday, true);
        return [before, yield* now] as const;
      }),
    );
    const schedules = dashboards.map(
      ({ recaps }) => recaps.find(({ recapId }) => recapId === friday)?.schedule.state,
    );
    expect(schedules[0]).toMatchObject({ _tag: "Active" });
    expect(schedules[1]).toEqual({ _tag: "Paused" });
    const next =
      schedules[0]?._tag === "Active" ? DateTime.toDateUtc(schedules[0].nextRunAt) : null;
    expect([next?.getDay(), next?.getHours(), next?.getMinutes()]).toEqual([5, 17, 0]);
  });
});
