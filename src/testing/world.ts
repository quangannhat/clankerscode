import { NodeServices } from "@effect/platform-node";
import { DateTime, Duration, Effect, FileSystem, Layer, Option, Predicate } from "effect";
import { DurableClock } from "effect/workflow";
import { AppConfig, type AppConfigSchema } from "../config.ts";
import { NonBlankString } from "../domain/common.ts";
import {
  type CiCheck,
  IssueKey,
  type JiraIssue,
  JiraProjectKey,
  PrId,
  type Proof,
  RunId,
  ThreadId,
} from "../domain/ticket.ts";
import { HeadlessLlm } from "../harness/HeadlessLlm.ts";
import {
  AzureDevOpsClient,
  type PullRequestStatus,
  type PullRequestSummary,
} from "../integrations/AzureDevOpsClient.ts";
import { IntegrationError } from "../integrations/CommandRunner.ts";
import { GitClient } from "../integrations/GitClient.ts";
import { JiraClient } from "../integrations/JiraClient.ts";
import { type Notification, Notifier } from "../integrations/Notifier.ts";
import { T3ThreadClient, type ThreadView } from "../integrations/T3ThreadClient.ts";
import { databaseLayer } from "../runtime/Database.ts";
import { ReadModel } from "../runtime/ReadModel.ts";
import { workflowRuntimeLayer } from "../runtime/WorkflowRuntime.ts";
import { JiraTicketWorkflowLayer, PollPolicy } from "../workflows/JiraTicketWorkflow.ts";
import { RecapWorkflowLayer } from "../workflows/RecapWorkflow.ts";
import { SchedulesLayer } from "../workflows/Schedules.ts";
import { Tickets } from "../workflows/Tickets.ts";
import { Workbench } from "../workflows/Workbench.ts";

const text = (value: string) => NonBlankString.make(value);

export const testConfig: typeof AppConfigSchema.Type = {
  t3Command: [text("t3")],
  desktopNotifications: true,
  tickets: {
    jiraSite: text("https://jira.test"),
    jql: text("labels = agent"),
    scanCron: text("*/15 * * * *"),
    inProgressStatus: text("In Progress"),
    maxActive: 2,
    repositories: [
      {
        jiraProject: JiraProjectKey.make("EMS"),
        target: {
          projectPath: text("/code/app"),
          baseBranch: text("develop"),
          branchPrefix: "fix/",
          azure: {
            organization: text("https://dev.azure.com/acme"),
            project: text("TMS"),
            repository: text("App"),
          },
        },
      },
    ],
  },
  recaps: {
    model: text("claude-sonnet-5-6"),
    azure: { organization: text("https://dev.azure.com/acme"), project: text("TMS") },
    userEmail: text("dev@acme.test"),
    gitAuthor: text("dev"),
    workReposRoot: text("/code"),
    friday: {
      cron: text("0 17 * * 5"),
      projectName: text("App"),
      customer: text("Acme"),
      department: text("DEV"),
      owner: text("dev"),
    },
    monthly: { cron: text("0 17 28 * *"), projectName: text("App") },
  },
};

export const issueKey = IssueKey.make("EMS-7");

export const proof: Proof = {
  summary: "Fixed the export.",
  changedFiles: ["src/export.ts"],
  checks: [{ name: "vitest", outcome: "passed", details: "12 passed" }],
  artifacts: [{ kind: "screenshot", path: "/tmp/after.png", description: "The export dialog" }],
};

const proofMessage = (value: Proof) =>
  `Done.\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

export const busyThread: ThreadView = {
  activity: { _tag: "Busy" },
  branch: "fix/EMS-7-fix-the-export",
  url: "https://t3.test/thread-1",
  messages: [],
};

/** A thread whose run `run` ended with a message: a proof, or any other text. */
export const idleThread = (run: string, message: Proof | string): ThreadView => ({
  ...busyThread,
  activity: { _tag: "Idle", runId: RunId.make(run) },
  messages: [
    {
      role: "assistant",
      runId: RunId.make(run),
      text: Predicate.isString(message) ? message : proofMessage(message),
    },
  ],
});

export const check = (name: string, state: CiCheck["state"], details = ""): CiCheck => ({
  name,
  state,
  url: `https://ci.test/${name}`,
  details,
});

const unavailable = (tool: string, message: string) =>
  Effect.fail(new IntegrationError({ tool, message }));

/**
 * The outside world, as plain state a test reads and changes. It outlives any one runtime, so a
 * test can stop the app, change the world and start the app again on the same database.
 */
export interface World {
  config: typeof AppConfigSchema.Type;
  projects: Array<{ key: JiraProjectKey; name: string }>;
  issues: Array<Omit<JiraIssue, "url">>;
  jiraError: string | null;
  readonly pickedUp: Array<string>;
  readonly threadsStarted: Array<{ branch: string; title: string; prompt: string }>;
  startError: string | null;
  /** Runs once the thread exists but before the app learns its id. */
  onThreadStarted: Effect.Effect<void>;
  thread: ThreadView;
  looks: number;
  readonly sent: Array<string>;
  readonly pushes: Array<string>;
  commit: string;
  readonly prsOpened: Array<{ title: string; description: string; sourceBranch: string }>;
  prError: string | null;
  ci: PullRequestStatus;
  readonly ciSince: Array<Option.Option<DateTime.Utc>>;
  readonly notifications: Array<Notification>;
  gitError: string | null;
  pullRequests: Array<PullRequestSummary>;
  azureError: string | null;
  llmAnswer: string;
  llmError: string | null;
  readonly llmInputs: Array<{ instructions: string; input: string }>;
}

export const makeWorld = (): World => ({
  config: testConfig,
  projects: [{ key: JiraProjectKey.make("EMS"), name: "Energy Management" }],
  issues: [
    {
      key: issueKey,
      summary: "Fix the export",
      status: "To Do",
      statusCategory: "new",
      issueType: "Task",
      assignee: null,
      assigneeEmail: null,
    },
  ],
  jiraError: null,
  pickedUp: [],
  threadsStarted: [],
  startError: null,
  onThreadStarted: Effect.void,
  thread: busyThread,
  looks: 0,
  sent: [],
  pushes: [],
  commit: "commit-1",
  prsOpened: [],
  prError: null,
  ci: { state: "active", checks: [] },
  ciSince: [],
  notifications: [],
  gitError: null,
  pullRequests: [],
  azureError: null,
  llmAnswer: "",
  llmError: null,
  llmInputs: [],
});

export const integrationsLayer = (world: World) =>
  Layer.mergeAll(
    Layer.succeed(AppConfig, world.config),
    Layer.succeed(JiraClient, {
      listProjects: Effect.suspend(() =>
        Predicate.isNotNull(world.jiraError)
          ? unavailable("acli", world.jiraError)
          : Effect.succeed(world.projects),
      ),
      search: () =>
        Predicate.isNotNull(world.jiraError)
          ? unavailable("acli", world.jiraError)
          : Effect.sync(() =>
              world.issues.map((issue) => ({
                ...issue,
                url: text(`https://jira.test/browse/${issue.key}`),
              })),
            ),
      get: (key) => {
        const issue = world.issues.find((candidate) => candidate.key === key);
        return Predicate.isUndefined(issue)
          ? unavailable("acli", `${key} does not exist`)
          : Effect.succeed({ ...issue, url: text(`https://jira.test/browse/${key}`) });
      },
      pickUp: (key) => Effect.sync(() => void world.pickedUp.push(key)),
    }),
    Layer.succeed(T3ThreadClient, {
      start: ({ branch, title, prompt }) =>
        Effect.gen(function* () {
          if (Predicate.isNotNull(world.startError)) {
            return yield* unavailable("t3", world.startError);
          }
          // Like the real client, a thread of the same title is found, not started again.
          if (!world.threadsStarted.some((started) => started.title === title)) {
            world.threadsStarted.push({ branch, title, prompt });
            yield* world.onThreadStarted;
          }
          return { threadId: ThreadId.make("thread-1"), url: text("https://t3.test/thread-1") };
        }),
      show: () =>
        Effect.sync(() => {
          world.looks++;
          return world.thread;
        }),
      send: (_threadId, message) => Effect.sync(() => void world.sent.push(message)),
    }),
    Layer.succeed(GitClient, {
      push: (_path, branch) =>
        Effect.sync(() => {
          world.pushes.push(branch);
          return world.commit;
        }),
      commitsSince: () =>
        Predicate.isNotNull(world.gitError)
          ? unavailable("git", world.gitError)
          : Effect.succeed(["abc1234|2026-12-24|fix: export"]),
    }),
    Layer.succeed(AzureDevOpsClient, {
      openPullRequest: ({ title, description, sourceBranch }) => {
        if (Predicate.isNotNull(world.prError)) return unavailable("az", world.prError);
        return Effect.sync(() => {
          if (world.prsOpened.length === 0) {
            world.prsOpened.push({ title, description, sourceBranch });
          }
          return { prId: PrId.make(42), url: text("https://dev.azure.com/acme/pr/42") };
        });
      },
      pullRequestStatus: (_repository, _prId, since) =>
        Effect.sync(() => {
          world.ciSince.push(since);
          return world.ci;
        }),
      listPullRequests: () =>
        Predicate.isNotNull(world.azureError)
          ? unavailable("az", world.azureError)
          : Effect.succeed(world.pullRequests),
    }),
    Layer.succeed(Notifier, {
      notify: (notification) => Effect.sync(() => void world.notifications.push(notification)),
    }),
    Layer.succeed(HeadlessLlm, {
      complete: ({ instructions, input }) =>
        Effect.suspend(() => {
          world.llmInputs.push({ instructions, input });
          return Predicate.isNotNull(world.llmError)
            ? unavailable("claude", world.llmError)
            : Effect.succeed(world.llmAnswer);
        }),
    }),
    Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (real) => ({
        ...real,
        readDirectory: () => Effect.succeed(["app", "app-worktree"]),
        exists: () => Effect.succeed(true),
      })),
    ).pipe(Layer.provide(NodeServices.layer)),
  );

export interface AppOptions {
  readonly durableSleeps?: boolean;
  readonly schedules?: boolean;
}

/** The app without its HTTP server: real workflows and storage over a fake world. */
export const appLayer = (world: World, dbFile: string, options: AppOptions = {}) =>
  (options.schedules ? SchedulesLayer : Layer.empty).pipe(
    Layer.provideMerge(Layer.mergeAll(Tickets.layer, Workbench.layer)),
    Layer.provideMerge(Layer.mergeAll(JiraTicketWorkflowLayer, RecapWorkflowLayer)),
    Layer.provideMerge(ReadModel.layer),
    Layer.provideMerge(
      workflowRuntimeLayer({
        entityMessagePollInterval: "20 millis",
        entityReplyPollInterval: "20 millis",
        refreshAssignmentsInterval: "50 millis",
        entityTerminationTimeout: "100 millis",
      }),
    ),
    Layer.provideMerge(databaseLayer(dbFile)),
    Layer.provideMerge(integrationsLayer(world)),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(PollPolicy, { first: Duration.millis(10), max: Duration.millis(20) }),
        // Zero makes even these short waits go through the stored timers.
        options.durableSleeps
          ? Layer.succeed(DurableClock.InMemoryThreshold, Duration.zero)
          : Layer.empty,
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
