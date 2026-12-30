import { Predicate } from "effect";
import type { DashboardAction } from "../domain/dashboard.ts";
import { type CiCheck, type StepStage, TicketStage, type TicketRun } from "../domain/ticket.ts";

export type Tone = "working" | "attention" | "good" | "muted";

export interface TicketButton {
  readonly label: string;
  readonly action: DashboardAction;
}

/** How a ticket's stage reads on the dashboard. */
export interface TicketStatus {
  readonly label: string;
  readonly tone: Tone;
  /** One line on why it is here; empty when the label says it all. */
  readonly detail: string;
  readonly buttons: ReadonlyArray<TicketButton>;
}

const STEP_NAMES: Record<StepStage["_tag"], string> = {
  PickingUp: "Picking up in Jira",
  StartingThread: "Starting T3 thread",
  OpeningPr: "Pushing and opening PR",
  ForwardingCiFailure: "Sending CI failure",
};

const checkSummary = (checks: ReadonlyArray<CiCheck>): string => {
  if (checks.length === 0) return "";
  const count = (state: CiCheck["state"]) => checks.filter((c) => c.state === state).length;
  return `${count("passed")} of ${checks.length} checks passed`;
};
const failedChecks = (checks: ReadonlyArray<CiCheck>): string =>
  checks
    .filter((check) => check.state === "failed")
    .map((check) => check.name)
    .join(", ");

export const ticketStatus = ({ issueKey, stage }: TicketRun): TicketStatus => {
  const working = (label: string, detail = ""): TicketStatus => ({
    label,
    tone: "working",
    detail,
    buttons: [],
  });
  const needsYou = (
    label: string,
    detail: string,
    buttons: ReadonlyArray<TicketButton> = [],
  ): TicketStatus => ({ label, tone: "attention", detail, buttons });
  const finished = (label: string, tone: Tone, detail = ""): TicketStatus => ({
    label,
    tone,
    detail,
    buttons: [],
  });
  return TicketStage.match(stage, {
    PickingUp: ({ _tag }) => working(STEP_NAMES[_tag]),
    StartingThread: ({ _tag }) => working(STEP_NAMES[_tag]),
    OpeningPr: ({ _tag }) => working(STEP_NAMES[_tag]),
    ForwardingCiFailure: ({ _tag }) => working(STEP_NAMES[_tag]),
    AgentWorking: ({ pr }) => working(Predicate.isNull(pr) ? "Agent working" : "Agent fixing CI"),
    CiRunning: ({ checks, problem }) =>
      working(
        "CI running",
        Predicate.isNull(problem)
          ? checkSummary(checks)
          : `Can't read CI, still trying: ${problem}`,
      ),
    WaitingOnUser: ({ reason }) => needsYou("Waiting on you", reason),
    CiFailed: ({ checks }) =>
      needsYou("CI failed", failedChecks(checks), [
        { label: "Send CI failure to T3 thread", action: { _tag: "ForwardCiFailure", issueKey } },
        { label: "Check CI again", action: { _tag: "RetryTicket", issueKey } },
      ]),
    StepFailed: ({ step, error }) =>
      needsYou(`${STEP_NAMES[step._tag]} failed`, error, [
        { label: "Retry", action: { _tag: "RetryTicket", issueKey } },
      ]),
    CiPassed: ({ checks }) =>
      finished(
        "CI passed",
        "good",
        checks.length === 0 ? "No CI checks ran on this PR" : checkSummary(checks),
      ),
    PrClosed: ({ outcome }) =>
      outcome === "completed" ? finished("PR merged", "good") : finished("PR abandoned", "muted"),
    Cancelled: () => finished("Cancelled", "muted"),
  });
};
