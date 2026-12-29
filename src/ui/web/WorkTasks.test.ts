import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { describe, expect, it } from "vitest";
import { TaskId } from "../../orchestrator/schema.ts";
import {
  button,
  claudeBot,
  dispatchedTo,
  geminiBot,
  mainProject,
  text,
  workTaskOf,
} from "../../testing/controlPlane.ts";
import { DispatchWorkTask } from "../ControlPlaneLogic.ts";
import {
  NewTaskEvents,
  NewTaskForm,
  UpdateWorkTask,
  WorkTaskEvents,
  WorkTaskView,
} from "./WorkTasks.ts";

const { role } = HtmlLocator;
const comment = role("textbox", { name: "Send back comment" });
const picker = role("combobox", { name: "Delegate to bot" });
const cleared = WorkTaskEvents.Reported({ error: null });

const inReview = workTaskOf("wt-1", "Add trace drawer", {
  status: "in_review",
  assignedBotId: claudeBot.id,
  details: "Implemented",
  activity: [dispatchedTo(claudeBot.id, "task-1")],
});
const props = {
  workTask: inReview,
  bots: [claudeBot, geminiBot],
  roles: [],
  activeRun: null,
  dispatching: false,
  error: null,
};

describe("WorkTaskView", () => {
  it("sends work back with a comment, and keeps the comment when that fails", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(WorkTaskView, props);
        const sendBack = button("Send back");
        s.expect(sendBack).toBeDisabled();
        // Enter still submits a blank one
        s.type(comment, "  ")
          .emitted(cleared)
          .submit(role("form", { name: "Send back" }))
          .emitted(
            WorkTaskEvents.Reported({ error: "Add a comment before sending this task back." }),
          );
        s.type(comment, "Fix null check ")
          .emitted(cleared)
          .click(sendBack)
          .expectExact(DispatchWorkTask)
          .emitted(cleared);
        expect(s.pending[0]?.command.args).toEqual({
          input: {
            workTaskId: inReview.id,
            botId: claudeBot.id,
            session: "resume",
            note: "Fix null check",
          },
        });
        s.fail(DispatchWorkTask, "BotBusy")
          .emitted(WorkTaskEvents.Reported({ error: "BotBusy" }))
          .expect(comment)
          .toHaveValue("Fix null check ");
        s.click(sendBack)
          .emitted(cleared)
          .resolve(DispatchWorkTask, inReview)
          .emitted(WorkTaskEvents.Saved({ workTask: inReview }))
          .expect(comment)
          .toHaveValue("");
      }).pipe(Effect.scoped),
    ));

  it("hands a task to a bot, in a new conversation if asked", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const workTask = workTaskOf("wt-2", "Jira sync");
        const s = yield* HtmlScene.make(WorkTaskView, { ...props, workTask });
        s.expect(button("Delegate")).toBeDisabled();
        s.submit(role("form", { name: "Delegate task" })).emitted(
          WorkTaskEvents.Reported({ error: "Pick a bot to delegate this task to." }),
        );
        s.change(picker, geminiBot.id)
          .emitted(cleared)
          .type(role("textbox", { name: "Delegation note" }), "  be brief ")
          .emitted(cleared)
          .change(role("combobox", { name: "Conversation" }), "new")
          .emitted(cleared)
          .click(button("Delegate"))
          .expectExact(DispatchWorkTask)
          .emitted(cleared);
        expect(s.pending[0]?.command.args).toEqual({
          input: { workTaskId: workTask.id, botId: geminiBot.id, session: "new", note: "be brief" },
        });
        s.resolve(DispatchWorkTask, workTask)
          .emitted(WorkTaskEvents.Saved({ workTask }))
          .expect(picker)
          .toHaveValue("");
      }).pipe(Effect.scoped),
    ));

  it("settles a task by button or by hand, but not while a run is on it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(WorkTaskView, props);
        const status = role("combobox", { name: "Status" });
        const saves = (next: "done" | "todo" | "blocked") => {
          const workTask = { ...inReview, status: next };
          s.expectExact(UpdateWorkTask).emitted(cleared);
          expect(s.pending[0]?.command.args).toEqual({ input: { id: inReview.id, status: next } });
          s.resolve(UpdateWorkTask, workTask)
            .emitted(WorkTaskEvents.Saved({ workTask }))
            .props({ ...props, workTask });
        };
        s.click(button("Accept"));
        saves("done");
        s.click(button("Reopen"));
        saves("todo");
        s.change(status, "blocked");
        saves("blocked");

        // What the banner says, it says here
        s.props({ ...props, error: "BotBusy" })
          .expect(role("alert"))
          .toHaveText("BotBusy");

        s.props({ ...props, dispatching: true })
          .expect(status)
          .toBeDisabled();
        const activeRun = TaskId.make("task-1");
        s.props({ ...props, activeRun })
          .expect(status)
          .toBeDisabled();
        s.expect(button("Accept")).toBeDisabled();
        s.click(button("Run task-1 active →")).emitted(
          WorkTaskEvents.OpenedRun({ taskId: activeRun }),
        );
        s.submit(role("form", { name: "Send back" }));
        expect(s.pending).toHaveLength(0);
      }).pipe(Effect.scoped),
    ));
});

describe("NewTaskForm", () => {
  it("needs a title, and can start a bot on the task right away", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(NewTaskForm, {
          projectId: mainProject.id,
          projectName: mainProject.name,
          bots: [claudeBot],
          creating: false,
        });
        s.click(button("Create Task")).emitted(
          NewTaskEvents.Reported({ error: "Provide a non-empty task title." }),
        );
        s.type(role("textbox", { name: "Task title" }), " Jira sync ")
          .emitted(NewTaskEvents.Reported({ error: null }))
          .type(role("textbox", { name: "Task description" }), "Import issues")
          .emitted(NewTaskEvents.Reported({ error: null }))
          .change(role("combobox", { name: "Start with bot" }), claudeBot.id)
          .emitted(NewTaskEvents.Reported({ error: null }))
          .click(button("Create Task"))
          .emitted(
            NewTaskEvents.Submitted({
              input: {
                projectId: mainProject.id,
                title: text("Jira sync"),
                description: "Import issues",
              },
              delegateTo: claudeBot.id,
            }),
          );
      }).pipe(Effect.scoped),
    ));
});
