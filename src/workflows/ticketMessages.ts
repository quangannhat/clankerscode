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
  readonly issueType?: string | undefined;
}

const PROOF_RULES = [
  "When the work is done, end your final message with one ```json block holding your proof, with exactly these fields:",
  `- ${Object.keys(Proof.fields).join(", ")}`,
  '- `prTitle` (optional): conventional commit PR title ending with the Jira key in parentheses, e.g. `fix(helm): short description (PROJ-123)`; `summary`: string; `changedFiles`: string[]; `checks`: { name, outcome: "passed" | "failed" | "skipped", details }[]; `artifacts`: { kind: "screenshot" | "replay" | "log" | "other", path, description }[]',
  "Use absolute paths for artifacts and keep the files. For visible changes, include a screenshot or a replay. Report failing or skipped checks as they are.",
  "If you submit the same data through a tool, still write the block: the pipeline reads it from your message.",
].join("\n");

const COMMIT_RULES =
  "Commit everything on the current branch with new commits. Don't amend, rebase, push or open a pull request: the pipeline does that after you finish.";

type ConventionalType = "fix" | "feat" | "docs" | "chore";

const CONVENTIONAL_TYPES: Readonly<Record<string, ConventionalType>> = {
  bug: "fix",
  defect: "fix",
  incident: "fix",
  hotfix: "fix",
  problem: "fix",
  story: "feat",
  feature: "feat",
  "new feature": "feat",
  epic: "feat",
  improvement: "feat",
  enhancement: "feat",
  docs: "docs",
  documentation: "docs",
  chore: "chore",
  maintenance: "chore",
};

const conventionalType = (issueType: string | undefined): ConventionalType | undefined =>
  CONVENTIONAL_TYPES[(issueType ?? "").trim().toLowerCase()];

const slugify = (text: string, maxLength = 36): string => {
  const cleaned = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned.length <= maxLength) return cleaned;
  const cut = cleaned.slice(0, maxLength + 1);
  const boundary = cut.lastIndexOf("-");
  return (boundary > 0 ? cut.slice(0, boundary) : cleaned.slice(0, maxLength)).replace(/-+$/g, "");
};

/** Branch (and T3 worktree) name: `<type>/<ISSUE_KEY>-<slug>`, e.g. `fix/PROJ-123-repair-export`. */
export const branchName = (ticket: Ticket, fallbackPrefix: string): string => {
  const kind = conventionalType(ticket.issueType);
  const prefix = kind === undefined ? fallbackPrefix : `${kind}/`;
  const slug = slugify(ticket.summary);
  return slug.length > 0 ? `${prefix}${ticket.issueKey}-${slug}` : `${prefix}${ticket.issueKey}`;
};

export const threadTitle = (ticket: Ticket): string =>
  `${ticket.issueKey}: ${ticket.summary}`.slice(0, 120).trim();

const containsIssueKey = (text: string, key: IssueKey): boolean =>
  new RegExp(`(?<![A-Z0-9_])${key}(?![0-9])`).test(text);

/** Conventional commit PR title ending with `(<ISSUE_KEY>)`. */
export const prTitle = (ticket: Ticket, proof: Proof): string => {
  const suffix = ` (${ticket.issueKey})`;
  const custom = (proof.prTitle ?? "").replace(/\s+/g, " ").trim();
  if (custom.length > 0) {
    if (containsIssueKey(custom, ticket.issueKey)) return custom.slice(0, 120).trim();
    const maxBody = Math.max(0, 120 - suffix.length);
    return `${custom.slice(0, maxBody).trim()}${suffix}`;
  }
  const type = conventionalType(ticket.issueType) ?? "fix";
  const body = ticket.summary.replace(/\s+/g, " ").trim();
  if (body.length === 0) return `${type}: ${ticket.issueKey}`;
  const maxBody = Math.max(0, 120 - type.length - 2 - suffix.length);
  return `${type}: ${body.slice(0, maxBody).trim()}${suffix}`;
};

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
