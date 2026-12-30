import { Schema } from "effect";

export const NonBlankString = Schema.String.pipe(
  Schema.check(Schema.isTrimmed(), Schema.isNonEmpty()),
);

/** An instant, as an ISO string on disk and on the wire. */
export const Timestamp = Schema.DateTimeUtcFromString;
export type Timestamp = typeof Timestamp.Type;
