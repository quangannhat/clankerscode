import { Match, Option, Predicate } from "effect";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import {
  ApprovalAllow,
  ApprovalAllowAlways,
  ApprovalDeny,
  PlanApprove,
  PlanFinishReadOnly,
  PlanKeepPlanning,
  QuestionAnswer,
  QuestionAnswered,
  QuestionDismissed,
  type QuestionItem,
  type UserResponse,
} from "../../harness/userRequests.ts";
import {
  formatToolInput,
  type PendingApprovalRequest,
  type PendingPlanRequest,
  type PendingQuestionRequest,
  type PendingRequest,
} from "../../orchestrator/schema.ts";
import {
  ApprovalRequestDraft,
  chatTitle,
  ControlPlaneMessage,
  type ControlPlaneModel,
  goToRun,
  PlanRequestDraft,
  type QuestionDraftAnswer,
  QuestionRequestDraft,
  ResolveApproval,
} from "../ControlPlaneLogic.ts";
import { Button } from "./parts.ts";

type H = Html.H<ControlPlaneMessage>;
type QuestionAnswers = (typeof QuestionRequestDraft.Type)["answers"];

const NOUNS = { Approval: "approval", Question: "question", Plan: "plan" };

/** What a bot or chat waits for, short enough for its sidebar badge. */
export const pendingBadgeText = (requests: ReadonlyArray<PendingRequest>): string => {
  const count = requests.length;
  const [first] = requests;
  return first && requests.every((r) => r._tag === first._tag)
    ? `${count} ${NOUNS[first._tag]}${count === 1 ? "" : "s"}`
    : `${count} waiting`;
};

const noAnswer: QuestionDraftAnswer = { selectedLabels: [], freeText: "" };

/** The answers to send: once every required question has one, and at least one question does. */
export const answersOf = (questions: ReadonlyArray<QuestionItem>, answers: QuestionAnswers) => {
  const entries = questions.map(({ id, required }) => {
    const { selectedLabels, freeText } = answers[id] ?? noAnswer;
    const text = freeText.trim();
    return {
      missing: required,
      answered: selectedLabels.length > 0 || text.length > 0,
      answer:
        text.length > 0
          ? QuestionAnswer.make({ questionId: id, selectedLabels, freeText: text })
          : QuestionAnswer.make({ questionId: id, selectedLabels }),
    };
  });
  return entries.some((e) => e.answered) && entries.every((e) => e.answered || !e.missing)
    ? Option.some(QuestionAnswered.make({ answers: entries.map((e) => e.answer) }))
    : Option.none();
};

/** A button that answers the request. */
const answerButton = (
  h: H,
  request: PendingRequest,
  label: string,
  response: UserResponse,
  cls = "btn",
) =>
  Button(h)
    .class(cls)
    .disabled(h.isRunning(ResolveApproval))
    .on("click", ControlPlaneMessage.RequestedApproval({ approvalId: request.id, response }))
    .children(label);

const card = <C extends View.Children<ControlPlaneMessage>>(
  h: H,
  request: PendingRequest,
  look: { readonly class?: string; readonly title: string; readonly badge: string },
  children: C,
) =>
  h.div
    .key(request.id)
    .class("stack gap-8 approval-box", look.class)
    .children(
      h.div
        .class("split gap-8 approval-head")
        .children(
          h.strong.children(look.title),
          h.span.class("badge badge-warn").children(look.badge),
        ),
      children,
    );

const reasonInput = (
  h: H,
  label: string,
  placeholder: string,
  value: string,
  onInput: (value: string) => ControlPlaneMessage,
) =>
  h.input
    .attr("type", "text")
    .attr("aria-label", label)
    .attr("placeholder", placeholder)
    .class("field request-reason-input")
    .value(value)
    .on("input", (e) => onInput(e.value));

const approvalCard = (h: H, request: PendingApprovalRequest, denyReason: string) => {
  const { text, clipped } = formatToolInput(request.input);
  const reason = denyReason.trim();
  return card(h, request, { title: `Approval required: ${request.toolName}`, badge: "approval" }, [
    h.pre.class("box approval-cmd").children(clipped ? `${text}\n… (clipped)` : text),
    request.alwaysAllow &&
      h.p
        .class("flush muted text-sm")
        .children(`Always allow will grant: ${request.alwaysAllow.label}`),
    request.takesDenyReason &&
      reasonInput(h, "Deny reason", "Optional reason for denying…", denyReason, (denyReason) =>
        ControlPlaneMessage.DraftedRequest({
          approvalId: request.id,
          draft: ApprovalRequestDraft.make({ denyReason }),
        }),
      ),
    h.div
      .class("row wrap gap-8")
      .children(
        answerButton(h, request, "Allow", ApprovalAllow.make({}), "btn btn-primary"),
        request.alwaysAllow &&
          answerButton(h, request, "Always allow", ApprovalAllowAlways.make({})),
        answerButton(
          h,
          request,
          "Deny",
          ApprovalDeny.make(reason ? { reason } : {}),
          "btn btn-danger",
        ),
      ),
  ]);
};

const questionCard = (h: H, request: PendingQuestionRequest, answers: QuestionAnswers) => {
  const { questions } = request;
  const isResolving = h.isRunning(ResolveApproval);
  const response = answersOf(questions, answers);
  const drafted = (id: string, answer: QuestionDraftAnswer) =>
    ControlPlaneMessage.DraftedRequest({
      approvalId: request.id,
      draft: QuestionRequestDraft.make({ answers: { ...answers, [id]: answer } }),
    });
  const question = (item: QuestionItem) => {
    const entry = answers[item.id] ?? noAnswer;
    const picked = entry.selectedLabels;
    const hasOptions = item.options.length > 0;
    /** One answer only: an option replaces typed text, and typing drops the option. */
    const pick = (label: string): QuestionDraftAnswer => {
      if (!item.multiSelect) return { selectedLabels: [label], freeText: "" };
      const selectedLabels = picked.includes(label)
        ? picked.filter((l) => l !== label)
        : [...picked, label];
      return { ...entry, selectedLabels };
    };
    const type = (freeText: string): QuestionDraftAnswer => ({
      selectedLabels: !item.multiSelect && freeText.trim().length > 0 ? [] : picked,
      freeText,
    });
    return h.div
      .key(item.id)
      .class("stack gap-6 box question-item")
      .children(
        h.div
          .class("row wrap gap-6")
          .children(
            item.header && h.span.class("chip").children(item.header),
            h.p.class("question-text").children(item.question),
          ),
        hasOptions &&
          h.div.class("stack gap-6").children(
            item.options.map(({ label, description }) =>
              Button(h)
                .key(label)
                .attr("aria-pressed", picked.includes(label) ? "true" : "false")
                .class(
                  "stack gap-2 field question-option",
                  picked.includes(label) && "question-option-selected",
                )
                .disabled(isResolving)
                .on("click", drafted(item.id, pick(label)))
                .children(
                  h.span.class("text-md bold").children(label),
                  description && h.span.class("muted text-sm").children(description),
                ),
            ),
          ),
        item.allowFreeText &&
          reasonInput(
            h,
            hasOptions ? `Other answer for ${item.question}` : item.question,
            hasOptions ? "Or type another answer…" : "Type your answer…",
            entry.freeText,
            (text) => drafted(item.id, type(text)),
          ),
      );
  };
  return card(
    h,
    request,
    {
      class: "question-box",
      title: questions.length === 1 ? "Question" : `Questions (${questions.length})`,
      badge: "needs answer",
    },
    [
      ...questions.map(question),
      h.div.class("row wrap gap-8").children(
        Button(h)
          .class("btn btn-primary")
          .disabled(isResolving || Option.isNone(response))
          .on("click", () =>
            Option.getOrUndefined(
              Option.map(response, (response) =>
                ControlPlaneMessage.RequestedApproval({ approvalId: request.id, response }),
              ),
            ),
          )
          .children("Submit answers"),
        answerButton(h, request, "Dismiss", QuestionDismissed.make({})),
      ),
    ],
  );
};

const planCard = (h: H, request: PendingPlanRequest, draft: string) => {
  const feedback = draft.trim();
  return card(
    h,
    request,
    {
      class: "plan-box",
      title: "Proposed plan",
      badge: request.canApprove ? "plan approval" : "read-only role",
    },
    [
      h.pre.class("box approval-cmd plan-body").children(request.plan),
      !request.canApprove &&
        h.p
          .class("flush muted text-sm")
          .children("Read-only role — this bot stays in plan mode and cannot edit files."),
      reasonInput(
        h,
        "Planning feedback",
        "Optional feedback to keep planning…",
        draft,
        (feedback) =>
          ControlPlaneMessage.DraftedRequest({
            approvalId: request.id,
            draft: PlanRequestDraft.make({ feedback }),
          }),
      ),
      h.div
        .class("row wrap gap-8")
        .children(
          request.canApprove
            ? answerButton(h, request, "Approve", PlanApprove.make({}), "btn btn-primary")
            : answerButton(
                h,
                request,
                "Finish with plan",
                PlanFinishReadOnly.make({}),
                "btn btn-primary",
              ),
          answerButton(
            h,
            request,
            "Keep planning",
            PlanKeepPlanning.make(feedback ? { feedback } : {}),
          ),
        ),
    ],
  );
};

export const requestCard = (h: H, model: ControlPlaneModel, request: PendingRequest) => {
  const draft = model.requestDrafts[request.id];
  return Match.value(request).pipe(
    Match.tagsExhaustive({
      Approval: (r) => approvalCard(h, r, draft?._tag === "ApprovalDraft" ? draft.denyReason : ""),
      Question: (r) => questionCard(h, r, draft?._tag === "QuestionDraft" ? draft.answers : {}),
      Plan: (r) => planCard(h, r, draft?._tag === "PlanDraft" ? draft.feedback : ""),
    }),
  );
};

/** Who is asking; with several projects, which one too, as the banner is on every page. */
const askerOf = (model: ControlPlaneModel, { owner }: PendingRequest): string => {
  const { id, name, projectId } = Match.value(owner).pipe(
    Match.tagsExhaustive({
      Bot: ({ botId }) => {
        const bot = model.bots.find((b) => b.id === botId);
        return { id: botId, name: bot?.name, projectId: bot?.projectId };
      },
      OneOff: ({ chatSessionId }) => {
        const chat = model.chatSessions.find((s) => s.id === chatSessionId);
        return { id: chatSessionId, name: chat && chatTitle(chat), projectId: chat?.projectId };
      },
    }),
  );
  const project = model.projects.find((p) => p.id === projectId);
  const who = name ?? id;
  return model.projects.length > 1 && project ? `${who} in ${project.name}` : who;
};

/** The first request waiting anywhere, answered here or opened. */
export const needsYouBanner = (h: H, model: ControlPlaneModel) => {
  const pending = model.tasks.flatMap(({ state }) =>
    state._tag === "WaitingApproval" ? state.approvals : [],
  );
  const [first] = pending;
  if (Predicate.isUndefined(first)) return false;
  const who = askerOf(model, first);
  const open = (label: string, cls = "btn btn-primary") =>
    Button(h).class(cls).on("click", goToRun(model, first.taskId)).children(label);
  const { summary, actions } = Match.value(first).pipe(
    Match.tagsExhaustive({
      Approval: (r) => ({
        summary: `${who} wants to run ${r.toolName}`,
        actions: [
          answerButton(h, r, "Allow once", ApprovalAllow.make({}), "btn btn-primary"),
          answerButton(h, r, "Deny once", ApprovalDeny.make({}), "btn btn-danger"),
          open("Inspect", "btn"),
        ],
      }),
      Question: (r) => ({
        summary: `${who} has a question: ${r.questions[0].question}`,
        actions: [open("Answer"), answerButton(h, r, "Dismiss", QuestionDismissed.make({}))],
      }),
      Plan: () => ({ summary: `${who} proposed a plan`, actions: [open("Review plan")] }),
    }),
  );
  return h.div
    .attr("role", "region")
    .attr("aria-label", "Needs you")
    .class("split gap-12 needs-bar")
    .children(
      h.div
        .class("row gap-8 needs-left")
        .children(
          h.span.class("dot dot-warn"),
          h.span.class("clip needs-text").children(`Needs you (${pending.length}): ${summary}`),
        ),
      h.div.class("row wrap gap-8").children(actions),
    );
};
