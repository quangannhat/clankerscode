import { Schema } from "effect";

/**
 * Browser-safe contract for picking a project's root folder: the server lists
 * folders on this machine, the UI walks the tree. Local tool, so no sandboxing.
 */
export const DirectoryEntry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  /** Has a `.git` inside: almost certainly a project root. */
  isGitRepo: Schema.Boolean,
});
export type DirectoryEntry = typeof DirectoryEntry.Type;

export const DirectoryListing = Schema.Struct({
  path: Schema.String,
  /** Null at the filesystem root. */
  parent: Schema.NullOr(Schema.String),
  home: Schema.String,
  isGitRepo: Schema.Boolean,
  /** Sub-folders, hidden ones left out, sorted by name. */
  entries: Schema.Array(DirectoryEntry),
  /** More folders exist than were listed. */
  truncated: Schema.Boolean,
});
export type DirectoryListing = typeof DirectoryListing.Type;

export class DirectoryUnreadable extends Schema.TaggedError<DirectoryUnreadable>()(
  "DirectoryUnreadable",
  { path: Schema.String, message: Schema.String },
) {}
