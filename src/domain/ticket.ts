import { Option, Schema } from "effect";
import { NonBlankString, Timestamp } from "./common.ts";

export const IssueKey = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/)),
  Schema.brand("IssueKey"),
);
export type IssueKey = typeof IssueKey.Type;

export const JiraProjectKey = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[A-Z][A-Z0-9_]*$/)),
  Schema.brand("JiraProjectKey"),
);
export type JiraProjectKey = typeof JiraProjectKey.Type;

export const projectOf = (key: IssueKey): JiraProjectKey =>
  JiraProjectKey.make(key.slice(0, key.lastIndexOf("-")));

export const ThreadId = NonBlankString.pipe(Schema.brand("ThreadId"));
export type ThreadId = typeof ThreadId.Type;

export const RunId = NonBlankString.pipe(Schema.brand("RunId"));
export type RunId = typeof RunId.Type;

export const PrId = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)), Schema.brand("PrId"));
export type PrId = typeof PrId.Type;

export const JiraStatusCategory = Schema.Literals(["new", "indeterminate", "done", "unknown"]);
export type JiraStatusCategory = typeof JiraStatusCategory.Type;

/**
 * Finished work, by Jira's category or by the name "Done": some sites keep
 * "Done" in the in-progress category.
 */
export const isDoneStatus = (status: string, statusCategory: JiraStatusCategory): boolean =>
  statusCategory === "done" || status.trim().toLowerCase() === "done";

export const JiraIssue = Schema.Struct({
  key: IssueKey,
  summary: Schema.String,
  status: Schema.String,
  statusCategory: JiraStatusCategory,
  issueType: Schema.String,
  assignee: Schema.NullOr(Schema.String),
  assigneeEmail: Schema.NullOr(Schema.String),
  url: NonBlankString,
});
export type JiraIssue = typeof JiraIssue.Type;

export const JiraProjectInfo = Schema.Struct({
  key: JiraProjectKey,
  name: Schema.String,
});
export type JiraProjectInfo = typeof JiraProjectInfo.Type;

export const JiraProjectSyncState = Schema.Union([
  Schema.TaggedStruct("NotSynced", {}),
  Schema.TaggedStruct("Synced", {
    at: Timestamp,
    issueCount: Schema.Int,
    error: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("SyncFailed", { at: Timestamp, error: Schema.String }),
]).pipe(Schema.toTaggedUnion("_tag"));
export type JiraProjectSyncState = typeof JiraProjectSyncState.Type;

export const PickedJiraProject = Schema.Struct({
  key: JiraProjectKey,
  name: Schema.String,
  sync: JiraProjectSyncState,
});
export type PickedJiraProject = typeof PickedJiraProject.Type;

export const JiraSyncState = Schema.Union([
  Schema.TaggedStruct("Synced", {
    at: Timestamp,
    issueCount: Schema.Int,
    error: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("SyncFailed", { at: Timestamp, error: Schema.String }),
]).pipe(Schema.toTaggedUnion("_tag"));
export type JiraSyncState = typeof JiraSyncState.Type;

export const AzureRepository = Schema.Struct({
  /** e.g. `https://dev.azure.com/acme` */
  organization: NonBlankString,
  project: NonBlankString,
  repository: NonBlankString,
});
export type AzureRepository = typeof AzureRepository.Type;

/** Where a ticket's code lives. Stored in the workflow payload, so later config edits never change a run. */
export const RepoTarget = Schema.Struct({
  /** Local clone, which is also the T3 Code project folder. */
  projectPath: NonBlankString,
  /** Branch the worktree starts from and the PR targets. */
  baseBranch: NonBlankString,
  branchPrefix: Schema.String,
  azure: AzureRepository,
});
export type RepoTarget = typeof RepoTarget.Type;

export const ThreadRef = Schema.Struct({
  threadId: ThreadId,
  url: Schema.NullOr(NonBlankString),
});
export type ThreadRef = typeof ThreadRef.Type;

export const PullRequestRef = Schema.Struct({ prId: PrId, url: NonBlankString });
export type PullRequestRef = typeof PullRequestRef.Type;

/** What the agent hands back so a person can verify the work in a minute. */
export const Proof = Schema.Struct({
  prTitle: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({
    description:
      "Conventional commit PR title ending with the Jira key in parentheses, e.g. fix(helm): short description (PROJ-123).",
  }),
  summary: Schema.String.annotate({
    description: "What changed and why, in 2-5 plain sentences.",
  }),
  changedFiles: Schema.Array(Schema.String).annotate({
    description: "Repository-relative paths of every file changed.",
  }),
  checks: Schema.Array(
    Schema.Struct({
      name: Schema.String.annotate({ description: "The command or check that was run." }),
      outcome: Schema.Literals(["passed", "failed", "skipped"]),
      details: Schema.String.annotate({ description: "Counts or the key output line." }),
    }),
  ),
  artifacts: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["screenshot", "replay", "log", "other"]),
      path: Schema.String.annotate({ description: "Absolute path of a file on this machine." }),
      description: Schema.String,
    }),
  ).annotate({ description: "Evidence a person can open. Empty when there is none." }),
});
export type Proof = typeof Proof.Type;

export const CiCheck = Schema.Struct({
  name: Schema.String,
  state: Schema.Literals(["pending", "passed", "failed"]),
  url: Schema.NullOr(Schema.String),
  details: Schema.String,
});
export type CiCheck = typeof CiCheck.Type;

/** Steps that can fail and be retried; everything after them is a wait. */
const PickingUp = Schema.TaggedStruct("PickingUp", {});
const StartingThread = Schema.TaggedStruct("StartingThread", {});
const OpeningPr = Schema.TaggedStruct("OpeningPr", { thread: ThreadRef, proof: Proof });
const ForwardingCiFailure = Schema.TaggedStruct("ForwardingCiFailure", {
  thread: ThreadRef,
  proof: Proof,
  pr: PullRequestRef,
});
export const StepStage = Schema.Union([
  PickingUp,
  StartingThread,
  OpeningPr,
  ForwardingCiFailure,
]).pipe(Schema.toTaggedUnion("_tag"));
export type StepStage = typeof StepStage.Type;

const OpenStage = Schema.Union([
  PickingUp,
  StartingThread,
  OpeningPr,
  ForwardingCiFailure,
  /** `pr` is set once the thread is back at work on a CI failure. */
  Schema.TaggedStruct("AgentWorking", { thread: ThreadRef, pr: Schema.NullOr(PullRequestRef) }),
  Schema.TaggedStruct("WaitingOnUser", {
    thread: ThreadRef,
    pr: Schema.NullOr(PullRequestRef),
    reason: Schema.String,
  }),
  Schema.TaggedStruct("CiRunning", {
    thread: ThreadRef,
    proof: Proof,
    pr: PullRequestRef,
    checks: Schema.Array(CiCheck),
    /** Why the latest looks at CI failed, while we keep trying. */
    problem: Schema.NullOr(Schema.String),
  }),
  /** Parked until someone forwards the failure or asks for a re-check. */
  Schema.TaggedStruct("CiFailed", {
    thread: ThreadRef,
    proof: Proof,
    pr: PullRequestRef,
    checks: Schema.Array(CiCheck),
    round: Schema.Int,
  }),
  /** Parked until someone retries the step. */
  Schema.TaggedStruct("StepFailed", {
    step: StepStage,
    attempt: Schema.Int,
    round: Schema.Int,
    error: Schema.String,
  }),
]);

const ClosedStage = Schema.Union([
  Schema.TaggedStruct("CiPassed", {
    thread: ThreadRef,
    proof: Proof,
    pr: PullRequestRef,
    checks: Schema.Array(CiCheck),
  }),
  /** The PR was merged or abandoned before CI settled. */
  Schema.TaggedStruct("PrClosed", {
    thread: ThreadRef,
    proof: Proof,
    pr: PullRequestRef,
    outcome: Schema.Literals(["completed", "abandoned"]),
  }),
  Schema.TaggedStruct("Cancelled", { during: OpenStage }),
]);

export const TicketStage = Schema.Union([...OpenStage.members, ...ClosedStage.members]).pipe(
  Schema.toTaggedUnion("_tag"),
);
export type TicketStage = typeof TicketStage.Type;
export type OpenTicketStage = typeof OpenStage.Type;

export const isOpen = Schema.is(OpenStage);

/** Whether an agent still has work to do, which is what the scan's `maxActive` limits. */
export const occupiesAgent = (stage: TicketStage): boolean =>
  TicketStage.isAnyOf(["PickingUp", "StartingThread", "AgentWorking", "WaitingOnUser"])(stage) ||
  (stage._tag === "StepFailed" && stage.step._tag !== "OpeningPr");

export const TicketRun = Schema.Struct({
  issueKey: IssueKey,
  executionId: NonBlankString,
  summary: Schema.String,
  issueUrl: NonBlankString,
  stage: TicketStage,
  startedAt: Timestamp,
  /** When the stage last changed. */
  updatedAt: Timestamp,
});
export type TicketRun = typeof TicketRun.Type;

export interface StageLinks {
  readonly thread: Option.Option<ThreadRef>;
  readonly pr: Option.Option<PullRequestRef>;
  readonly proof: Option.Option<Proof>;
}

/** The links and proof a stage carries, wherever the lifecycle put them. */
export const stageLinks = (stage: TicketStage): StageLinks => {
  if (stage._tag === "Cancelled") return stageLinks(stage.during);
  if (stage._tag === "StepFailed") return stageLinks(stage.step);
  return {
    thread: "thread" in stage ? Option.some(stage.thread) : Option.none(),
    pr: "pr" in stage ? Option.fromNullOr(stage.pr) : Option.none(),
    proof: "proof" in stage ? Option.some(stage.proof) : Option.none(),
  };
};

export const SkippedIssue = Schema.Struct({ issueKey: IssueKey, reason: Schema.String });

export const ScanReport = Schema.Union([
  Schema.TaggedStruct("ScanCompleted", {
    at: Timestamp,
    found: Schema.Int,
    started: Schema.Array(IssueKey),
    skipped: Schema.Array(SkippedIssue),
  }),
  Schema.TaggedStruct("ScanFailed", { at: Timestamp, error: Schema.String }),
]).pipe(Schema.toTaggedUnion("_tag"));
export type ScanReport = typeof ScanReport.Type;
