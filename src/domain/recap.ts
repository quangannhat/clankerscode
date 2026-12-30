import { Schema } from "effect";
import { NonBlankString, Timestamp } from "./common.ts";

export const RecapId = Schema.Literals(["friday-recap", "monthly-recap"]);
export type RecapId = typeof RecapId.Type;

export const RecapRunId = NonBlankString.pipe(Schema.brand("RecapRunId"));
export type RecapRunId = typeof RecapRunId.Type;

export const RecapOutput = Schema.Struct({
  tsv: NonBlankString,
  /** Sources that could not be read, so a partial recap never looks complete. */
  warnings: Schema.Array(Schema.String),
});
export type RecapOutput = typeof RecapOutput.Type;

export const RecapState = Schema.Union([
  Schema.TaggedStruct("Gathering", {}),
  Schema.TaggedStruct("Formatting", {}),
  Schema.TaggedStruct("Succeeded", { output: RecapOutput, finishedAt: Timestamp }),
  Schema.TaggedStruct("Failed", { error: Schema.String, finishedAt: Timestamp }),
]).pipe(Schema.toTaggedUnion("_tag"));
export type RecapState = typeof RecapState.Type;

export const RecapRun = Schema.Struct({
  runId: RecapRunId,
  recapId: RecapId,
  startedAt: Timestamp,
  state: RecapState,
});
export type RecapRun = typeof RecapRun.Type;
