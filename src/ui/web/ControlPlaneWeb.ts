import { Match, Predicate } from "effect";
import { Html } from "effect/ui/html";
import type { TaskRecord } from "../../orchestrator/schema.ts";
import { ControlPlaneLogic, ControlPlaneMessage, DelegateTask } from "../ControlPlaneLogic.ts";

/** Thin HTML host adapter over `ControlPlaneLogic` — zero domain logic here. */
export const ControlPlaneWeb = Html.component(ControlPlaneLogic).make({
  view: (h, model) => {
    const visibleTasks = Predicate.isNull(model.selectedBotId)
      ? model.tasks
      : model.tasks.filter((t) => t.state.assignedBotId === model.selectedBotId);

    const renderTaskBody = (task: TaskRecord, streamingDelta: string | undefined) =>
      Match.type<TaskRecord["state"]>().pipe(
        Match.tagsExhaustive({
          Running: (s) =>
            h.div.children(
              h.p.children(streamingDelta ?? "Running..."),
              h.button
                .attr("type", "button")
                .on("click", ControlPlaneMessage.RequestedCancel({ taskId: task.id }))
                .children(`Cancel ${s.assignedBotId}`),
            ),
          WaitingApproval: (s) =>
            h.div.children(
              h.p.children(`Approval required: ${s.approval.toolName}`),
              h.button
                .attr("type", "button")
                .on(
                  "click",
                  ControlPlaneMessage.RequestedApproval({
                    approvalId: s.approval.id,
                    decision: "allow",
                  }),
                )
                .children("Allow"),
              h.button
                .attr("type", "button")
                .on(
                  "click",
                  ControlPlaneMessage.RequestedApproval({
                    approvalId: s.approval.id,
                    decision: "deny",
                  }),
                )
                .children("Deny"),
            ),
          Done: (s) => h.p.children(s.output),
          Failed: (s) => h.p.attr("role", "alert").children(s.error),
          Cancelled: () => h.p.children("Cancelled"),
        }),
      )(task.state);

    return h.main.children(
      h.aside.attr("aria-label", "Bots").children(
        ...model.bots.map((bot) =>
          h.button
            .attr("type", "button")
            .attr("aria-pressed", bot.id === model.selectedBotId ? "true" : "false")
            .on("click", ControlPlaneMessage.SelectedBot({ botId: bot.id }))
            .children(`${bot.name} (${bot.target._tag})`),
        ),
      ),
      h.section.attr("aria-label", "Tasks").children(
        ...visibleTasks.map((task) =>
          h.article
            .key(task.id)
            .children(
              h.h3.children(task.state.prompt),
              renderTaskBody(task, model.deltas[task.id]),
            ),
        ),
        Predicate.isNotNull(model.error) && h.p.attr("role", "alert").children(model.error),
        h.form.on("submit", ControlPlaneMessage.SubmittedPrompt()).children(
          h.input
            .attr("aria-label", "Prompt")
            .value(model.prompt)
            .on("input", ({ value }) => ControlPlaneMessage.ChangedPrompt({ prompt: value })),
          h.button
            .attr("type", "submit")
            .disabled(Predicate.isNull(model.selectedBotId) || h.isRunning(DelegateTask))
            .children("Send"),
        ),
      ),
    );
  },
});
