import { Context, Effect, Layer } from "effect";
import { CommandRunner, type IntegrationError } from "./CommandRunner.ts";

export class GitClient extends Context.Service<
  GitClient,
  {
    /** Pushes the branch without force and returns the commit it points at. */
    readonly push: (
      repositoryPath: string,
      branch: string,
    ) => Effect.Effect<string, IntegrationError>;
    /** One `hash|date|subject` line per non-merge commit on any branch. */
    readonly commitsSince: (options: {
      readonly repositoryPath: string;
      readonly author: string;
      readonly since: string;
    }) => Effect.Effect<ReadonlyArray<string>, IntegrationError>;
  }
>()("clankerscode/integrations/GitClient") {
  static readonly layer = Layer.effect(
    GitClient,
    Effect.gen(function* () {
      const runner = yield* CommandRunner;
      const git = (cwd: string, ...args: ReadonlyArray<string>) =>
        runner.run({ command: "git", args, cwd, timeout: "5 minutes" });

      const push = Effect.fn("GitClient.push")(function* (repositoryPath: string, branch: string) {
        // Worktrees share their clone's branches, so the thread's folder isn't needed.
        const ref = `refs/heads/${branch}`;
        const commit = yield* git(repositoryPath, "rev-parse", "--verify", `${ref}^{commit}`);
        yield* git(repositoryPath, "push", "origin", `${ref}:${ref}`);
        return commit.trim();
      });

      const commitsSince = Effect.fn("GitClient.commitsSince")(function* (options: {
        readonly repositoryPath: string;
        readonly author: string;
        readonly since: string;
      }) {
        const stdout = yield* git(
          options.repositoryPath,
          "log",
          "--all",
          "--no-merges",
          `--since=${options.since}`,
          `--author=${options.author}`,
          "--pretty=format:%h|%ad|%s",
          "--date=short",
        );
        return stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
      });

      return GitClient.of({ push, commitsSince });
    }),
  );
}
