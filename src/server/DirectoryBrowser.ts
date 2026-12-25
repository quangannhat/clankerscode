import { Config, Context, Effect, FileSystem, Layer, Path } from "effect";
import {
  type DirectoryEntry,
  type DirectoryListing,
  DirectoryUnreadable,
} from "../rpc/directories.ts";

/** Enough for any sane folder; a giant one still answers quickly. */
const MAX_ENTRIES = 500;

/** Lists folders on this machine so the UI can pick a project root. */
export class DirectoryBrowser extends Context.Service<
  DirectoryBrowser,
  {
    /** `null` starts at the home folder; relative paths resolve against it too. */
    readonly list: (path: string | null) => Effect.Effect<DirectoryListing, DirectoryUnreadable>;
  }
>()("clankerscode/server/DirectoryBrowser") {
  static readonly layer = Layer.effect(
    DirectoryBrowser,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const home = paths.resolve(yield* Config.String("HOME").pipe(Config.withDefault("/")));

      /** `stat` follows links, so a link to a folder counts and a dangling one doesn't. */
      const isFolder = (path: string) =>
        fs.stat(path).pipe(
          Effect.map((info) => info.type === "Directory"),
          Effect.orElseSucceed(() => false),
        );
      const isGitRepo = (dir: string) =>
        fs.exists(paths.join(dir, ".git")).pipe(Effect.orElseSucceed(() => false));

      return DirectoryBrowser.of({
        list: Effect.fn("DirectoryBrowser.list")(function* (requested: string | null) {
          const trimmed = requested?.trim() ?? "";
          const expanded =
            trimmed === "~" || trimmed.startsWith("~/")
              ? paths.join(home, trimmed.slice(1))
              : trimmed;
          const path = paths.resolve(home, expanded.length > 0 ? expanded : home);
          const dirents = yield* fs
            .readDirectoryEntries(path)
            .pipe(
              Effect.mapError((cause) => new DirectoryUnreadable({ path, message: cause.message })),
            );
          const visible = dirents.filter((d) => !d.name.startsWith("."));
          const linkedFolders = yield* Effect.filter(
            visible.filter((d) => d.type === "SymbolicLink").map((d) => d.name),
            (name) => isFolder(paths.join(path, name)),
            { concurrency: "unbounded" },
          );
          const allFolders = [
            ...visible.filter((d) => d.type === "Directory").map((d) => d.name),
            ...linkedFolders,
          ].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
          const folders = allFolders.slice(0, MAX_ENTRIES);
          const entries: ReadonlyArray<DirectoryEntry> = yield* Effect.forEach(
            folders,
            (name) => {
              const full = paths.join(path, name);
              return isGitRepo(full).pipe(
                Effect.map((git) => ({ name, path: full, isGitRepo: git })),
              );
            },
            { concurrency: 16 },
          );
          const parent = paths.dirname(path);
          return {
            path,
            parent: parent === path ? null : parent,
            home,
            isGitRepo: yield* isGitRepo(path),
            entries,
            truncated: allFolders.length > folders.length,
          };
        }),
      });
    }),
  );
}
