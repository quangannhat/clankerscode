import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "vitest";
import { ConfigProvider, Effect, FileSystem, Layer, Path } from "effect";
import { DirectoryBrowser } from "./DirectoryBrowser.ts";

/** Runs against the real disk, with `HOME` pointed wherever the test says. */
const run = <A, E>(
  home: string,
  body: Effect.Effect<A, E, DirectoryBrowser | FileSystem.FileSystem | Path.Path>,
) =>
  Effect.runPromise(
    body.pipe(
      Effect.provide(
        DirectoryBrowser.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: home }))),
        ),
      ),
    ),
  );

const list = (path: string | null) =>
  Effect.gen(function* () {
    const browser = yield* DirectoryBrowser;
    return yield* browser.list(path);
  }).pipe(Effect.result);

/** A scratch folder that is gone once the test's effect ends. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "clankers-dirs-" });
});

describe("DirectoryBrowser", () => {
  it("lists visible sub-folders and folder links, sorted, with git repos flagged", async () => {
    const outcome = await run(
      "/",
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const paths = yield* Path.Path;
          const root = yield* scratch;
          yield* fs.makeDirectory(paths.join(root, "zeta"));
          yield* fs.makeDirectory(paths.join(root, "Alpha", ".git"), { recursive: true });
          yield* fs.makeDirectory(paths.join(root, ".hidden"));
          yield* fs.writeFileString(paths.join(root, "notes.txt"), "not a folder");
          yield* fs.symlink(paths.join(root, "zeta"), paths.join(root, "linked"));
          yield* fs.symlink(paths.join(root, "gone"), paths.join(root, "dangling"));
          return { root, paths, result: yield* list(root) };
        }),
      ),
    );
    const { root, paths, result } = outcome;
    expect(result._tag).toBe("Success");
    if (result._tag !== "Success") return;
    expect(result.success.path).toBe(root);
    expect(result.success.parent).toBe(paths.dirname(root));
    expect(result.success.entries).toEqual([
      { name: "Alpha", path: paths.join(root, "Alpha"), isGitRepo: true },
      { name: "linked", path: paths.join(root, "linked"), isGitRepo: false },
      { name: "zeta", path: paths.join(root, "zeta"), isGitRepo: false },
    ]);
    expect(result.success.truncated).toBe(false);
  });

  it("starts at HOME, expands ~, and reports unreadable folders as a typed failure", async () => {
    const outcome = await run(
      "/tmp",
      Effect.gen(function* () {
        return {
          home: yield* list(null),
          tilde: yield* list("~"),
          missing: yield* list("/definitely/not/here"),
        };
      }),
    );
    expect(outcome.home._tag === "Success" && outcome.home.success.path).toBe("/tmp");
    expect(outcome.tilde._tag === "Success" && outcome.tilde.success.home).toBe("/tmp");
    expect(outcome.missing._tag === "Failure" && outcome.missing.failure._tag).toBe(
      "DirectoryUnreadable",
    );
  });
});
