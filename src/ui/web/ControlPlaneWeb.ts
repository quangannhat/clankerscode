import { Match, Option, Predicate, Schema } from "effect";
import { Html } from "effect/ui/html";
import {
  ClaudeModel,
  GeminiModel,
  type HarnessId,
  type HarnessTarget,
} from "../../harness/schema.ts";
import { BOT_ROLE_PRESETS, BotRolePresetId } from "../../orchestrator/roles.ts";
import type {
  BotConfig,
  PendingApproval,
  ProjectConfig,
  TaskRecord,
  TaskSource,
  WorkTask,
  WorkTaskActivity,
  WorkTaskActor,
  WorkTaskStatus,
} from "../../orchestrator/schema.ts";
import {
  actorLabel,
  CancelTask,
  ControlPlaneLogic,
  ControlPlaneMessage,
  CreateWorkTask,
  DelegateTask,
  DispatchWorkTask,
  RegisterBot,
  RegisterProject,
  ResolveApproval,
  runOriginsOf,
  type ToolTraceEntry,
  type ToolTraceStatus,
} from "../ControlPlaneLogic.ts";
import { type ClankerMood, clankerAvatar } from "./ClankerAvatar.ts";

const decodeBotRolePresetId = Schema.decodeUnknownOption(BotRolePresetId);

/** How a clanker looks while one of its runs is in this state. */
const taskMood = Match.type<TaskRecord["state"]>().pipe(
  Match.tagsExhaustive({
    Running: (): ClankerMood => "working",
    WaitingApproval: (): ClankerMood => "waiting",
    Failed: (): ClankerMood => "broken",
    Done: (): ClankerMood => "idle",
    Cancelled: (): ClankerMood => "idle",
  }),
);

const formatToolInput = (input: unknown): string => {
  if (Predicate.isString(input)) return input;
  try {
    return JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    return String(input);
  }
};

const truncateText = (text: string, maxLen: number): string =>
  text.length <= maxLen ? text : `${text.slice(0, maxLen).trimEnd()}...`;

const runStatusLabel = (state: TaskRecord["state"]): string =>
  Match.type<TaskRecord["state"]>().pipe(
    Match.tagsExhaustive({
      Running: () => "Running",
      WaitingApproval: () => "Needs approval",
      Done: () => "Done",
      Failed: () => "Failed",
      Cancelled: () => "Cancelled",
    }),
  )(state);

const runStatusClass = (state: TaskRecord["state"]): string =>
  Match.type<TaskRecord["state"]>().pipe(
    Match.tagsExhaustive({
      Running: () => "badge badge-info",
      WaitingApproval: () => "badge badge-warn",
      Done: () => "badge badge-ok",
      Failed: () => "badge badge-danger",
      Cancelled: () => "badge badge-muted",
    }),
  )(state);

const workTaskStatusMeta = (
  status: WorkTaskStatus,
): { readonly label: string; readonly cls: string } =>
  Match.value(status).pipe(
    Match.when("todo", () => ({ label: "Todo", cls: "badge badge-muted" })),
    Match.when("in_progress", () => ({ label: "In Progress", cls: "badge badge-info" })),
    Match.when("in_review", () => ({ label: "In Review", cls: "badge badge-warn" })),
    Match.when("blocked", () => ({ label: "Blocked", cls: "badge badge-danger" })),
    Match.when("done", () => ({ label: "Done", cls: "badge badge-ok" })),
    Match.exhaustive,
  );

const sourceBadgeLabel = (source: TaskSource): string =>
  Match.type<TaskSource>().pipe(
    Match.tagsExhaustive({
      Local: () => "Local",
      External: (s) => `${s.provider.toUpperCase()} · ${s.externalKey}`,
    }),
  )(source);

const toolTraceMeta = (status: ToolTraceStatus): { readonly icon: string; readonly cls: string } =>
  Match.value(status).pipe(
    Match.when("running", () => ({ icon: "⋯", cls: "tool-chip tool-running" })),
    Match.when("succeeded", () => ({ icon: "✓", cls: "tool-chip tool-ok" })),
    Match.when("failed", () => ({ icon: "✕", cls: "tool-chip tool-fail" })),
    Match.exhaustive,
  );

const formatTime = (at: number): string =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

/** Thin HTML host adapter over `ControlPlaneLogic` — zero domain logic here. */
export const ControlPlaneWeb = Html.component(ControlPlaneLogic).make({
  view: (h, model) => {
    const projectById = new Map<string, ProjectConfig>(model.projects.map((p) => [p.id, p]));
    const botById = new Map<string, BotConfig>(model.bots.map((b) => [b.id, b]));
    const selectedBot = Predicate.isNotNull(model.selectedBotId)
      ? botById.get(model.selectedBotId)
      : undefined;
    const selectedBotProject = Predicate.isNotUndefined(selectedBot)
      ? projectById.get(selectedBot.projectId)
      : undefined;

    const drawer = model.drawer;
    const selectedRun =
      drawer._tag === "RunDetail" ? model.tasks.find((t) => t.id === drawer.taskId) : undefined;
    const selectedWorkTask =
      drawer._tag === "WorkTaskDetail"
        ? model.workTasks.find((w) => w.id === drawer.workTaskId)
        : undefined;
    const hasDrawer = model.sidebarTab === "sessions" && Predicate.isNotUndefined(selectedRun);

    const allApprovals: Array<PendingApproval> = model.tasks.flatMap((t) =>
      t.state._tag === "WaitingApproval" ? [...t.state.approvals] : [],
    );

    const visibleTurns = Predicate.isNull(model.selectedBotId)
      ? model.tasks
      : model.tasks.filter((t) => t.state.assignedBotId === model.selectedBotId);

    const runOrigins = runOriginsOf(model.workTasks);
    const labelOf = (actor: WorkTaskActor) => actorLabel(actor, model.bots);

    const isResolvingApproval = h.isRunning(ResolveApproval);
    const isCancellingTask = h.isRunning(CancelTask);

    const botStatus = (
      botId: BotConfig["id"],
    ): { mood: ClankerMood; badgeClass: string; badgeText: string } => {
      const botTasks = model.tasks.filter((t) => t.state.assignedBotId === botId);
      const approvalCount = botTasks.reduce(
        (acc, t) => acc + (t.state._tag === "WaitingApproval" ? t.state.approvals.length : 0),
        0,
      );
      if (approvalCount > 0) {
        return {
          mood: "waiting",
          badgeClass: "badge badge-warn",
          badgeText: `${approvalCount} approval`,
        };
      }
      const runningCount = botTasks.filter((t) => t.state._tag === "Running").length;
      if (runningCount > 0) {
        return {
          mood: "working",
          badgeClass: "badge badge-info",
          badgeText: "working",
        };
      }
      if (botTasks.at(-1)?.state._tag === "Failed") {
        return {
          mood: "broken",
          badgeClass: "badge badge-danger",
          badgeText: "broke",
        };
      }
      return {
        mood: "idle",
        badgeClass: "badge badge-muted",
        badgeText: "idle",
      };
    };

    const selectedBotMood: ClankerMood = Predicate.isNotUndefined(selectedBot)
      ? botStatus(selectedBot.id).mood
      : "idle";

    const botPreview = (botId: BotConfig["id"]): string => {
      const botTasks = model.tasks.filter((t) => t.state.assignedBotId === botId);
      const last = botTasks.at(-1);
      if (Predicate.isUndefined(last)) return "No messages yet";
      return Match.type<TaskRecord["state"]>().pipe(
        Match.tagsExhaustive({
          Running: (s) => truncateText(model.deltas[last.id] || s.prompt, 48),
          WaitingApproval: (s) => `Waiting: ${s.approvals[0].toolName}`,
          Done: (s) => truncateText(s.output || s.prompt, 48),
          Failed: (s) => `Failed: ${truncateText(s.error, 40)}`,
          Cancelled: () => "Cancelled",
        }),
      )(last.state);
    };

    const renderApprovalCard = (approval: PendingApproval) =>
      h.div
        .key(approval.id)
        .class("approval-box")
        .children(
          h.div
            .class("approval-head")
            .children(
              h.strong.children(`Approval required: ${approval.toolName}`),
              h.span.class("badge badge-warn").children("allow_once / reject_once"),
            ),
          h.pre.class("approval-cmd").children(formatToolInput(approval.input)),
          h.div.class("row-gap").children(
            h.button
              .attr("type", "button")
              .class("btn btn-primary")
              .disabled(isResolvingApproval)
              .on(
                "click",
                ControlPlaneMessage.RequestedApproval({
                  approvalId: approval.id,
                  decision: "allow",
                }),
              )
              .children("Allow"),
            h.button
              .attr("type", "button")
              .class("btn btn-danger")
              .disabled(isResolvingApproval)
              .on(
                "click",
                ControlPlaneMessage.RequestedApproval({
                  approvalId: approval.id,
                  decision: "deny",
                }),
              )
              .children("Deny"),
          ),
        );

    const renderToolTraceChips = (traces: ReadonlyArray<ToolTraceEntry>) =>
      traces.length > 0 &&
      h.div.class("tool-chips").children(
        ...traces.map((entry) => {
          const meta = toolTraceMeta(entry.status);
          return h.span
            .key(entry.toolCallId)
            .class(meta.cls)
            .children(`${meta.icon} ${entry.name}`);
        }),
      );

    const renderSessionTurn = (task: TaskRecord) => {
      const bot = botById.get(task.state.assignedBotId);
      const botLabel = Predicate.isNotUndefined(bot)
        ? `${bot.name} · ${bot.target.model}`
        : task.state.assignedBotId;
      const streamingDelta = model.deltas[task.id];
      const traces = model.toolTraces[task.id] ?? [];

      const replyContent = Match.type<TaskRecord["state"]>().pipe(
        Match.tagsExhaustive({
          Running: (s) =>
            h.div.class("turn-body").children(
              h.p.class("turn-text").children(streamingDelta ?? "Running..."),
              renderToolTraceChips(traces),
              h.div.class("turn-actions").children(
                h.button
                  .attr("type", "button")
                  .class("btn-link")
                  .on("click", ControlPlaneMessage.OpenedTask({ taskId: task.id }))
                  .children(`Inspect run ${task.id} →`),
                h.button
                  .attr("type", "button")
                  .class("btn btn-danger")
                  .disabled(isCancellingTask)
                  .on("click", ControlPlaneMessage.RequestedCancel({ taskId: task.id }))
                  .children(`Cancel ${s.assignedBotId}`),
              ),
            ),
          WaitingApproval: (s) =>
            h.div.class("turn-body").children(
              Predicate.isNotUndefined(streamingDelta) &&
                streamingDelta.length > 0 &&
                h.p.class("turn-text").children(streamingDelta),
              ...s.approvals.map(renderApprovalCard),
              h.div.class("turn-actions").children(
                h.button
                  .attr("type", "button")
                  .class("btn-link")
                  .on("click", ControlPlaneMessage.OpenedTask({ taskId: task.id }))
                  .children(`Inspect run ${task.id} →`),
                h.button
                  .attr("type", "button")
                  .class("btn btn-danger")
                  .disabled(isCancellingTask)
                  .on("click", ControlPlaneMessage.RequestedCancel({ taskId: task.id }))
                  .children(`Cancel ${s.assignedBotId}`),
              ),
            ),
          Done: (s) =>
            h.div.class("turn-body").children(
              h.p.class("turn-text").children(truncateText(s.output || "Completed.", 280)),
              renderToolTraceChips(traces),
              h.div.class("turn-card").children(
                h.div
                  .class("turn-card-meta")
                  .children(
                    h.span.class("badge badge-ok").children("Done"),
                    h.span.class("mono-muted").children(task.id),
                    Predicate.isNotUndefined(s.costUsd) &&
                      h.span.class("mono-muted").children(`$${s.costUsd.toFixed(4)}`),
                  ),
                h.button
                  .attr("type", "button")
                  .class("btn-link")
                  .on("click", ControlPlaneMessage.OpenedTask({ taskId: task.id }))
                  .children("View details →"),
              ),
            ),
          Failed: (s) =>
            h.div.class("turn-body").children(
              h.p.attr("role", "alert").class("alert-inline").children(s.error),
              h.div.class("turn-card").children(
                h.div
                  .class("turn-card-meta")
                  .children(
                    h.span.class("badge badge-danger").children("Failed"),
                    h.span.class("mono-muted").children(task.id),
                  ),
                h.button
                  .attr("type", "button")
                  .class("btn-link")
                  .on("click", ControlPlaneMessage.OpenedTask({ taskId: task.id }))
                  .children("Inspect run →"),
              ),
            ),
          Cancelled: () =>
            h.div.class("turn-body").children(
              h.p.class("muted-text").children("Cancelled"),
              h.div.class("turn-card").children(
                h.div
                  .class("turn-card-meta")
                  .children(
                    h.span.class("badge badge-muted").children("Cancelled"),
                    h.span.class("mono-muted").children(task.id),
                  ),
                h.button
                  .attr("type", "button")
                  .class("btn-link")
                  .on("click", ControlPlaneMessage.OpenedTask({ taskId: task.id }))
                  .children("Inspect run →"),
              ),
            ),
        }),
      )(task.state);

      const origin = runOrigins.get(task.id);
      const request = Predicate.isNotUndefined(origin)
        ? h.div.class("msg msg-user").children(
            h.div.class("msg-sender").children(`Delegated by ${labelOf(origin.actor)}`),
            h.button
              .attr("type", "button")
              .class("task-origin")
              .on("click", ControlPlaneMessage.OpenedWorkTask({ workTaskId: origin.workTask.id }))
              .children(
                h.span.class("mono-muted").children(`📋 ${origin.workTask.id}`),
                h.span.class("task-origin-title").children(origin.workTask.title),
                h.span
                  .class(workTaskStatusMeta(origin.workTask.status).cls)
                  .children(workTaskStatusMeta(origin.workTask.status).label),
              ),
          )
        : h.div
            .class("msg msg-user")
            .children(
              h.div.class("msg-sender").children("You"),
              h.div
                .class("bubble bubble-user")
                .children(h.h3.class("prompt-heading").children(task.state.prompt)),
            );

      return h.article
        .key(task.id)
        .class("turn-group")
        .children(
          request,
          h.div.class("msg msg-bot").children(
            h.div.class("msg-sender msg-sender-bot").children(
              clankerAvatar(h, {
                seed: task.state.assignedBotId,
                mood: taskMood(task.state),
                size: "sm",
              }),
              botLabel,
            ),
            h.div.class("bubble bubble-bot").children(replyContent),
          ),
        );
    };

    const renderNewProjectForm = () => {
      const form = model.newProjectForm;
      if (form._tag !== "Open") return false;
      return h.form
        .class("new-bot-form")
        .on("submit", ControlPlaneMessage.SubmittedNewProject())
        .children(
          h.input
            .attr("aria-label", "Project name")
            .attr("placeholder", "Project name (e.g. clankerscode)")
            .value(form.name)
            .on("input", ({ value }) =>
              ControlPlaneMessage.ChangedNewProjectField({ field: "name", value }),
            ),
          h.input
            .attr("aria-label", "Project directory")
            .attr("placeholder", "Working dir (e.g. /path/to/repo)")
            .value(form.cwd)
            .on("input", ({ value }) =>
              ControlPlaneMessage.ChangedNewProjectField({ field: "cwd", value }),
            ),
          h.button
            .attr("type", "submit")
            .class("btn btn-primary")
            .disabled(h.isRunning(RegisterProject))
            .children("Create Project"),
        );
    };

    const renderNewBotForm = (project: ProjectConfig) => {
      const form = model.newBotForm;
      if (form._tag !== "Open" || form.projectId !== project.id) return false;
      const {
        harnessValue,
        models,
      }: { readonly harnessValue: HarnessId; readonly models: ReadonlyArray<string> } =
        Match.type<HarnessTarget>().pipe(
          Match.tagsExhaustive({
            Claude: () => ({
              harnessValue: "claude" as const,
              models: ClaudeModel.literals,
            }),
            Gemini: () => ({
              harnessValue: "gemini" as const,
              models: GeminiModel.literals,
            }),
          }),
        )(form.target);
      return h.form
        .class("new-bot-form new-bot-inline")
        .on("submit", ControlPlaneMessage.SubmittedNewBot())
        .children(
          h.input
            .attr("aria-label", "Bot name")
            .attr("placeholder", "Bot name (e.g. @lead)")
            .value(form.name)
            .on("input", ({ value }) =>
              ControlPlaneMessage.ChangedNewBotField({ field: "name", value }),
            ),
          h.div.class("form-row").children(
            h.select
              .attr("aria-label", "Harness")
              .value(harnessValue)
              .on("change", ({ value }) =>
                ControlPlaneMessage.ChangedNewBotField({ field: "harness", value }),
              )
              .children(
                h.option.attr("value", "claude").children("Claude"),
                h.option.attr("value", "gemini").children("Gemini"),
              ),
            h.select
              .attr("aria-label", "Mode")
              .value(form.mode)
              .on("change", ({ value }) =>
                ControlPlaneMessage.ChangedNewBotField({ field: "mode", value }),
              )
              .children(
                h.option.attr("value", "default").children("default"),
                h.option.attr("value", "plan").children("plan"),
              ),
          ),
          h.select
            .attr("aria-label", "Model")
            .value(form.target.model)
            .on("change", ({ value }) =>
              ControlPlaneMessage.ChangedNewBotField({ field: "model", value }),
            )
            .children(...models.map((m) => h.option.key(m).attr("value", m).children(m))),
          h.select
            .attr("aria-label", "Role preset")
            .value("")
            .on("change", ({ value }) => {
              const parsed = decodeBotRolePresetId(value);
              return Option.isSome(parsed)
                ? ControlPlaneMessage.AppliedBotRolePreset({ presetId: parsed.value })
                : undefined;
            })
            .children(
              h.option.attr("value", "").children("Choose a role preset..."),
              ...BOT_ROLE_PRESETS.map((preset) =>
                h.option.key(preset.id).attr("value", preset.id).children(preset.label),
              ),
            ),
          h.textarea
            .attr("aria-label", "Role instructions")
            .attr("placeholder", "Initial instructions / role (optional)...")
            .attr("rows", "3")
            .value(form.systemPrompt)
            .on("input", ({ value }) =>
              ControlPlaneMessage.ChangedNewBotField({ field: "systemPrompt", value }),
            ),
          h.div
            .class("row-gap")
            .children(
              h.button
                .attr("type", "submit")
                .class("btn btn-primary")
                .disabled(h.isRunning(RegisterBot))
                .children("Create Bot"),
              h.button
                .attr("type", "button")
                .class("btn")
                .on("click", ControlPlaneMessage.ClosedNewBotForm())
                .children("Cancel"),
            ),
        );
    };

    const renderRunDrawer = (task: TaskRecord) => {
      const bot = botById.get(task.state.assignedBotId);
      const traces = model.toolTraces[task.id] ?? [];
      const streamingDelta = model.deltas[task.id];
      const fullOutput = Match.type<TaskRecord["state"]>().pipe(
        Match.tagsExhaustive({
          Running: () => streamingDelta ?? "Running...",
          WaitingApproval: () => streamingDelta ?? "Waiting for tool approval...",
          Done: (s) => s.output,
          Failed: (s) => (s.output.length > 0 ? `${s.output}\n\nError: ${s.error}` : s.error),
          Cancelled: (s) => (s.output.length > 0 ? `${s.output}\n\n(Cancelled)` : "Cancelled"),
        }),
      )(task.state);

      const sessionId = task.state.sessionId;

      return h.aside
        .attr("aria-label", "Task Details")
        .class("drawer")
        .children(
          h.div
            .class("drawer-header")
            .children(
              h.div
                .class("row-gap")
                .children(
                  h.strong.children(`Run ${task.id}`),
                  h.span.class(runStatusClass(task.state)).children(runStatusLabel(task.state)),
                ),
              h.button
                .attr("type", "button")
                .class("btn")
                .attr("aria-label", "Close task details")
                .on("click", ControlPlaneMessage.ClosedDrawer())
                .children("Close"),
            ),
          h.div.class("drawer-body").children(
            h.div
              .class("drawer-section")
              .children(
                h.div.class("drawer-label").children("Assigned Bot"),
                h.div
                  .class("drawer-value row-gap")
                  .children(
                    clankerAvatar(h, { seed: task.state.assignedBotId, size: "sm" }),
                    Predicate.isNotUndefined(bot)
                      ? `${bot.name} (${bot.target._tag} · ${bot.target.model})`
                      : task.state.assignedBotId,
                  ),
              ),
            Predicate.isNotUndefined(sessionId) &&
              h.div
                .class("drawer-section")
                .children(
                  h.div.class("drawer-label").children("Session ID"),
                  h.code.class("drawer-code").children(sessionId),
                ),
            h.div
              .class("drawer-section")
              .children(
                h.div.class("drawer-label").children("Prompt"),
                h.p.class("drawer-text").children(task.state.prompt),
              ),
            task.state._tag === "WaitingApproval" &&
              h.div
                .class("drawer-section")
                .children(
                  h.div.class("drawer-label").children("Pending Approvals"),
                  ...task.state.approvals.map(renderApprovalCard),
                ),
            traces.length > 0 &&
              h.div.class("drawer-section").children(
                h.div.class("drawer-label").children(`Tool Calls (${traces.length})`),
                h.div.class("drawer-logs").children(
                  ...traces.map((entry) => {
                    const meta = toolTraceMeta(entry.status);
                    return h.div
                      .key(entry.toolCallId)
                      .class("drawer-log-line")
                      .children(`${meta.icon} ${entry.name} (${entry.status})`);
                  }),
                ),
              ),
            h.div
              .class("drawer-section")
              .children(
                h.div.class("drawer-label").children("Output"),
                h.pre.class("drawer-output").children(fullOutput || "(no output yet)"),
              ),
          ),
        );
    };

    const renderActivity = (entry: WorkTaskActivity, index: number) => {
      const who = labelOf(entry.actor);
      const body = Match.type<WorkTaskActivity>().pipe(
        Match.tagsExhaustive({
          Created: () => h.span.children(`${who} created the task`),
          StatusChanged: (e) =>
            h.span.children(
              `${who} moved it `,
              h.span
                .class(workTaskStatusMeta(e.from).cls)
                .children(workTaskStatusMeta(e.from).label),
              " → ",
              h.span.class(workTaskStatusMeta(e.to).cls).children(workTaskStatusMeta(e.to).label),
            ),
          Note: (e) => h.span.children(h.strong.children(`${who}: `), e.text),
          Dispatched: (e) =>
            h.span.children(
              `${who} handed it to ${botById.get(e.botId)?.name ?? e.botId} · `,
              h.button
                .attr("type", "button")
                .class("btn-link")
                .on("click", ControlPlaneMessage.OpenedTask({ taskId: e.runId }))
                .children(`run ${e.runId} →`),
            ),
        }),
      )(entry);
      return h.li
        .key(`${entry._tag}-${entry.at}-${index}`)
        .class(entry._tag === "Note" ? "activity-item activity-note" : "activity-item")
        .children(
          h.span.class("activity-time").children(formatTime(entry.at)),
          entry.actor._tag === "Bot" && clankerAvatar(h, { seed: entry.actor.botId, size: "sm" }),
          body,
        );
    };

    const renderDelegateBar = (workTask: WorkTask) => {
      const candidates = model.bots.filter((b) => b.projectId === workTask.projectId);
      return h.form
        .attr("aria-label", "Delegate task")
        .class("delegate-bar")
        .on("submit", ControlPlaneMessage.SubmittedDelegate({ workTaskId: workTask.id }))
        .children(
          h.select
            .attr("aria-label", "Delegate to bot")
            .value(model.delegateDraft.botId)
            .on("change", ({ value }) =>
              ControlPlaneMessage.ChangedDelegateDraft({ field: "botId", value }),
            )
            .children(
              h.option.attr("value", "").children("Delegate to bot..."),
              ...candidates.map((b) =>
                h.option.key(b.id).attr("value", b.id).children(`${b.name} (${b.target.model})`),
              ),
            ),
          h.input
            .attr("aria-label", "Delegation note")
            .attr("placeholder", "Note for the bot (optional)")
            .class("delegate-note")
            .value(model.delegateDraft.note)
            .on("input", ({ value }) =>
              ControlPlaneMessage.ChangedDelegateDraft({ field: "note", value }),
            ),
          h.button
            .attr("type", "submit")
            .class("btn btn-primary")
            .disabled(model.delegateDraft.botId.length === 0 || h.isRunning(DispatchWorkTask))
            .children(
              Predicate.isNotUndefined(workTask.assignedBotId) ? "Re-delegate" : "Delegate",
            ),
        );
    };

    const renderWorkTaskReadOnlyView = (workTask: WorkTask) => {
      const project = projectById.get(workTask.projectId);
      const assignedBot = Predicate.isNotUndefined(workTask.assignedBotId)
        ? botById.get(workTask.assignedBotId)
        : undefined;
      const statusMeta = workTaskStatusMeta(workTask.status);

      return h.section
        .attr("aria-label", "Task Details")
        .class("task-view")
        .children(
          h.header
            .class("chat-header")
            .children(
              h.div
                .class("chat-header-col")
                .children(
                  h.div
                    .class("chat-header-row")
                    .children(
                      h.div
                        .class("row-gap")
                        .children(
                          h.strong.class("chat-title").children(workTask.title),
                          h.span.class(statusMeta.cls).children(statusMeta.label),
                          h.span.class("pill").children(sourceBadgeLabel(workTask.source)),
                          Predicate.isNotUndefined(project) &&
                            h.span.class("pill").children(project.name),
                        ),
                      h.span.class("mono-muted").children(workTask.id),
                    ),
                  h.div
                    .class("bot-role-bar")
                    .children(
                      `Status is reported by bots · Assignee: ${Predicate.isNotUndefined(assignedBot) ? assignedBot.name : Predicate.isNotUndefined(workTask.assignedBotId) ? workTask.assignedBotId : "Unassigned"} · Updated ${formatTime(workTask.updatedAt)}`,
                    ),
                ),
            ),
          renderDelegateBar(workTask),
          Predicate.isNotNull(model.error) &&
            h.p.attr("role", "alert").class("error-banner").children(model.error),
          h.div.class("task-view-body").children(
            workTask.description.length > 0 &&
              h.div
                .class("drawer-section")
                .children(
                  h.div.class("drawer-label").children("Description"),
                  h.p.class("drawer-text").children(workTask.description),
                ),
            h.div
              .class("drawer-section")
              .children(
                h.div.class("drawer-label").children("Report"),
                h.pre
                  .class("drawer-output")
                  .children(
                    workTask.details.length > 0
                      ? workTask.details
                      : "No report yet. The working bot writes it with update_work_task.",
                  ),
              ),
            h.div.class("drawer-section").children(
              h.div.class("drawer-label").children(`Activity (${workTask.activity.length})`),
              workTask.activity.length === 0
                ? h.p.class("muted-text").children("No activity yet.")
                : h.ol
                    .attr("aria-label", "Task activity")
                    .class("activity-list")
                    .children(...[...workTask.activity].reverse().map(renderActivity)),
            ),
          ),
        );
    };

    const renderNewWorkTaskForm = (project: ProjectConfig) => {
      const form = model.newWorkTaskForm;
      if (form._tag !== "Open" || form.projectId !== project.id) return false;
      const candidates = model.bots.filter((b) => b.projectId === project.id);
      return h.form
        .attr("aria-label", `New task in ${project.name}`)
        .class("new-bot-form new-bot-inline")
        .on("submit", ControlPlaneMessage.SubmittedNewWorkTask())
        .children(
          h.input
            .attr("aria-label", "Task title")
            .attr("placeholder", "Task title")
            .value(form.title)
            .on("input", ({ value }) =>
              ControlPlaneMessage.ChangedNewWorkTaskField({ field: "title", value }),
            ),
          h.textarea
            .attr("aria-label", "Task description")
            .attr("placeholder", "What needs to be done? (optional)")
            .attr("rows", "3")
            .value(form.description)
            .on("input", ({ value }) =>
              ControlPlaneMessage.ChangedNewWorkTaskField({ field: "description", value }),
            ),
          h.select
            .attr("aria-label", "Start with bot")
            .value(form.delegateToBotId)
            .on("change", ({ value }) =>
              ControlPlaneMessage.ChangedNewWorkTaskField({ field: "delegateToBotId", value }),
            )
            .children(
              h.option.attr("value", "").children("Don't start yet"),
              ...candidates.map((b) =>
                h.option.key(b.id).attr("value", b.id).children(`Start with ${b.name}`),
              ),
            ),
          h.div
            .class("row-gap")
            .children(
              h.button
                .attr("type", "submit")
                .class("btn btn-primary")
                .disabled(h.isRunning(CreateWorkTask))
                .children("Create Task"),
              h.button
                .attr("type", "button")
                .class("btn")
                .on("click", ControlPlaneMessage.ClosedNewWorkTaskForm())
                .children("Cancel"),
            ),
        );
    };

    const firstApproval = allApprovals[0];
    const effectiveSelectedCwd = selectedBot?.cwd ?? selectedBotProject?.cwd;

    return h.div.class("app-root").children(
      Predicate.isNotUndefined(firstApproval) &&
        h.div
          .attr("role", "region")
          .attr("aria-label", "Needs you")
          .class("needs-bar")
          .children(
            h.div
              .class("needs-left")
              .children(
                h.span.class("dot dot-warn"),
                h.span
                  .class("needs-text")
                  .children(
                    `Needs you (${allApprovals.length}): ${botById.get(firstApproval.botId)?.name ?? firstApproval.botId} wants to run ${firstApproval.toolName}`,
                  ),
              ),
            h.div.class("row-gap").children(
              h.button
                .attr("type", "button")
                .class("btn btn-primary")
                .disabled(isResolvingApproval)
                .on(
                  "click",
                  ControlPlaneMessage.RequestedApproval({
                    approvalId: firstApproval.id,
                    decision: "allow",
                  }),
                )
                .children("Allow once"),
              h.button
                .attr("type", "button")
                .class("btn btn-danger")
                .disabled(isResolvingApproval)
                .on(
                  "click",
                  ControlPlaneMessage.RequestedApproval({
                    approvalId: firstApproval.id,
                    decision: "deny",
                  }),
                )
                .children("Deny once"),
              h.button
                .attr("type", "button")
                .class("btn")
                .on("click", ControlPlaneMessage.OpenedTask({ taskId: firstApproval.taskId }))
                .children("Inspect"),
            ),
          ),
      h.main.class(hasDrawer ? "shell shell-with-drawer" : "shell").children(
        h.aside
          .attr("aria-label", "Bots")
          .class("sidebar")
          .children(
            h.div
              .class("brand")
              .children(
                h.img.class("brand-logo").attrs({ src: "/assets/clankers-logo.svg", alt: "" }),
                h.div
                  .class("brand-text")
                  .children(
                    h.strong.class("brand-name").children("clankerscode"),
                    h.span.class("brand-tagline").children("bring your own clankers"),
                  ),
              ),
            h.div.class("sidebar-header").children(
              h.div.class("tab-bar").children(
                h.button
                  .attr("type", "button")
                  .class(model.sidebarTab === "sessions" ? "tab-btn tab-active" : "tab-btn")
                  .attr("aria-pressed", model.sidebarTab === "sessions" ? "true" : "false")
                  .on("click", ControlPlaneMessage.SelectedTab({ tab: "sessions" }))
                  .children(`Sessions (${model.bots.length})`),
                h.button
                  .attr("type", "button")
                  .class(model.sidebarTab === "tasks" ? "tab-btn tab-active" : "tab-btn")
                  .attr("aria-pressed", model.sidebarTab === "tasks" ? "true" : "false")
                  .on("click", ControlPlaneMessage.SelectedTab({ tab: "tasks" }))
                  .children(`Tasks (${model.workTasks.length})`),
              ),
              h.button
                .attr("type", "button")
                .class("btn btn-sm")
                .attr(
                  "aria-label",
                  model.newProjectForm._tag === "Open" ? "Close new project form" : "+ Project",
                )
                .attr("aria-expanded", model.newProjectForm._tag === "Open" ? "true" : "false")
                .on("click", ControlPlaneMessage.ToggledNewProjectForm())
                .children(model.newProjectForm._tag === "Open" ? "×" : "+ Project"),
            ),
            renderNewProjectForm(),
            model.sidebarTab === "sessions"
              ? h.div.class("sidebar-list").children(
                  model.projects.length === 0 &&
                    h.p
                      .class("empty-state")
                      .children("No projects yet. Click + Project to add a workspace."),
                  ...model.projects.map((project) => {
                    const projectBots = model.bots.filter((b) => b.projectId === project.id);
                    const isFormOpen =
                      model.newBotForm._tag === "Open" && model.newBotForm.projectId === project.id;
                    return h.section
                      .key(project.id)
                      .attr("aria-label", `Project ${project.name}`)
                      .class("project-group")
                      .children(
                        h.div.class("project-header").children(
                          h.div
                            .class("project-info")
                            .children(
                              h.span.class("project-name").children(project.name),
                              h.span.class("project-cwd").children(project.cwd),
                            ),
                          h.button
                            .attr("type", "button")
                            .class("btn btn-sm")
                            .attr(
                              "aria-label",
                              isFormOpen
                                ? `Close new bot form for ${project.name}`
                                : `+ Bot in ${project.name}`,
                            )
                            .attr("aria-expanded", isFormOpen ? "true" : "false")
                            .on(
                              "click",
                              ControlPlaneMessage.OpenedNewBotForm({ projectId: project.id }),
                            )
                            .children(isFormOpen ? "×" : "+ Bot"),
                        ),
                        renderNewBotForm(project),
                        projectBots.length === 0 &&
                          !isFormOpen &&
                          h.p.class("project-empty").children("No bots yet"),
                        ...projectBots.map((bot) => {
                          const status = botStatus(bot.id);
                          const isSelected = bot.id === model.selectedBotId;
                          return h.button
                            .key(bot.id)
                            .attr("type", "button")
                            .attr("aria-label", `${bot.name} (${bot.target._tag})`)
                            .attr("aria-pressed", isSelected ? "true" : "false")
                            .class(
                              isSelected
                                ? "bot-item bot-item-avatar bot-item-active"
                                : "bot-item bot-item-avatar",
                            )
                            .on("click", ControlPlaneMessage.SelectedBot({ botId: bot.id }))
                            .children(
                              clankerAvatar(h, { seed: bot.id, mood: status.mood, size: "md" }),
                              h.div
                                .class("bot-item-body")
                                .children(
                                  h.div
                                    .class("bot-row")
                                    .children(
                                      h.span
                                        .class("bot-name")
                                        .children(`${bot.name} (${bot.target._tag})`),
                                      h.span.class(status.badgeClass).children(status.badgeText),
                                    ),
                                  h.div
                                    .class("bot-meta")
                                    .children(`${bot.target.model} · ${bot.mode}`),
                                  h.div.class("bot-preview").children(botPreview(bot.id)),
                                ),
                            );
                        }),
                      );
                  }),
                )
              : h.div.class("sidebar-list").children(
                  model.projects.length === 0 &&
                    h.p.class("empty-state").children("Add a project first to track tasks."),
                  ...model.projects.map((project) => {
                    const projectWorkTasks = model.workTasks.filter(
                      (w) => w.projectId === project.id,
                    );
                    const isTaskFormOpen =
                      model.newWorkTaskForm._tag === "Open" &&
                      model.newWorkTaskForm.projectId === project.id;
                    return h.section
                      .key(project.id)
                      .attr("aria-label", `Tasks in ${project.name}`)
                      .class("project-group")
                      .children(
                        h.div.class("project-header").children(
                          h.div
                            .class("project-info")
                            .children(
                              h.span.class("project-name").children(project.name),
                              h.span
                                .class("project-cwd")
                                .children(`${projectWorkTasks.length} tasks`),
                            ),
                          h.button
                            .attr("type", "button")
                            .class("btn btn-sm")
                            .attr(
                              "aria-label",
                              isTaskFormOpen
                                ? `Close new task form for ${project.name}`
                                : `+ Task in ${project.name}`,
                            )
                            .attr("aria-expanded", isTaskFormOpen ? "true" : "false")
                            .on(
                              "click",
                              ControlPlaneMessage.OpenedNewWorkTaskForm({ projectId: project.id }),
                            )
                            .children(isTaskFormOpen ? "×" : "+ Task"),
                        ),
                        renderNewWorkTaskForm(project),
                        projectWorkTasks.length === 0 &&
                          !isTaskFormOpen &&
                          h.p.class("project-empty").children("No tasks yet"),
                        ...[...projectWorkTasks].reverse().map((wt) => {
                          const meta = workTaskStatusMeta(wt.status);
                          const isSelected =
                            model.drawer._tag === "WorkTaskDetail" &&
                            model.drawer.workTaskId === wt.id;
                          const assignee = Predicate.isNotUndefined(wt.assignedBotId)
                            ? botById.get(wt.assignedBotId)?.name
                            : undefined;
                          const assigneeId = wt.assignedBotId;
                          return h.button
                            .key(wt.id)
                            .attr("type", "button")
                            .attr("aria-pressed", isSelected ? "true" : "false")
                            .class(isSelected ? "bot-item bot-item-active" : "bot-item")
                            .on("click", ControlPlaneMessage.OpenedWorkTask({ workTaskId: wt.id }))
                            .children(
                              h.div
                                .class("bot-row")
                                .children(
                                  h.span.class("bot-name").children(truncateText(wt.title, 24)),
                                  h.span.class(meta.cls).children(meta.label),
                                ),
                              h.div
                                .class("bot-meta bot-meta-assignee")
                                .children(
                                  Predicate.isNotUndefined(assigneeId) &&
                                    clankerAvatar(h, { seed: assigneeId, size: "sm" }),
                                  `${sourceBadgeLabel(wt.source)}${Predicate.isNotUndefined(assignee) ? ` · ${assignee}` : ""}`,
                                ),
                            );
                        }),
                      );
                  }),
                ),
          ),
        model.sidebarTab === "tasks"
          ? Predicate.isNotUndefined(selectedWorkTask)
            ? renderWorkTaskReadOnlyView(selectedWorkTask)
            : h.section
                .attr("aria-label", "Tasks")
                .class("task-view")
                .children(
                  h.header
                    .class("chat-header")
                    .children(
                      h.div
                        .class("chat-header-row")
                        .children(h.strong.class("chat-title").children("Tasks")),
                    ),
                  Predicate.isNotNull(model.error) &&
                    h.p.attr("role", "alert").class("error-banner").children(model.error),
                  h.div
                    .class("empty-chat")
                    .children(
                      h.img.class("mascot").attrs({ src: "/assets/clanker-mascot.svg", alt: "" }),
                      "Create a task with + Task and hand it to a bot. The bot reports status, notes and a report here — you only read. Select a task in the sidebar to inspect it.",
                    ),
                )
          : h.section
              .attr("aria-label", "Tasks")
              .class("chat")
              .children(
                h.header.class("chat-header").children(
                  Predicate.isNotUndefined(selectedBot)
                    ? h.div.class("chat-header-col").children(
                        h.div.class("chat-header-row").children(
                          h.div.class("row-gap").children(
                            clankerAvatar(h, {
                              seed: selectedBot.id,
                              mood: selectedBotMood,
                              size: "lg",
                            }),
                            h.strong.class("chat-title").children(selectedBot.name),
                            Predicate.isNotUndefined(selectedBotProject) &&
                              h.span.class("pill").children(selectedBotProject.name),
                            h.span
                              .class("pill")
                              .children(`${selectedBot.target._tag} · ${selectedBot.target.model}`),
                            h.span.class("pill").children(selectedBot.mode),
                          ),
                          Predicate.isNotUndefined(effectiveSelectedCwd) &&
                            h.span.class("mono-muted").children(effectiveSelectedCwd),
                        ),
                        Predicate.isNotUndefined(selectedBot.systemPrompt) &&
                          h.div
                            .class("bot-role-bar")
                            .children(`Role: ${truncateText(selectedBot.systemPrompt, 120)}`),
                      )
                    : h.div
                        .class("chat-header-row")
                        .children(
                          h.strong.class("chat-title").children("clankerscode"),
                          h.span.class("muted-text").children("Select or create a bot"),
                        ),
                ),
                h.div.class("messages").children(
                  visibleTurns.length === 0 &&
                    h.div.class("empty-chat").children(
                      Predicate.isNotUndefined(selectedBot)
                        ? clankerAvatar(h, {
                            seed: selectedBot.id,
                            mood: selectedBotMood,
                            size: "xl",
                          })
                        : h.img
                            .class("mascot")
                            .attrs({ src: "/assets/clanker-mascot.svg", alt: "" }),
                      h.p.children(
                        Predicate.isNotUndefined(selectedBot)
                          ? `${selectedBot.name} is warmed up and slightly rattling. Give it something to do.`
                          : "No clanker selected. Add a bot under a project in the sidebar to begin.",
                      ),
                    ),
                  ...visibleTurns.map(renderSessionTurn),
                ),
                Predicate.isNotNull(model.error) &&
                  h.p.attr("role", "alert").class("error-banner").children(model.error),
                h.form
                  .class("composer")
                  .on("submit", ControlPlaneMessage.SubmittedPrompt())
                  .children(
                    h.input
                      .attr("aria-label", "Prompt")
                      .attr(
                        "placeholder",
                        Predicate.isNotUndefined(selectedBot)
                          ? `Message ${selectedBot.name}...`
                          : "Select a bot to send a message...",
                      )
                      .class("composer-input")
                      .value(model.prompt)
                      .on("input", ({ value }) =>
                        ControlPlaneMessage.ChangedPrompt({ prompt: value }),
                      ),
                    h.button
                      .attr("type", "submit")
                      .class("btn btn-primary")
                      .disabled(Predicate.isNull(model.selectedBotId) || h.isRunning(DelegateTask))
                      .children("Send"),
                  ),
              ),
        model.sidebarTab === "sessions" &&
          Predicate.isNotUndefined(selectedRun) &&
          renderRunDrawer(selectedRun),
      ),
    );
  },
});
