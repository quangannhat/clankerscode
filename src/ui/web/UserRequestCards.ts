import { Match, Predicate } from "effect";
import type { Html } from "effect/ui/html";
import {
  ApprovalAllow,
  ApprovalAllowAlways,
  ApprovalDeny,
  PlanApprove,
  PlanFinishReadOnly,
  QuestionDismissed,
  type QuestionItem,
} from "../../harness/userRequests.ts";
import {
  formatToolInput,
  type ApprovalId,
  type PendingApprovalRequest,
  type PendingPlanRequest,
  type PendingQuestionRequest,
  type PendingRequest,
} from "../../orchestrator/schema.ts";
import {
  ControlPlaneMessage,
  emptyQuestionDraftAnswer,
  isQuestionDraftReady,
  type RequestDraft,
} from "../ControlPlaneLogic.ts";

/** Sidebar badge label summarizing pending user requests on a bot or one-off session. */
export const pendingBadgeText = (requests: ReadonlyArray<PendingRequest>): string => {
  const count = requests.length;
  if (requests.every((r) => r._tag === "Approval")) {
    return count === 1 ? "1 approval" : `${count} approvals`;
  }
  if (requests.every((r) => r._tag === "Question")) {
    return count === 1 ? "1 question" : `${count} questions`;
  }
  if (requests.every((r) => r._tag === "Plan")) {
    return count === 1 ? "1 plan" : `${count} plans`;
  }
  return `${count} waiting`;
};

const renderApprovalCard = (
  h: Html.H<ControlPlaneMessage>,
  request: PendingApprovalRequest,
  draft: RequestDraft | undefined,
  isResolving: boolean,
) => {
  const denyReason =
    Predicate.isNotUndefined(draft) && draft._tag === "ApprovalDraft" ? draft.denyReason : "";
  const formattedInput = formatToolInput(request.input);
  return h.div
    .key(request.id)
    .class("approval-box")
    .children(
      h.div
        .class("approval-head")
        .children(
          h.strong.children(`Approval required: ${request.toolName}`),
          h.span.class("badge badge-warn").children("approval"),
        ),
      h.pre
        .class("approval-cmd")
        .children(
          formattedInput.clipped ? `${formattedInput.text}\n… (clipped)` : formattedInput.text,
        ),
      Predicate.isNotUndefined(request.alwaysAllow) &&
        h.p
          .class("approval-always-note")
          .children(`Always allow will grant: ${request.alwaysAllow.label}`),
      request.takesDenyReason &&
        h.input
          .attr("type", "text")
          .attr("aria-label", "Deny reason")
          .attr("placeholder", "Optional reason for denying…")
          .class("request-reason-input")
          .value(denyReason)
          .on("input", (e) =>
            ControlPlaneMessage.ChangedApprovalDenyReason({
              approvalId: request.id,
              reason: e.value,
            }),
          ),
      h.div.class("row-gap").children(
        h.button
          .attr("type", "button")
          .class("btn btn-primary")
          .disabled(isResolving)
          .on(
            "click",
            ControlPlaneMessage.RequestedApproval({
              approvalId: request.id,
              response: ApprovalAllow.make({}),
            }),
          )
          .children("Allow"),
        Predicate.isNotUndefined(request.alwaysAllow) &&
          h.button
            .attr("type", "button")
            .class("btn")
            .disabled(isResolving)
            .on(
              "click",
              ControlPlaneMessage.RequestedApproval({
                approvalId: request.id,
                response: ApprovalAllowAlways.make({}),
              }),
            )
            .children("Always allow"),
        h.button
          .attr("type", "button")
          .class("btn btn-danger")
          .disabled(isResolving)
          .on("click", ControlPlaneMessage.SubmittedApprovalDeny({ approvalId: request.id }))
          .children("Deny"),
      ),
    );
};

const renderQuestionItem = (
  h: Html.H<ControlPlaneMessage>,
  approvalId: ApprovalId,
  item: QuestionItem,
  draft: RequestDraft | undefined,
  isResolving: boolean,
) => {
  const answers =
    Predicate.isNotUndefined(draft) && draft._tag === "QuestionDraft" ? draft.answers : {};
  const entry = answers[item.id] ?? emptyQuestionDraftAnswer();
  return h.div
    .key(item.id)
    .class("question-item")
    .children(
      h.div
        .class("question-item-head")
        .children(
          Predicate.isNotUndefined(item.header) && h.span.class("chip").children(item.header),
          h.p.class("question-text").children(item.question),
        ),
      item.options.length > 0 &&
        h.div.class("question-options").children(
          ...item.options.map((opt) => {
            const selected = entry.selectedLabels.includes(opt.label);
            return h.button
              .key(opt.label)
              .attr("type", "button")
              .attr("aria-pressed", selected ? "true" : "false")
              .class(selected ? "question-option question-option-selected" : "question-option")
              .disabled(isResolving)
              .on(
                "click",
                ControlPlaneMessage.ToggledQuestionOption({
                  approvalId,
                  questionId: item.id,
                  label: opt.label,
                  multiSelect: item.multiSelect,
                }),
              )
              .children(
                h.span.class("question-option-label").children(opt.label),
                Predicate.isNotUndefined(opt.description) &&
                  opt.description.length > 0 &&
                  h.span.class("question-option-desc").children(opt.description),
              );
          }),
        ),
      item.allowFreeText &&
        h.input
          .attr("type", "text")
          .attr(
            "aria-label",
            item.options.length > 0 ? `Other answer for ${item.question}` : item.question,
          )
          .attr(
            "placeholder",
            item.options.length > 0 ? "Or type another answer…" : "Type your answer…",
          )
          .class("request-reason-input")
          .value(entry.freeText)
          .on("input", (e) =>
            ControlPlaneMessage.ChangedQuestionFreeText({
              approvalId,
              questionId: item.id,
              text: e.value,
              clearSelection: !item.multiSelect,
            }),
          ),
    );
};

const renderQuestionCard = (
  h: Html.H<ControlPlaneMessage>,
  request: PendingQuestionRequest,
  draft: RequestDraft | undefined,
  isResolving: boolean,
) => {
  const ready = isQuestionDraftReady(request.questions, draft);
  const title =
    request.questions.length === 1 ? "Question" : `Questions (${request.questions.length})`;
  return h.div
    .key(request.id)
    .class("approval-box question-box")
    .children(
      h.div
        .class("approval-head")
        .children(
          h.strong.children(title),
          h.span.class("badge badge-warn").children("needs answer"),
        ),
      ...request.questions.map((item) =>
        renderQuestionItem(h, request.id, item, draft, isResolving),
      ),
      h.div.class("row-gap").children(
        h.button
          .attr("type", "button")
          .class("btn btn-primary")
          .disabled(isResolving || !ready)
          .on("click", ControlPlaneMessage.SubmittedQuestionAnswers({ approvalId: request.id }))
          .children("Submit answers"),
        h.button
          .attr("type", "button")
          .class("btn")
          .disabled(isResolving)
          .on(
            "click",
            ControlPlaneMessage.RequestedApproval({
              approvalId: request.id,
              response: QuestionDismissed.make({}),
            }),
          )
          .children("Dismiss"),
      ),
    );
};

const renderPlanCard = (
  h: Html.H<ControlPlaneMessage>,
  request: PendingPlanRequest,
  draft: RequestDraft | undefined,
  isResolving: boolean,
) => {
  const feedback =
    Predicate.isNotUndefined(draft) && draft._tag === "PlanDraft" ? draft.feedback : "";
  return h.div
    .key(request.id)
    .class("approval-box plan-box")
    .children(
      h.div
        .class("approval-head")
        .children(
          h.strong.children("Proposed plan"),
          h.span
            .class("badge badge-warn")
            .children(request.canApprove ? "plan approval" : "read-only role"),
        ),
      h.pre.class("approval-cmd plan-body").children(request.plan),
      !request.canApprove &&
        h.p
          .class("approval-always-note")
          .children("Read-only role — this bot stays in plan mode and cannot edit files."),
      h.input
        .attr("type", "text")
        .attr("aria-label", "Planning feedback")
        .attr("placeholder", "Optional feedback to keep planning…")
        .class("request-reason-input")
        .value(feedback)
        .on("input", (e) =>
          ControlPlaneMessage.ChangedPlanFeedback({
            approvalId: request.id,
            feedback: e.value,
          }),
        ),
      h.div.class("row-gap").children(
        request.canApprove &&
          h.button
            .attr("type", "button")
            .class("btn btn-primary")
            .disabled(isResolving)
            .on(
              "click",
              ControlPlaneMessage.RequestedApproval({
                approvalId: request.id,
                response: PlanApprove.make({}),
              }),
            )
            .children("Approve"),
        !request.canApprove &&
          h.button
            .attr("type", "button")
            .class("btn btn-primary")
            .disabled(isResolving)
            .on(
              "click",
              ControlPlaneMessage.RequestedApproval({
                approvalId: request.id,
                response: PlanFinishReadOnly.make({}),
              }),
            )
            .children("Finish with plan"),
        h.button
          .attr("type", "button")
          .class("btn")
          .disabled(isResolving)
          .on("click", ControlPlaneMessage.SubmittedPlanKeepPlanning({ approvalId: request.id }))
          .children("Keep planning"),
      ),
    );
};

export const renderPendingRequestCard = (
  h: Html.H<ControlPlaneMessage>,
  request: PendingRequest,
  drafts: Readonly<Record<ApprovalId, RequestDraft>>,
  isResolving: boolean,
) =>
  Match.type<PendingRequest>().pipe(
    Match.tagsExhaustive({
      Approval: (r) => renderApprovalCard(h, r, drafts[r.id], isResolving),
      Question: (r) => renderQuestionCard(h, r, drafts[r.id], isResolving),
      Plan: (r) => renderPlanCard(h, r, drafts[r.id], isResolving),
    }),
  )(request);

export const renderNeedsYouBanner = (
  h: Html.H<ControlPlaneMessage>,
  first: PendingRequest,
  totalCount: number,
  who: string,
  isResolving: boolean,
) => {
  const summary = Match.type<PendingRequest>().pipe(
    Match.tagsExhaustive({
      Approval: (r) => `${who} wants to run ${r.toolName}`,
      Question: (r) => `${who} has a question: ${r.questions[0].question}`,
      Plan: () => `${who} proposed a plan`,
    }),
  )(first);

  const actions = Match.type<PendingRequest>().pipe(
    Match.tagsExhaustive({
      Approval: (r) => [
        h.button
          .attr("type", "button")
          .class("btn btn-primary")
          .disabled(isResolving)
          .on(
            "click",
            ControlPlaneMessage.RequestedApproval({
              approvalId: r.id,
              response: ApprovalAllow.make({}),
            }),
          )
          .children("Allow once"),
        h.button
          .attr("type", "button")
          .class("btn btn-danger")
          .disabled(isResolving)
          .on(
            "click",
            ControlPlaneMessage.RequestedApproval({
              approvalId: r.id,
              response: ApprovalDeny.make({}),
            }),
          )
          .children("Deny once"),
        h.button
          .attr("type", "button")
          .class("btn")
          .on("click", ControlPlaneMessage.OpenedTask({ taskId: r.taskId }))
          .children("Inspect"),
      ],
      Question: (r) => [
        h.button
          .attr("type", "button")
          .class("btn btn-primary")
          .on("click", ControlPlaneMessage.OpenedTask({ taskId: r.taskId }))
          .children("Answer"),
        h.button
          .attr("type", "button")
          .class("btn")
          .disabled(isResolving)
          .on(
            "click",
            ControlPlaneMessage.RequestedApproval({
              approvalId: r.id,
              response: QuestionDismissed.make({}),
            }),
          )
          .children("Dismiss"),
      ],
      Plan: (r) => [
        h.button
          .attr("type", "button")
          .class("btn btn-primary")
          .on("click", ControlPlaneMessage.OpenedTask({ taskId: r.taskId }))
          .children("Review plan"),
      ],
    }),
  )(first);

  return h.div
    .attr("role", "region")
    .attr("aria-label", "Needs you")
    .class("needs-bar")
    .children(
      h.div
        .class("needs-left")
        .children(
          h.span.class("dot dot-warn"),
          h.span.class("needs-text").children(`Needs you (${totalCount}): ${summary}`),
        ),
      h.div.class("row-gap").children(...actions),
    );
};
