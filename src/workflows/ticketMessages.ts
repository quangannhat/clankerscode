import {
  type CiCheck,
  type IssueKey,
  Proof,
  type PullRequestRef,
  type ThreadRef,
} from "../domain/ticket.ts";
import type { Notification } from "../integrations/Notifier.ts";

/** The text the pipeline sends: agent prompts, the PR description and notifications. */

interface Ticket {
  readonly issueKey: IssueKey;
  readonly summary: string;
  readonly issueUrl: string;
}

const PROOF_RULES = [
  "When the work is done, end your final message with one ```json block holding your proof, with exactly these fields:",
  `- ${Object.keys(Proof.fields).join(", ")}`,
  '- `summary`: string; `changedFiles`: string[]; `checks`: { name, outcome: "passed" | "failed" | "skipped", details }[]; `artifacts`: { kind: "screenshot" | "replay" | "log" | "other", path, description }[]',
  "Use absolute paths for artifacts and keep the files. For visible changes, include a screenshot or a replay. Report failing or skipped checks as they are.",
  "If you submit the same data through a tool, still write the block: the pipeline reads it from your message.",
].join("\n");

const COMMIT_RULES =
  "Commit everything on the current branch with new commits. Don't amend, rebase, push or open a pull request: the pipeline does that after you finish.";

export const threadTitle = (ticket: Ticket): string =>
  `${ticket.issueKey}: ${ticket.summary}`.slice(0, 120).trim();

export const startPrompt = (ticket: Ticket): string =>
  [
    `Implement Jira ticket ${ticket.issueKey}: ${ticket.summary}`,
    ticket.issueUrl,
    `Read it in full first with \`acli jira workitem view ${ticket.issueKey}\` and its comments with \`acli jira workitem comment list --key ${ticket.issueKey}\`. Follow this repository's own instructions, and run its relevant checks and tests.`,
    "If something blocks you or the ticket is unclear, ask a question and wait for the answer instead of guessing.",
    COMMIT_RULES,
    PROOF_RULES,
  ].join("\n\n");

export const proofReminder = [
  "Your last message has no proof block. If the work is finished and committed, reply with it now. If you are blocked, ask your question.",
  PROOF_RULES,
].join("\n\n");

export const ciFailurePrompt = (pr: PullRequestRef, checks: ReadonlyArray<CiCheck>): string =>
  [
    `CI failed on PR #${pr.prId} (${pr.url}). Find the cause and fix it.`,
    ...checks
      .filter((check) => check.state === "failed")
      .map((check) => [check.name, check.url, check.details].filter(Boolean).join("\n")),
    COMMIT_RULES,
    PROOF_RULES,
  ].join("\n\n");

const bullets = (lines: ReadonlyArray<string>, empty: string): string =>
  lines.length === 0 ? empty : lines.map((line) => `- ${line}`).join("\n");

export const prDescription = (ticket: Ticket, proof: Proof): string =>
  [
    `Jira: [${ticket.issueKey}](${ticket.issueUrl})`,
    proof.summary,
    `## Checks\n${bullets(
      proof.checks.map((check) => `${check.name}: ${check.outcome}. ${check.details}`),
      "None reported.",
    )}`,
  ].join("\n\n");

const links = (ticket: Ticket, thread: ThreadRef, pr: PullRequestRef): string =>
  [`Jira: ${ticket.issueUrl}`, `T3: ${thread.url ?? thread.threadId}`, `PR: ${pr.url}`].join("\n");

export const prOpenedNotification = (
  ticket: Ticket,
  thread: ThreadRef,
  pr: PullRequestRef,
  proof: Proof,
): Notification => {
  const passed = proof.checks.filter((check) => check.outcome === "passed").length;
  return {
    title: `${ticket.issueKey}: PR #${pr.prId} is open`,
    body: [
      proof.summary,
      `${passed}/${proof.checks.length} checks passed, ${proof.changedFiles.length} files changed, ${proof.artifacts.length} artifacts`,
      links(ticket, thread, pr),
    ].join("\n\n"),
  };
};

export const ciNotification = (
  ticket: Ticket,
  thread: ThreadRef,
  pr: PullRequestRef,
  outcome: "passed" | "failed",
  checks: ReadonlyArray<CiCheck>,
): Notification => {
  const failed = checks.filter((check) => check.state === "failed").map((check) => check.name);
  const detail =
    outcome === "failed"
      ? `Failed: ${failed.join(", ")}`
      : checks.length === 0
        ? "No CI checks ran on this PR."
        : `${checks.length} checks passed.`;
  return {
    title: `${ticket.issueKey}: CI ${outcome} on PR #${pr.prId}`,
    body: [detail, links(ticket, thread, pr)].join("\n\n"),
  };
};
