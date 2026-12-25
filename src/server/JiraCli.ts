import { Context, Effect, Layer, Option, Ref, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { NonBlankString } from "../harness/schema.ts";
import {
  type JiraIssue,
  type JiraIssueDetail,
  JiraKey,
  type JiraProject,
  JiraProjectKey,
  type JiraProjectList,
  type JiraSearchResult,
  JiraUnavailable,
} from "../rpc/jira.ts";
import { adfToText } from "./adf.ts";

/** Enough to pick from; narrow the JQL to see the rest. */
export const JIRA_SEARCH_LIMIT = 50;
const ACLI_TIMEOUT = "45 seconds";

/** The slice of acli's `--json` output we read; everything else is ignored. */
const AcliIssue = Schema.Struct({
  key: JiraKey,
  fields: Schema.Struct({
    summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
    status: Schema.optionalKey(Schema.NullOr(Schema.Struct({ name: Schema.String }))),
    issuetype: Schema.optionalKey(Schema.NullOr(Schema.Struct({ name: Schema.String }))),
    assignee: Schema.optionalKey(Schema.NullOr(Schema.Struct({ displayName: Schema.String }))),
    description: Schema.optionalKey(Schema.Unknown),
  }),
});
type AcliIssue = typeof AcliIssue.Type;
const decodeSearch = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(AcliIssue)));
const decodeView = Schema.decodeUnknownEffect(Schema.fromJsonString(AcliIssue));
const decodeSiteUrl = Schema.decodeUnknownOption(NonBlankString);
/** Loose on purpose: one odd project must not hide the rest. */
const AcliProject = Schema.Struct({
  key: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decodeProjects = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(AcliProject)));
const decodeProjectKey = Schema.decodeUnknownOption(JiraProjectKey);
const toProjects = (raw: ReadonlyArray<typeof AcliProject.Type>): ReadonlyArray<JiraProject> =>
  raw.flatMap((project) =>
    Option.match(decodeProjectKey(project.key), {
      onNone: () => [],
      onSome: (key) => [{ key, name: project.name ?? project.key }],
    }),
  );
const byName = (a: JiraProject, b: JiraProject) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

/** acli nags about updates on stderr even when it succeeds; that is not the error. */
const cleanOutput = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !line.includes("outdated version"))
    .join("\n")
    .replace(/^\s*✗\s*/, "")
    .trim();

/** The Jira site from `acli jira auth status` ("Site: acme.atlassian.net"). */
export const parseSite = (statusText: string): Option.Option<string> => {
  const match = /^\s*Site:\s*(\S+)/m.exec(statusText);
  return Option.fromNullishOr(match?.[1]);
};

const toIssue = (raw: AcliIssue, site: Option.Option<string>): JiraIssue => ({
  key: raw.key,
  summary: raw.fields.summary ?? "",
  status: raw.fields.status?.name ?? "",
  issueType: raw.fields.issuetype?.name ?? "",
  assignee: raw.fields.assignee?.displayName ?? null,
  url: Option.getOrNull(
    Option.flatMap(site, (host) => decodeSiteUrl(`https://${host}/browse/${raw.key}`)),
  ),
});

/** Reads Jira through the Atlassian CLI (`acli`) the user is already signed in to. */
export class JiraCli extends Context.Service<
  JiraCli,
  {
    readonly search: (jql: string) => Effect.Effect<JiraSearchResult, JiraUnavailable>;
    readonly view: (key: JiraKey) => Effect.Effect<JiraIssueDetail, JiraUnavailable>;
    readonly projects: () => Effect.Effect<JiraProjectList, JiraUnavailable>;
  }
>()("clankerscode/server/JiraCli") {
  static readonly layer = Layer.effect(
    JiraCli,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
        stream.pipe(Stream.decodeText(), Stream.mkString);

      const cannotRun = (cause: { readonly message: string }) =>
        new JiraUnavailable({
          message: `Couldn't run acli (${cause.message}). Install the Atlassian CLI and run \`acli jira auth login\`.`,
        });

      /** Runs `acli <args>` and returns stdout; a non-zero exit carries acli's own message. */
      const acli = (args: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const [stdout, stderr, exitCode] = yield* Effect.scoped(
            Effect.gen(function* () {
              // No stdin: acli must never sit on an interactive prompt (e.g. re-auth).
              // On timeout the scope closes; SIGKILL follows if SIGTERM is ignored.
              const handle = yield* spawner.spawn(
                ChildProcess.make("acli", args, { stdin: "ignore", forceKillAfter: "3 seconds" }),
              );
              return yield* Effect.all(
                [collect(handle.stdout), collect(handle.stderr), handle.exitCode],
                { concurrency: "unbounded" },
              );
            }),
          ).pipe(Effect.mapError(cannotRun));
          if (exitCode !== 0) {
            const message = cleanOutput(stderr) || cleanOutput(stdout);
            return yield* new JiraUnavailable({
              message: message.length > 0 ? message : `acli exited with code ${exitCode}`,
            });
          }
          return stdout;
        }).pipe(
          Effect.timeoutOrElse({
            duration: ACLI_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new JiraUnavailable({ message: `acli took longer than ${ACLI_TIMEOUT}` }),
              ),
          }),
        );

      const unreadable = (what: string) => () =>
        new JiraUnavailable({ message: `acli returned ${what} we couldn't read` });

      // The site only changes on re-login, so ask once it is known; keep asking until then.
      const siteRef = yield* Ref.make(Option.none<string>());
      const site = Effect.gen(function* () {
        const known = yield* Ref.get(siteRef);
        if (Option.isSome(known)) return known;
        const found = yield* acli(["jira", "auth", "status"]).pipe(
          Effect.map(parseSite),
          Effect.orElseSucceed(() => Option.none<string>()),
        );
        yield* Ref.set(siteRef, found);
        return found;
      });

      return JiraCli.of({
        search: Effect.fn("JiraCli.search")(function* (jql: string) {
          const [stdout, host] = yield* Effect.all(
            [
              acli([
                "jira",
                "workitem",
                "search",
                "--jql",
                jql,
                "--fields",
                "key,summary,status,issuetype,assignee",
                "--limit",
                String(JIRA_SEARCH_LIMIT + 1),
                "--json",
              ]),
              site,
            ],
            { concurrency: "unbounded" },
          );
          const raw = yield* decodeSearch(stdout).pipe(
            Effect.mapError(unreadable("search results")),
          );
          return {
            jql,
            issues: raw.slice(0, JIRA_SEARCH_LIMIT).map((issue) => toIssue(issue, host)),
            truncated: raw.length > JIRA_SEARCH_LIMIT,
          };
        }),
        view: Effect.fn("JiraCli.view")(function* (key: JiraKey) {
          const [stdout, host] = yield* Effect.all(
            [
              acli([
                "jira",
                "workitem",
                "view",
                key,
                "--fields",
                "key,summary,status,issuetype,assignee,description",
                "--json",
              ]),
              site,
            ],
            { concurrency: "unbounded" },
          );
          const raw = yield* decodeView(stdout).pipe(
            Effect.mapError(unreadable(`${key} in a shape`)),
          );
          return { ...toIssue(raw, host), description: adfToText(raw.fields.description) };
        }),
        projects: Effect.fn("JiraCli.projects")(function* () {
          const [recent, all] = yield* Effect.all(
            [
              // "Recent" is a nicety: without it the full list still works.
              acli(["jira", "project", "list", "--recent", "--json"]).pipe(
                Effect.orElseSucceed(() => "[]"),
              ),
              acli(["jira", "project", "list", "--paginate", "--json"]),
            ],
            { concurrency: "unbounded" },
          );
          const read = (stdout: string) =>
            decodeProjects(stdout).pipe(
              Effect.map(toProjects),
              Effect.mapError(unreadable("projects")),
            );
          return { recent: yield* read(recent), all: [...(yield* read(all))].sort(byName) };
        }),
      });
    }),
  );
}
