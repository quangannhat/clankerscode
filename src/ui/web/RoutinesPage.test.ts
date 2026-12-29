import { Effect } from "effect";
import { Component } from "effect/ui";
import { Tabs, TabsEvents } from "effect/ui/kit";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { describe, expect, it } from "vitest";
import { NonBlankString } from "../../harness/schema.ts";
import {
  RoutineId,
  RoutineListResult,
  RoutineRun,
  RoutineRunDone,
  RoutineRunFailed,
  RoutineRunId,
  RoutineSummary,
} from "../../routines/schema.ts";
import {
  CopyText,
  RefreshRoutines,
  RoutinesPage,
  RoutinesPageEvents,
  RoutinesPageMessage,
  RunRoutine,
  SetRoutinePaused,
} from "./RoutinesPage.ts";

const { role } = HtmlLocator;
const routineId = RoutineId.make("friday-recap");
const page = role("region", { name: "Routines" });
const cleared = RoutinesPageEvents.Reported({ error: null });

const recap = RoutineRun.make({
  id: RoutineRunId.make("run-2"),
  routineId,
  trigger: "cron",
  state: RoutineRunDone.make({
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_001_200,
    output: "## Shipped\n- PROJ-1",
    rawInput: "raw jira json",
  }),
});
const broken = RoutineRun.make({
  id: RoutineRunId.make("run-1"),
  routineId,
  trigger: "manual",
  state: RoutineRunFailed.make({ startedAt: 1, finishedAt: 2, error: "exit 1" }),
});

const summaryOf = (id: RoutineId, latestRun: RoutineRun | null) =>
  RoutineSummary.make({
    id,
    name: NonBlankString.make(`The ${id}`),
    cron: NonBlankString.make("0 17 * * 5"),
    filePath: `/tmp/local/routines/${id}.ts`,
    paused: false,
    nextRunAt: 1_700_100_000_000,
    latestRun,
  });
const other = RoutineId.make("other");
const listed = RoutineListResult.make({
  routinesDir: "/tmp/local/routines",
  routines: [summaryOf(routineId, recap), summaryOf(other, null)],
  loadErrors: [{ filePath: "/tmp/local/routines/bad.ts", message: "no default export" }],
});

describe("RoutinesPage", () => {
  it("shows the first routine's latest run, copies it, runs and pauses it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(RoutinesPage, { selected: routineId, error: "earlier" });
        s.loaded("list", listed).loaded("runs", [recap, broken]);
        s.expect(role("alert")).toHaveText("earlier");
        s.expect(page).toHaveText(/The friday-recap.*Every Friday at 17:00.*Next: .*## Shipped/s);
        s.expect(role("complementary")).toHaveText(/bad\.ts.*no default export/);

        s.click(role("button", { name: "Copy" })).emitted(cleared);
        expect(s.pending[0]?.command.args).toEqual({ text: "## Shipped\n- PROJ-1" });
        s.resolve(CopyText, undefined)
          .expect(role("button", { name: "Copied ✓" }))
          .toExist();

        s.childEmit(
          Tabs,
          "output",
          TabsEvents.Selected({ value: "raw", activationDirection: "none" }),
        );
        s.expect(page).toHaveText(/raw jira json/);

        // An older run opens on its own output; a new one takes its place
        s.click(role("button", { name: /Failed/ }));
        s.expect(page).toHaveText(/exit 1/);
        s.click(role("button", { name: "Run now" }))
          .emitted(cleared)
          .expectExact(RunRoutine);
        s.resolve(RunRoutine, recap).emitted(cleared);
        s.expect(page).toHaveText(/## Shipped/);

        s.click(role("button", { name: "Pause" })).emitted(cleared);
        expect(s.pending[0]?.command.args).toEqual({ routineId, paused: true });
        s.fail(SetRoutinePaused, "disk full").emitted(
          RoutinesPageEvents.Reported({ error: "disk full" }),
        );
      }).pipe(Effect.scoped),
    ));

  it("follows the picked routine and changes on the server", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(RoutinesPage, { selected: null, error: null });
        s.loadFailed("list", "offline").emitted(RoutinesPageEvents.Reported({ error: "offline" }));
        s.expect(page).toHaveText(/Drop gitignored Effect-TS routines/);
        // The first routine and its latest run are held on to once they're shown
        s.loaded("list", listed).emitted(RoutinesPageEvents.Selected({ routineId }));
        s.props({ selected: routineId, error: "offline" }).loaded("runs", [recap]);
        s.loaded("runs", [broken, recap])
          .expect(page)
          .toHaveText(/## Shipped/);
        s.click(role("button", { name: "Refresh" }))
          .emitted(cleared)
          .expectExact(RefreshRoutines);
        s.resolve(RefreshRoutines, Component.noop);

        s.click(role("button", { name: /The other/ })).emitted(
          RoutinesPageEvents.Selected({ routineId: other }),
        );
        s.props({ selected: other, error: null }).loaded("runs", []);
        s.expect(page).toHaveText(/No runs yet/);

        s.subscription("routines-changed", RoutinesPageMessage.ChangedOnServer()).expectExact(
          RefreshRoutines,
        );
        s.resolve(RefreshRoutines, Component.noop);
      }).pipe(Effect.scoped),
    ));
});
