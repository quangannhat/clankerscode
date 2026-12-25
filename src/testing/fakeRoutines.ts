import { Effect, Layer, Stream } from "effect";
import { Routines } from "../routines/Routines.ts";
import {
  RoutineError,
  RoutineListResult,
  RoutineNotFound,
  type RoutineId,
  type RoutineRun,
  type RoutineSummary,
} from "../routines/schema.ts";

export interface FakeRoutinesState {
  routinesDir: string;
  routines: Array<RoutineSummary>;
  runsByRoutine: Map<RoutineId, Array<RoutineRun>>;
}

export const makeFakeRoutinesState = (
  overrides?: Partial<FakeRoutinesState>,
): FakeRoutinesState => ({
  routinesDir: "/tmp/local/routines",
  routines: [],
  runsByRoutine: new Map(),
  ...overrides,
});

export const fakeRoutines = (state: FakeRoutinesState = makeFakeRoutinesState()) =>
  Layer.succeed(
    Routines,
    Routines.of({
      list: () =>
        Effect.succeed(
          RoutineListResult.make({
            routinesDir: state.routinesDir,
            routines: [...state.routines],
            loadErrors: [],
          }),
        ),
      listRuns: (routineId) => Effect.succeed([...(state.runsByRoutine.get(routineId) ?? [])]),
      runNow: (routineId) =>
        Effect.fail(new RoutineError({ reason: RoutineNotFound.make({ routineId }) })),
      setPaused: (routineId, paused) => {
        const idx = state.routines.findIndex((r) => r.id === routineId);
        const current = state.routines[idx];
        if (idx === -1 || current === undefined) {
          return Effect.fail(new RoutineError({ reason: RoutineNotFound.make({ routineId }) }));
        }
        state.routines[idx] = { ...current, paused };
        return Effect.void;
      },
      changes: Stream.never,
    }),
  );
