import { Context, DateTime, Duration, Effect, Match, Option, Predicate, Schema } from "effect";
import { Activity, DurableClock, DurableDeferred, Workflow } from "effect/workflow";
import { NonBlankString, Timestamp } from "../domain/common.ts";
import { NotificationId, type NotificationKind } from "../domain/dashboard.ts";
import {
  CiCheck,
  IssueKey,
  type OpenTicketStage,
  type Proof,
  PullRequestRef,
  RepoTarget,
  type RunId,
  type StepStage,
  ThreadRef,
  type TicketStage,
} from "../domain/ticket.ts";
import { AzureDevOpsClient, type PullRequestStatus } from "../integrations/AzureDevOpsClient.ts";
import { GitClient } from "../integrations/GitClient.ts";
import { JiraClient } from "../integrations/JiraClient.ts";
import { Notifier } from "../integrations/Notifier.ts";
import { T3ThreadClient } from "../integrations/T3ThreadClient.ts";
import { ReadModel } from "../runtime/ReadModel.ts";
import { AgentObservation, observeThread } from "./agentObservation.ts";
import {
  branchName,
  ciFailurePrompt,
  ciNotification,
  prDescription,
  prOpenedNotification,
  proofReminder,
  prTitle,
  startPrompt,
  threadTitle,
} from "./ticketMessages.ts";

/**
 * Jira ticket → T3 Code thread → PR → CI, with a person only where one is needed.
 *
 * The issue key identifies the run, so a ticket is picked up once, ever. For that reason a
 * failing step doesn't end the run: it parks on a `DurableDeferred` until someone retries it.
 */
export const JiraTicketWorkflow = Workflow.make("JiraTicketWorkflow", {
  payload: {
    issueKey: IssueKey,
    summary: Schema.String,
    issueUrl: NonBlankString,
    issueType: Schema.optionalKey(Schema.String),
    target: RepoTarget,
  },
  idempotencyKey: ({ issueKey }) => issueKey,
});

/** How often to look at threads and CI: often at first, then less while nothing changes. */
export const PollPolicy = Context.Reference<{
  readonly first: Duration.Duration;
  readonly max: Duration.Duration;
}>("clankerscode/workflows/PollPolicy", {
  defaultValue: () => ({ first: Duration.seconds(30), max: Duration.minutes(3) }),
});

/** Failed looks in a row before the dashboard mentions it. A restart of T3 Code is not news. */
const FAILURES_BEFORE_REPORT = 3;
/** Looks without any check before we take it that none will come. */
const LOOKS_WITHOUT_CHECKS = 5;

class StepError extends Schema.TaggedError<StepError>()("StepError", { message: Schema.String }) {}

export const retryStep = (step: StepStage["_tag"], round: number, attempt: number) =>
  DurableDeferred.make(`Retry/${step}/${round}/${attempt}`);

export const CiDecision = Schema.Literals(["forward", "recheck"]);
export const ciDecision = (round: number) =>
  DurableDeferred.make(`CiDecision/${round}`, { success: CiDecision });

const CiSettled = Schema.TaggedStruct("Settled", {
  outcome: Schema.Literals(["passed", "failed"]),
  checks: Schema.Array(CiCheck),
});
const CiObservation = Schema.Union([
  CiSettled,
  Schema.TaggedStruct("Pending", { checks: Schema.Array(CiCheck) }),
  Schema.TaggedStruct("Closed", { outcome: Schema.Literals(["completed", "abandoned"]) }),
  Schema.TaggedStruct("Unreachable", { error: Schema.String }),
]).pipe(Schema.toTaggedUnion("_tag"));
type CiObservation = typeof CiObservation.Type;

export const observeCi = ({ state, checks }: PullRequestStatus): CiObservation => {
  if (state !== "active") return { _tag: "Closed", outcome: state };
  if (checks.some((check) => check.state === "failed")) {
    return { _tag: "Settled", outcome: "failed", checks };
  }
  return checks.length > 0 && checks.every((check) => check.state === "passed")
    ? { _tag: "Settled", outcome: "passed", checks }
    : { _tag: "Pending", checks };
};

const Published = Schema.Struct({
  pr: PullRequestRef,
  commit: Schema.String,
  /** Taken before the push, with slack for a clock that runs ahead of Azure's. */
  pushedAfter: Timestamp,
});

const run = Effect.fnUntraced(function* (
  ticket: typeof JiraTicketWorkflow.payloadSchema.Type,
  executionId: string,
) {
  const readModel = yield* ReadModel;
  const jira = yield* JiraClient;
  const t3 = yield* T3ThreadClient;
  const git = yield* GitClient;
  const azure = yield* AzureDevOpsClient;
  const notifier = yield* Notifier;
  const poll = yield* PollPolicy;
  const { issueKey, target } = ticket;

  // The body runs again from the top on every resume. So everything with an effect, writing the
  // stage included, happens inside an activity, whose stored result is replayed instead.
  const setStage = (stage: TicketStage) => readModel.setStage(issueKey, stage);

  const step = Effect.fnUntraced(function* <S extends Schema.Constraint, E extends Error>(
    stage: StepStage,
    round: number,
    success: S,
    work: Effect.Effect<S["Type"], E>,
  ) {
    for (let attempt = 1; ; attempt++) {
      const result = yield* Activity.make({
        name: `${stage._tag}/${round}/${attempt}`,
        success,
        error: StepError,
        execute: setStage(stage).pipe(
          Effect.andThen(work),
          Effect.mapError((error) => new StepError({ message: error.message })),
          Effect.catchDefect((defect) =>
            Effect.fail(
              new StepError({
                message: Predicate.isError(defect) ? defect.message : String(defect),
              }),
            ),
          ),
          Effect.tapError(({ message }) =>
            setStage({ _tag: "StepFailed", step: stage, round, attempt, error: message }),
          ),
        ),
      }).pipe(Effect.option);
      if (Option.isSome(result)) return result.value;
      yield* DurableDeferred.await(retryStep(stage._tag, round, attempt));
    }
  });

  /** Waits longer after each look that found nothing new. */
  const pause = (name: string, quietLooks: number) =>
    DurableClock.sleep({
      name,
      duration: Duration.min(Duration.times(poll.first, 1.5 ** quietLooks), poll.max),
    });

  const awaitAgent = Effect.fnUntraced(function* (options: {
    readonly round: number;
    readonly thread: ThreadRef;
    readonly pr: PullRequestRef | null;
    readonly seenRunId: RunId | null;
  }) {
    const { round, thread, pr, seenRunId } = options;
    let previous: AgentObservation["_tag"] = "Working";
    let quietLooks = 0;
    let failures = 0;
    let reminded = false;
    for (let look = 1; ; look++) {
      yield* pause(`agent/${round}/${look}`, quietLooks);
      const seenFailures = failures;
      const wasReminded = reminded;
      const stageOf = (observation: AgentObservation): Option.Option<OpenTicketStage> => {
        const waiting = (reason: string) =>
          Option.some<OpenTicketStage>({ _tag: "WaitingOnUser", thread, pr, reason });
        return Match.value(observation).pipe(
          Match.tagsExhaustive({
            Working: () => Option.some<OpenTicketStage>({ _tag: "AgentWorking", thread, pr }),
            Waiting: ({ reason }) => waiting(reason),
            NoProof: () =>
              wasReminded
                ? waiting("The agent stopped without a proof. Continue it in T3 Code.")
                : Option.none(),
            Finished: () => Option.none(),
            Unreachable: ({ error }) =>
              seenFailures + 1 >= FAILURES_BEFORE_REPORT
                ? waiting(`The T3 thread can't be read: ${error}`)
                : Option.none(),
          }),
        );
      };
      const observation = yield* Activity.make({
        name: `agent/${round}/${look}`,
        success: AgentObservation,
        execute: t3.show(thread.threadId).pipe(
          Effect.map((view) => observeThread(view, seenRunId)),
          Effect.catch(({ message }) =>
            Effect.succeed<AgentObservation>({ _tag: "Unreachable", error: message }),
          ),
          Effect.tap((seen) =>
            Option.match(stageOf(seen), { onNone: () => Effect.void, onSome: setStage }),
          ),
        ),
      });
      if (observation._tag === "Finished") return observation;
      if (observation._tag === "NoProof" && !reminded) {
        reminded = yield* Activity.make({
          name: `remind/${round}/${look}`,
          success: Schema.Boolean,
          execute: t3.send(thread.threadId, proofReminder).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        });
      }
      failures = observation._tag === "Unreachable" ? failures + 1 : 0;
      quietLooks = observation._tag === previous ? quietLooks + 1 : 0;
      previous = observation._tag;
    }
  });

  const awaitCi = Effect.fnUntraced(function* (options: {
    readonly round: number;
    readonly work: Pick<Extract<TicketStage, { _tag: "CiRunning" }>, "thread" | "proof" | "pr">;
    readonly since: Option.Option<DateTime.Utc>;
  }) {
    const { round, work } = options;
    let since = options.since;
    let withoutChecks = 0;
    let failures = 0;
    let passedBefore = false;
    for (let look = 1; ; look++) {
      yield* pause(`ci/${round}/${look}`, look - 1);
      const cutoff = since;
      const seenFailures = failures;
      const observation = yield* Activity.make({
        name: `ci/${round}/${look}`,
        success: CiObservation,
        execute: azure.pullRequestStatus(target.azure, work.pr.prId, cutoff).pipe(
          Effect.map(observeCi),
          Effect.catch(({ message }) =>
            Effect.succeed<CiObservation>({ _tag: "Unreachable", error: message }),
          ),
          Effect.tap((seen) => {
            if (seen._tag === "Closed") return Effect.void;
            if (seen._tag !== "Unreachable") {
              return setStage({ _tag: "CiRunning", ...work, checks: seen.checks, problem: null });
            }
            return seenFailures + 1 < FAILURES_BEFORE_REPORT
              ? Effect.void
              : setStage({ _tag: "CiRunning", ...work, checks: [], problem: seen.error });
          }),
        ),
      });
      failures = observation._tag === "Unreachable" ? failures + 1 : 0;
      if (observation._tag === "Closed") return observation;
      if (observation._tag === "Settled") {
        // Checks register one by one, so one green look can come before the last of them.
        if (observation.outcome === "failed" || passedBefore) return observation;
        passedBefore = true;
        continue;
      }
      passedBefore = false;
      if (observation._tag === "Pending" && observation.checks.length === 0) {
        withoutChecks++;
        if (withoutChecks >= LOOKS_WITHOUT_CHECKS) {
          if (Option.isNone(since)) {
            return CiSettled.make({ outcome: "passed", checks: [] });
          }
          // Nothing ran for the last push, so the results from before it still stand.
          since = Option.none();
          withoutChecks = 0;
        }
      }
    }
  });

  yield* Activity.make({
    name: "track",
    execute: Effect.flatMap(DateTime.now, (now) =>
      readModel.addTicket({
        issueKey,
        executionId: NonBlankString.make(executionId),
        summary: ticket.summary,
        issueUrl: ticket.issueUrl,
        stage: { _tag: "PickingUp" },
        startedAt: now,
        updatedAt: now,
      }),
    ),
  });
  yield* step({ _tag: "PickingUp" }, 1, Schema.Void, jira.pickUp(issueKey));

  const branch = branchName(ticket, target.branchPrefix);
  const thread = yield* step(
    { _tag: "StartingThread" },
    1,
    ThreadRef,
    t3
      .start({
        projectPath: target.projectPath,
        baseBranch: target.baseBranch,
        branch,
        title: threadTitle(ticket),
        prompt: startPrompt(ticket),
      })
      .pipe(Effect.tap((ref) => setStage({ _tag: "AgentWorking", thread: ref, pr: null }))),
  );

  /** Pushes the agent's branch and opens its PR, or finds the one it already has. */
  const publish = (round: number, proof: Proof) =>
    step(
      { _tag: "OpeningPr", thread, proof },
      round,
      Published,
      Effect.gen(function* () {
        // Read on every attempt, since the agent or the user may switch branches.
        const source = (yield* t3.show(thread.threadId)).branch ?? branch;
        if (source === target.baseBranch) {
          // Pushing this would skip the PR.
          return yield* new StepError({
            message: `The thread is on ${source} itself. Move its commits to another branch there, then retry.`,
          });
        }
        const pushedAfter = DateTime.subtract(yield* DateTime.now, { minutes: 1 });
        const commit = yield* git.push(target.projectPath, source);
        const pr = yield* azure.openPullRequest({
          repository: target.azure,
          sourceBranch: source,
          targetBranch: target.baseBranch,
          title: prTitle(ticket, proof),
          description: prDescription(ticket, proof),
        });
        yield* setStage({ _tag: "CiRunning", thread, proof, pr, checks: [], problem: null });
        return { pr, commit, pushedAfter };
      }),
    );

  const recordAndNotify = (
    id: string,
    kind: NotificationKind,
    message: { readonly title: string; readonly body: string },
  ) =>
    Effect.gen(function* () {
      const at = yield* DateTime.now;
      yield* readModel.addNotification({
        id: NotificationId.make(id),
        issueKey,
        kind,
        title: message.title,
        body: message.body,
        at,
        read: false,
      });
      yield* notifier.notify(message);
    });

  let agent = yield* awaitAgent({ round: 1, thread, pr: null, seenRunId: null });
  let published = yield* publish(1, agent.proof);
  yield* Activity.make({
    name: "notify/pr",
    execute: recordAndNotify(
      `${issueKey}/pr`,
      "info",
      prOpenedNotification(ticket, thread, published.pr, agent.proof),
    ),
  });
  let since = Option.none<DateTime.Utc>();

  for (let round = 1; ; round++) {
    const work = { thread, proof: agent.proof, pr: published.pr };
    const ci = yield* awaitCi({ round, work, since });
    if (ci._tag === "Closed") {
      return yield* Activity.make({
        name: `closed/${round}`,
        execute: setStage({ _tag: "PrClosed", ...work, outcome: ci.outcome }),
      });
    }
    yield* Activity.make({
      name: `notify/ci/${round}`,
      execute: setStage(
        ci.outcome === "passed"
          ? { _tag: "CiPassed", ...work, checks: ci.checks }
          : { _tag: "CiFailed", ...work, checks: ci.checks, round },
      ).pipe(
        Effect.andThen(
          recordAndNotify(
            `${issueKey}/ci/${round}`,
            ci.outcome === "passed" ? "success" : "attention",
            ciNotification(ticket, thread, work.pr, ci.outcome, ci.checks),
          ),
        ),
      ),
    });
    if (ci.outcome === "passed") return;

    const decision = yield* DurableDeferred.await(ciDecision(round));
    if (decision === "recheck") continue;
    yield* step(
      { _tag: "ForwardingCiFailure", ...work },
      round,
      Schema.Void,
      t3
        .send(thread.threadId, ciFailurePrompt(work.pr, ci.checks))
        .pipe(Effect.andThen(setStage({ _tag: "AgentWorking", thread, pr: work.pr }))),
    );
    agent = yield* awaitAgent({
      round: round + 1,
      thread,
      pr: work.pr,
      seenRunId: agent.runId,
    });
    const before = published.commit;
    published = yield* publish(round + 1, agent.proof);
    if (published.commit !== before) since = Option.some(published.pushedAfter);
  }
});

export const JiraTicketWorkflowLayer = JiraTicketWorkflow.toLayer(run);
