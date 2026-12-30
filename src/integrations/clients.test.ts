import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NodeServices } from "@effect/platform-node";
import { DateTime, Effect, Layer, Option, Predicate, Schema } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import { AppConfig } from "../config.ts";
import { NonBlankString } from "../domain/common.ts";
import { type AzureRepository, PrId, ThreadId } from "../domain/ticket.ts";
import { HeadlessLlm } from "../harness/HeadlessLlm.ts";
import { issueKey, testConfig } from "../testing/world.ts";
import { AzureDevOpsClient } from "./AzureDevOpsClient.ts";
import { type CommandRequest, CommandRunner, IntegrationError } from "./CommandRunner.ts";
import { GitClient } from "./GitClient.ts";
import { JiraClient } from "./JiraClient.ts";
import { Notifier } from "./Notifier.ts";
import { T3ThreadClient } from "./T3ThreadClient.ts";

const dataDir = mkdtempSync(path.join(tmpdir(), "clankerscode-clients-"));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const isIntegrationError = Schema.is(IntegrationError);

type Clients = AzureDevOpsClient | GitClient | HeadlessLlm | JiraClient | Notifier | T3ThreadClient;

/** Runs the real clients against a scripted command line, and returns what they ran. */
const withCli = async <A, E>(
  reply: (line: string, request: CommandRequest) => unknown,
  effect: Effect.Effect<A, E, Clients>,
) => {
  const requests: Array<CommandRequest> = [];
  const runner = CommandRunner.layerTest((request) =>
    Effect.suspend(() => {
      requests.push(request);
      const output = reply([request.command, ...request.args].join(" "), request);
      if (isIntegrationError(output)) return Effect.fail(output);
      return Effect.succeed(Predicate.isString(output) ? output : JSON.stringify(output));
    }),
  );
  const clients = Layer.mergeAll(
    AzureDevOpsClient.layer,
    GitClient.layer,
    HeadlessLlm.layerClaude,
    JiraClient.layer,
    Notifier.layer,
    T3ThreadClient.layer(dataDir),
  ).pipe(
    Layer.provide(runner),
    Layer.provide(Layer.succeed(AppConfig, testConfig)),
    Layer.provide(NodeServices.layer),
  );
  const result = await Effect.runPromise(effect.pipe(Effect.provide(clients)));
  return {
    result,
    requests,
    lines: requests.map(({ command, args }) => [command, ...args].join(" ")),
  };
};
const failure = (tool: string, message: string) => new IntegrationError({ tool, message });

describe("CommandRunner", () => {
  const run = (request: CommandRequest) =>
    Effect.runPromise(
      Effect.flatMap(CommandRunner, (runner) => Effect.result(runner.run(request))).pipe(
        Effect.provide(CommandRunner.layer.pipe(Layer.provide(NodeServices.layer))),
      ),
    );

  it("passes stdin and arguments through without a shell", async () => {
    expect(
      await run({
        command: "sh",
        args: ["-c", 'cat; printf "%s" "$1"', "sh", "$HOME;ls"],
        stdin: "in ",
      }),
    ).toMatchObject({ success: "in $HOME;ls" });
  });

  it("fails with the tool's error, without its warnings", async () => {
    const script = "echo 'WARNING: preview' >&2; echo 'No such ticket' >&2; exit 3";
    expect(await run({ command: "sh", args: ["-c", script] })).toMatchObject({
      failure: { tool: "sh", message: "No such ticket" },
    });
  });

  it("stops a command that hangs, and reports one that is missing", async () => {
    expect(await run({ command: "sleep", args: ["30"], timeout: "50 millis" })).toMatchObject({
      failure: { message: "Took too long and was stopped" },
    });
    expect(await run({ command: "clankerscode-missing", args: [] })).toMatchObject({
      failure: { tool: "clankerscode-missing" },
    });
  });
});

const rawIssue = (status: string) => ({
  key: "EMS-7",
  fields: { summary: " Fix the export ", status: { name: status } },
});

describe("JiraClient", () => {
  const jira = <A, E>(f: (client: JiraClient["Service"]) => Effect.Effect<A, E>) =>
    Effect.flatMap(JiraClient, f);

  it("searches and links issues", async () => {
    const { result, requests } = await withCli(
      () => [rawIssue("To Do")],
      jira((client) => client.search("labels = agent", 5)),
    );
    expect(result).toEqual([
      {
        key: "EMS-7",
        summary: "Fix the export",
        status: "To Do",
        statusCategory: "unknown",
        issueType: "Task",
        assignee: null,
        assigneeEmail: null,
        url: "https://jira.test/browse/EMS-7",
      },
    ]);
    expect(requests[0]?.args).toEqual(
      [
        "jira",
        "workitem",
        "search",
        "--jql",
        "labels = agent",
        "--fields",
        "key,summary,status,issuetype,assignee",
      ].concat(["--limit", "5", "--json"]),
    );
  });

  it("assigns and moves a ticket, and skips the move when it is already there", async () => {
    let status = "To Do";
    const reply = (line: string) => {
      if (line.includes("transition")) status = "in progress";
      return line.includes("view") ? rawIssue(status) : "";
    };
    const pickUp = jira((client) => client.pickUp(issueKey));
    const first = await withCli(reply, pickUp);
    expect(first.lines[0]).toBe("acli jira workitem assign --key EMS-7 --assignee @me --yes");
    expect(first.lines[2]).toBe(
      "acli jira workitem transition --key EMS-7 --status In Progress --yes",
    );
    const second = await withCli(reply, pickUp);
    expect(second.lines.some((line) => line.includes("transition"))).toBe(false);
  });

  it("notices a transition that Jira refused with exit code 0", async () => {
    const { result } = await withCli(
      (line) => (line.includes("view") ? rawIssue("Blocked") : ""),
      jira((client) => Effect.flip(client.pickUp(issueKey))),
    );
    expect(result.message).toBe('EMS-7 is still "Blocked" after moving it to "In Progress"');
  });

  it("blames the tool for output it can't read", async () => {
    const { result } = await withCli(
      () => "<html>",
      jira((client) => Effect.flip(client.get(issueKey))),
    );
    expect(result).toMatchObject({
      tool: "acli",
      message: expect.stringContaining("Unexpected output"),
    });
  });
});

describe("GitClient", () => {
  const git = <A, E>(f: (client: GitClient["Service"]) => Effect.Effect<A, E>) =>
    Effect.flatMap(GitClient, f);

  it("pushes exactly one branch, never by force", async () => {
    const { result, lines, requests } = await withCli(
      (line) => (line.includes("rev-parse") ? "abc123\n" : ""),
      git((client) => client.push("/code/app", "feature/EMS-7")),
    );
    expect(result).toBe("abc123");
    expect(requests[1]?.cwd).toBe("/code/app");
    expect(lines[1]).toBe("git push origin refs/heads/feature/EMS-7:refs/heads/feature/EMS-7");
  });

  it("lists commits", async () => {
    const { result } = await withCli(
      () => "a1|2026-12-24|one\n\nb2|2026-12-23|two\n",
      git((client) =>
        client.commitsSince({ repositoryPath: "/code/app", author: "dev", since: "2026-12-18" }),
      ),
    );
    expect(result).toEqual(["a1|2026-12-24|one", "b2|2026-12-23|two"]);
  });
});

describe("AzureDevOpsClient", () => {
  const azure = <A, E>(f: (client: AzureDevOpsClient["Service"]) => Effect.Effect<A, E>) =>
    Effect.flatMap(AzureDevOpsClient, f);
  const text = (value: string) => NonBlankString.make(value);
  const repository: AzureRepository = {
    organization: text("https://dev.azure.com/acme/"),
    project: text("My Team"),
    repository: text("App"),
  };
  const open = azure((client) =>
    client.openPullRequest({
      repository,
      sourceBranch: "feature/EMS-7",
      targetBranch: "develop",
      title: "EMS-7: Fix",
      description: "x".repeat(5000),
    }),
  );
  const url = "https://dev.azure.com/acme/My%20Team/_git/App/pullrequest/42";

  it("opens a PR within Azure's description limit", async () => {
    const { result, requests } = await withCli(
      (line) => (line.includes("pr list") ? [] : { pullRequestId: 42 }),
      open,
    );
    expect(result).toEqual({ prId: 42, url });
    const args = requests[1]?.args ?? [];
    expect(args.slice(0, 3)).toEqual(["repos", "pr", "create"]);
    expect(args[args.indexOf("--target-branch") + 1]).toBe("develop");
    expect(args[args.indexOf("--description") + 1]).toHaveLength(4000);
  });

  it("adopts the PR a crash left behind", async () => {
    const { result, lines } = await withCli(() => [{ pullRequestId: 42 }], open);
    expect(result).toEqual({ prId: 42, url });
    expect(lines).toHaveLength(1);
  });

  const build = (id: number, name: string, status: string, result: string | null, at: string) => ({
    id,
    status,
    result,
    queueTime: at,
    definition: { name },
  });
  const status = (id: number, state: string, at: string) => ({
    id,
    state,
    description: null,
    targetUrl: "https://github.test/run",
    creationDate: at,
    context: { name: "build", genre: "github-actions" },
  });
  const early = "2026-12-24T08:00:00Z";
  const late = "2026-12-24T10:00:00Z";
  const reply = (line: string) => {
    if (line.includes("pr show")) return { status: "active" };
    if (line.includes("pipelines runs")) {
      return [
        build(1, "backend", "completed", "succeeded", early),
        build(3, "backend", "completed", "failed", late),
        build(2, "frontend", "completed", "succeeded", early),
      ];
    }
    if (line.includes("pullRequestStatuses")) {
      return {
        value: [
          status(1, "pending", early),
          status(2, "succeeded", late),
          status(3, "notSet", early),
        ],
      };
    }
    return {
      records: [
        {
          type: "Task",
          name: "dotnet test",
          result: "failed",
          issues: [{ type: "error", message: "2 failed" }],
        },
        { type: "Job", name: "Build", result: "failed", issues: null },
      ],
    };
  };
  const look = (since: Option.Option<DateTime.Utc>) =>
    azure((client) => client.pullRequestStatus(repository, PrId.make(42), since));

  it("reads the newest result of each check, with the failed tasks", async () => {
    const onlyBuilds = (line: string) =>
      line.includes("pullRequestStatuses")
        ? { value: [status(1, "pending", early), status(2, "succeeded", late)] }
        : reply(line);
    const { result, lines } = await withCli(onlyBuilds, look(Option.none()));
    expect(result).toEqual({
      state: "active",
      checks: [
        {
          name: "backend",
          state: "failed",
          url: "https://dev.azure.com/acme/My%20Team/_build/results?buildId=3",
          details: "dotnet test: 2 failed",
        },
        expect.objectContaining({ name: "frontend", state: "passed" }),
        {
          name: "github-actions/build",
          state: "passed",
          url: "https://github.test/run",
          details: "",
        },
      ],
    });
    expect(lines.some((line) => line.includes("--branch refs/pull/42/merge"))).toBe(true);
  });

  it("leaves out results from before the last push", async () => {
    const { result } = await withCli(
      reply,
      look(Option.some(DateTime.makeUnsafe("2026-12-24T09:00:00Z"))),
    );
    expect(result.checks.map(({ name }) => name)).toEqual(["backend", "github-actions/build"]);
  });

  it("lists PRs by role", async () => {
    const { result, lines } = await withCli(
      () => [
        {
          pullRequestId: 7,
          title: "T",
          status: "active",
          creationDate: "2026-12-24T08:00:00.123456+00:00",
          closedDate: null,
          repository: { name: "App" },
        },
      ],
      azure((client) =>
        client.listPullRequests({
          organization: "https://dev.azure.com/acme",
          project: "TMS",
          role: "reviewer",
          email: "dev@acme.test",
        }),
      ),
    );
    expect(result).toMatchObject([{ prId: 7, repository: "App", closed: { _tag: "None" } }]);
    expect(lines[0]).toContain("--reviewer dev@acme.test");
  });
});

describe("T3ThreadClient", () => {
  const t3 = <A, E>(f: (client: T3ThreadClient["Service"]) => Effect.Effect<A, E>) =>
    Effect.flatMap(T3ThreadClient, f);
  const shown = (thread: object, error: string | null = null) => ({
    thread: {
      status: "completed",
      latestRunId: "run-1",
      branch: "feature/EMS-7",
      link: "https://t3.test/thread-1",
      pendingRequestCount: 0,
      ...thread,
    },
    messages: [{ role: "assistant", runId: "run-1", text: "Done" }],
    error,
  });
  const start = t3((client) =>
    client.start({
      projectPath: "/code/app",
      baseBranch: "develop",
      branch: "feature/EMS-7",
      title: "EMS-7: Fix",
      prompt: "Do it",
    }),
  );

  it("starts a thread in its own worktree with the proof schema", async () => {
    const { result, requests } = await withCli((line) => {
      if (line.includes("thread list")) return [];
      return line.includes("thread show") ? shown({}) : { threadId: "thread-1", runId: "run-1" };
    }, start);
    expect(result).toEqual({ threadId: "thread-1", url: "https://t3.test/thread-1" });
    const schemaFile = path.join(dataDir, "proof.schema.json");
    expect(requests[1]).toMatchObject({
      command: "t3",
      stdin: "Do it",
      args: ["thread", "start", "/code/app", "-", "--title", "EMS-7: Fix"].concat(
        ["--worktree", "develop", "--branch", "feature/EMS-7"],
        ["--output-schema", schemaFile, "--json"],
      ),
    });
    expect(JSON.parse(readFileSync(schemaFile, "utf8"))).toMatchObject({
      type: "object",
      required: ["summary", "changedFiles", "checks", "artifacts"],
    });
  });

  it("finds the thread a crash left behind", async () => {
    const { result, lines } = await withCli(
      () => [{ threadId: "thread-9", title: "EMS-7: Fix" }],
      start,
    );
    expect(result).toEqual({ threadId: "thread-9", url: null });
    expect(lines).toHaveLength(1);
  });

  it.each([
    ["running", shown({ status: "running" }), { _tag: "Busy" }],
    ["idle", shown({}), { _tag: "Idle", runId: "run-1" }],
    ["working in the background", shown({ pendingBackgroundTasks: [{}] }), { _tag: "Busy" }],
    ["asking", shown({ status: "running", pendingRequestCount: 1 }), { _tag: "NeedsAnswer" }],
    [
      "failed",
      shown({ status: "failed" }, "Usage limit"),
      { _tag: "Stopped", reason: "Usage limit" },
    ],
    [
      "interrupted",
      shown({ status: "interrupted" }),
      { _tag: "Stopped", reason: "The run was interrupted" },
    ],
  ])("reads a thread that is %s", async (_, output, activity) => {
    const { result } = await withCli(
      () => output,
      t3((client) => client.show(ThreadId.make("thread-1"))),
    );
    expect(result.activity).toEqual(activity);
  });

  it("sends a message on stdin", async () => {
    const { requests } = await withCli(
      () => ({}),
      t3((client) => client.send(ThreadId.make("thread-1"), "CI failed")),
    );
    expect(requests[0]).toMatchObject({ stdin: "CI failed" });
    expect(requests[0]?.args.slice(0, 4)).toEqual(["thread", "send", "thread-1", "-"]);
  });
});

describe("Notifier", () => {
  const notify = Effect.flatMap(Notifier, (notifier) =>
    notifier.notify({ title: "-EMS-7", body: "a <b> & c" }),
  );

  it("escapes markup and survives a missing notification daemon", async () => {
    const { requests } = await withCli(() => failure("notify-send", "no daemon"), notify);
    expect(requests[0]?.args).toEqual([
      "--app-name=clankerscode",
      "--",
      "-EMS-7",
      "a &lt;b&gt; &amp; c",
    ]);
  });
});

describe("HeadlessLlm", () => {
  const complete = Effect.flatMap(HeadlessLlm, (llm) =>
    llm.complete({ model: "claude-sonnet-5-6", instructions: "Rows only", input: "work" }),
  );

  it("runs one print-mode completion that saves no session and has no tools", async () => {
    const { result, requests } = await withCli(
      () => ({ is_error: false, result: "a\tb" }),
      complete,
    );
    expect(result).toBe("a\tb");
    const args = requests[0]?.args ?? [];
    expect(requests[0]?.stdin).toBe("work");
    expect(args).toContain("--no-session-persistence");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
  });

  it("fails on an error result", async () => {
    const { result } = await withCli(
      () => ({ is_error: true, result: "Limit reached" }),
      Effect.flip(complete),
    );
    expect(result.message).toBe("Limit reached");
  });
});
