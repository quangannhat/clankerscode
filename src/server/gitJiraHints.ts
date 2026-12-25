import { Effect, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { JiraProjectKey, type JiraSuggestion } from "../rpc/jira.ts";

/** Fewer mentions than this is noise: a stray ticket from another team. */
const MIN_MENTIONS = 3;
const MAX_SUGGESTIONS = 3;
const KEY_IN_TEXT = /\b([A-Z][A-Z0-9_]{1,19})-[1-9][0-9]*\b/g;
const decodeProjectKey = Schema.decodeUnknownOption(JiraProjectKey);

/** How often each Jira-looking key prefix (`ABC` in `ABC-12`) appears in the text. */
export const countKeyPrefixes = (text: string): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>();
  for (const match of text.matchAll(KEY_IN_TEXT)) {
    const prefix = match[1] ?? "";
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }
  return counts;
};

/**
 * The Jira projects a repository talks about most. Only real projects count:
 * `UTF-8` or `KAFKA-2` style words look like keys but aren't Jira projects you can see.
 */
export const rankSuggestions = (
  counts: ReadonlyMap<string, number>,
  known: ReadonlySet<string>,
): ReadonlyArray<JiraSuggestion> =>
  [...counts]
    .filter(([prefix, mentions]) => known.has(prefix) && mentions >= MIN_MENTIONS)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .slice(0, MAX_SUGGESTIONS)
    .flatMap(([prefix, mentions]) =>
      Option.match(decodeProjectKey(prefix), {
        onNone: () => [],
        onSome: (jiraProject) => [{ jiraProject, mentions }],
      }),
    );

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-C", cwd, ...args], {
          stdin: "ignore",
          forceKillAfter: "1 second",
        }),
      );
      const [stdout] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.runDrain),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return stdout;
    }),
  ).pipe(
    Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed("") }),
    // Not a repository, or no git: nothing to suggest.
    Effect.orElseSucceed(() => ""),
  );

/** Recent commit messages and branch names of the repository at `cwd`. */
export const readGitMentions = (cwd: string) =>
  Effect.all(
    [
      git(cwd, ["log", "--since=180.days", "-n", "2000", "--format=%s%n%b"]),
      git(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"]),
    ],
    { concurrency: "unbounded" },
  ).pipe(Effect.map(([log, branches]) => `${log}\n${branches}`));
