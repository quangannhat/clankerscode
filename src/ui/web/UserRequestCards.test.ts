import { Effect } from "effect";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import {
  AlwaysAllowOffer,
  ApprovalAllow,
  ApprovalAllowAlways,
  ApprovalDeny,
  ClaudeAcceptEditsGrant,
  PlanApprove,
  PlanFinishReadOnly,
  PlanKeepPlanning,
  QuestionAnswered,
  QuestionDismissed,
  QuestionItem,
  QuestionOption,
  type UserResponse,
} from "../../harness/userRequests.ts";
import {
  ApprovalId,
  PendingApprovalRequest,
  PendingPlanRequest,
  PendingQuestionRequest,
  type PendingRequest,
  TaskId,
  TaskWaitingApproval,
} from "../../orchestrator/schema.ts";
import {
  button,
  claudeBot,
  geminiBot,
  mainProject,
  openPage,
  projectOf,
  runOf,
  text,
  textWithin,
} from "../../testing/controlPlane.ts";
import { ControlPlaneMessage, ResolveApproval } from "../ControlPlaneLogic.ts";
import { answersOf } from "./UserRequestCards.ts";

const { role } = HtmlLocator;
const banner = role("region", { name: "Needs you" });
const asked = {
  id: ApprovalId.make("request-1"),
  taskId: TaskId.make("task-1"),
  owner: { _tag: "Bot", botId: claudeBot.id },
} as const;

/** The page with Claude Bot waiting on `request`, and a check of what answering it sends. */
const waitingOn = Effect.fnUntraced(function* (
  request: PendingRequest,
  snapshot: Parameters<typeof openPage>[0] = {},
) {
  const page = yield* openPage({
    ...snapshot,
    tasks: [
      runOf(
        "task-1",
        claudeBot.id,
        TaskWaitingApproval.make({ prompt: text("Work"), approvals: [request] }),
      ),
    ],
  });
  const { s } = page;
  const answers = (locator: Parameters<typeof s.click>[0], response: UserResponse) =>
    s
      .click(locator)
      .expectExact(ResolveApproval.make({ approvalId: request.id, response }))
      .resolve(ResolveApproval, ControlPlaneMessage.CommandSucceeded());
  return { ...page, answers };
});

const question = (id: string, over: Partial<QuestionItem> = {}) =>
  QuestionItem.make({
    id: text(id),
    question: text(`${id}?`),
    options: [],
    multiSelect: false,
    allowFreeText: true,
    ...over,
  });
const option = (label: string) => QuestionOption.make({ label: text(label) });

describe("request cards", () => {
  it("allows once or always, and denies with a reason", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, answers } = yield* waitingOn(
          PendingApprovalRequest.make({
            ...asked,
            toolName: text("Edit"),
            input: { file_path: "a.ts" },
            alwaysAllow: AlwaysAllowOffer.make({
              label: text("Allow auto-accept file edits for this conversation"),
              grants: [ClaudeAcceptEditsGrant.make({})],
            }),
            takesDenyReason: true,
          }),
        );
        expect(textWithin(s.get(role("main")))).toContain(
          "Always allow will grant: Allow auto-accept file edits for this conversation",
        );
        answers(button("Always allow"), ApprovalAllowAlways.make({}));
        s.type(role("textbox", { name: "Deny reason" }), "Not that file ");
        answers(button("Deny"), ApprovalDeny.make({ reason: text("Not that file") }));
      }).pipe(Effect.scoped),
    ));

  it("offers only what a plain approval takes", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, answers } = yield* waitingOn(
          PendingApprovalRequest.make({ ...asked, toolName: text("Bash"), input: {} }),
        );
        s.expect(button("Always allow")).toBeAbsent();
        s.expect(role("textbox", { name: "Deny reason" })).toBeAbsent();
        answers(button("Allow"), ApprovalAllow.make({}));
        answers(button("Deny once"), ApprovalDeny.make({}));
      }).pipe(Effect.scoped),
    ));

  it("answers or dismisses questions", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, answers } = yield* waitingOn(
          PendingQuestionRequest.make({
            ...asked,
            questions: [
              question("pet", { options: [option("Cat"), option("Dog")] }),
              question("traits", {
                options: [option("Fast"), option("Quiet")],
                multiSelect: true,
              }),
            ],
          }),
        );
        s.expect(banner).toHaveText(/has a question: pet\?/);
        s.expect(role("complementary", { name: "Project" })).toHaveText(/1 question/);
        s.expect(button("Submit answers")).toBeDisabled();

        // One answer: typing drops the option, and an option drops the text. Several: all are kept.
        const other = role("textbox", { name: "Other answer for pet?" });
        s.click(button("Cat")).type(other, "Newt").expect(button("Cat"));
        s.expect(button("Cat")).toHaveAttribute("aria-pressed", "false");
        s.click(button("Dog")).expect(other).toHaveValue("");
        s.click(button("Quiet"))
          .click(button("Fast"))
          .click(button("Quiet"))
          .type(role("textbox", { name: "Other answer for traits?" }), "Calm");
        answers(
          button("Submit answers"),
          QuestionAnswered.make({
            answers: [
              { questionId: text("pet"), selectedLabels: [text("Dog")] },
              { questionId: text("traits"), selectedLabels: [text("Fast")], freeText: "Calm" },
            ],
          }),
        );
        answers(button("Dismiss").pipe(Locator.inside(banner)), QuestionDismissed.make({}));
      }).pipe(Effect.scoped),
    ));

  it("lets optional questions be skipped but needs the required ones and at least one answer", () => {
    const [must, may] = [question("must"), question("may", { required: false })];
    const isReady = (questions: ReadonlyArray<QuestionItem>, id: string, freeText: string) =>
      answersOf(questions, { [id]: { selectedLabels: [], freeText } })._tag === "Some";
    expect(isReady([must, may], "must", "yes")).toBe(true);
    expect(isReady([must, may], "may", "yes")).toBe(false);
    expect(isReady([may], "may", "  ")).toBe(false);
    expect(isReady([may], "may", "yes")).toBe(true);
  });

  it("approves a plan or keeps planning, and only finishes one in a read-only role", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const plan = { ...asked, plan: text("1. Add tests") };
        const writable = yield* waitingOn(PendingPlanRequest.make({ ...plan, canApprove: true }));
        writable.s.expect(banner).toHaveText(/proposed a plan/);
        writable.answers(button("Approve"), PlanApprove.make({}));
        writable.s.type(role("textbox", { name: "Planning feedback" }), "Also add docs");
        writable.answers(
          button("Keep planning"),
          PlanKeepPlanning.make({ feedback: text("Also add docs") }),
        );

        const readOnly = yield* waitingOn(PendingPlanRequest.make({ ...plan, canApprove: false }));
        readOnly.s.expect(button("Approve")).toBeAbsent();
        readOnly.answers(button("Finish with plan"), PlanFinishReadOnly.make({}));
      }).pipe(Effect.scoped),
    ));

  it("asks from every page, names the project, and opens the bot that's asking", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const side = projectOf({ id: "proj-side", name: "side", cwd: "/tmp/side" });
        const { s, visit } = yield* waitingOn(
          PendingApprovalRequest.make({ ...asked, toolName: text("Bash"), input: {} }),
          { projects: [side, mainProject], bots: [geminiBot, claudeBot] },
        );
        visit(button("Routines"));
        s.expect(banner).toHaveText(/Claude Bot in clankerscode wants to run Bash/);
        visit(button("Inspect"));
        s.expect(button("Claude Bot (Claude)")).toHaveAttribute("aria-pressed", "true");
      }).pipe(Effect.scoped),
    ));
});
