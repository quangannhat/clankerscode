import * as Schema from "effect/Schema";
import { NonBlankString } from "../harness/schema.ts";

/** Slug identifier for a routine (safe for CLI args and crontab lines). */
export const RoutineId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z0-9][a-z0-9-_]*$/i)),
  Schema.brand("RoutineId"),
);
export type RoutineId = typeof RoutineId.Type;

export const RoutineRunId = Schema.NonEmptyString.pipe(Schema.brand("RoutineRunId"));
export type RoutineRunId = typeof RoutineRunId.Type;

export const RoutineTrigger = Schema.Literals(["cron", "manual", "cli"]);
export type RoutineTrigger = typeof RoutineTrigger.Type;

export const RoutineRunRunning = Schema.TaggedStruct("Running", {
  startedAt: Schema.Number,
});
export type RoutineRunRunning = typeof RoutineRunRunning.Type;

export const RoutineRunDone = Schema.TaggedStruct("Done", {
  startedAt: Schema.Number,
  finishedAt: Schema.Number,
  output: Schema.String,
  rawInput: Schema.optionalKey(Schema.String),
});
export type RoutineRunDone = typeof RoutineRunDone.Type;

export const RoutineRunFailed = Schema.TaggedStruct("Failed", {
  startedAt: Schema.Number,
  finishedAt: Schema.Number,
  error: Schema.String,
});
export type RoutineRunFailed = typeof RoutineRunFailed.Type;

export const RoutineRunState = Schema.Union([RoutineRunRunning, RoutineRunDone, RoutineRunFailed]);
export type RoutineRunState = typeof RoutineRunState.Type;

export const RoutineRun = Schema.Struct({
  id: RoutineRunId,
  routineId: RoutineId,
  trigger: RoutineTrigger,
  state: RoutineRunState,
});
export type RoutineRun = typeof RoutineRun.Type;

export const RoutineSummary = Schema.Struct({
  id: RoutineId,
  name: NonBlankString,
  description: Schema.optionalKey(Schema.String),
  cron: NonBlankString,
  filePath: Schema.String,
  paused: Schema.Boolean,
  nextRunAt: Schema.NullOr(Schema.Number),
  latestRun: Schema.NullOr(RoutineRun),
});
export type RoutineSummary = typeof RoutineSummary.Type;

export const RoutineLoadError = Schema.Struct({
  filePath: Schema.String,
  message: Schema.String,
});
export type RoutineLoadError = typeof RoutineLoadError.Type;

export const RoutineListResult = Schema.Struct({
  routinesDir: Schema.String,
  routines: Schema.Array(RoutineSummary),
  loadErrors: Schema.Array(RoutineLoadError),
});
export type RoutineListResult = typeof RoutineListResult.Type;

export const RoutinesChangedEvent = Schema.TaggedStruct("RoutinesChanged", {});
export type RoutinesChangedEvent = typeof RoutinesChangedEvent.Type;

export const RoutineNotFound = Schema.TaggedStruct("RoutineNotFound", {
  routineId: RoutineId,
});
export const RoutineAlreadyRunning = Schema.TaggedStruct("RoutineAlreadyRunning", {
  routineId: RoutineId,
});
export const RoutineExecutionFailed = Schema.TaggedStruct("RoutineExecutionFailed", {
  routineId: RoutineId,
  message: Schema.String,
});

export const RoutineErrorReason = Schema.Union([
  RoutineNotFound,
  RoutineAlreadyRunning,
  RoutineExecutionFailed,
]);
export type RoutineErrorReason = typeof RoutineErrorReason.Type;

export class RoutineError extends Schema.TaggedError<RoutineError>()("RoutineError", {
  reason: RoutineErrorReason,
}) {}
