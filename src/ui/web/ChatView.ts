import { Match, Predicate } from "effect";
import type { Html } from "effect/ui/html";
import {
  displayNameForTarget,
  harnessIdOfTarget,
  isSavedModelMissing,
  resolveEffectiveThinking,
  SUBSCRIPTION_LABELS,
} from "../../harness/controlsSchema.ts";
import type { ContextUsage, HarnessTarget, Subagent } from "../../harness/schema.ts";
import {
  type ChatSession,
  type ClippedText,
  type ForkOrigin,
  MAX_BOT_NOTES,
  type TaskId,
  type TaskRecord,
  type ToolCallOutcome,
  type ToolCallTrace,
} from "../../orchestrator/schema.ts";
import {
  ArchiveChatSession,
  type BotStatus,
  CancelTask,
  chatTitle,
  ControlPlaneMessage,
  type ControlPlaneModel,
  DelegateTask,
  DeleteChatSession,
  EditedBot,
  EditedChatSession,
  type EditedItem,
  ForkChatSession,
  forkBlocker,
  goTo,
  type ItemEdit,
  ItemConfirmingDelete,
  ItemEditClosed,
  itemEditFor,
  ItemEditing,
  LoadHarnessModels,
  RemoveBot,
  ResetBotSession,
  runOriginsOf,
  SendToChatSession,
  type Shown,
  statusOf,
  toolCallKey,
  turnsOf,
  UpdateBot,
  UpdateChatSession,
} from "../ControlPlaneLogic.ts";
import { type ClankerMood, clankerAvatar } from "./ClankerAvatar.ts";
import { Composer } from "./Composer.ts";
import { ModelPicker, openCodeNote, THINKING_LABELS } from "./ModelPicker.ts";
import { botAvatar, Button, ErrorNote } from "./parts.ts";
import { pendingBadgeText, requestCard } from "./UserRequestCards.ts";
import { actorLabel, statusBadge } from "./WorkTasks.ts";

type H = Html.H<ControlPlaneMessage>;

const BADGES = {
  waiting: "badge badge-warn",
  working: "badge badge-info",
  broken: "badge badge-danger",
  idle: "badge badge-muted",
};
export const badgeOf = ({ mood, pending }: BotStatus) => ({
  cls: BADGES[mood],
  text: mood === "waiting" ? pendingBadgeText(pending) : mood === "broken" ? "broke" : mood,
});

/** How a clanker looks while one of its runs is in this state. */
const RUN_MOODS: Record<TaskRecord["state"]["_tag"], ClankerMood> = {
  Running: "working",
  WaitingApproval: "waiting",
  Failed: "broken",
  Done: "idle",
  Cancelled: "idle",
};

const TOOL_OUTCOMES: Record<ToolCallOutcome["_tag"], readonly [icon: string, cls: string]> = {
  Running: ["⋯", "tool-running"],
  Succeeded: ["✓", "tool-ok"],
  Failed: ["✕", "tool-fail"],
  Interrupted: ["⊘", "tool-interrupted"],
};
const SUBAGENTS: Record<Subagent["status"], readonly [icon: string, cls: string]> = {
  running: TOOL_OUTCOMES.Running,
  completed: TOOL_OUTCOMES.Succeeded,
  failed: TOOL_OUTCOMES.Failed,
  stopped: TOOL_OUTCOMES.Failed,
};

const formatTokens = (n: number): string => {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
};

export const thinkingChip = (h: H, model: ControlPlaneModel, target: HarnessTarget) => {
  const { effective, saved, clamped } = resolveEffectiveThinking(model.harnessCatalog, target);
  if (Predicate.isUndefined(effective)) return false;
  const label = `Thinking: ${THINKING_LABELS[effective]}`;
  return h.span
    .class("chip chip-thinking")
    .attr(
      "title",
      clamped
        ? `${label} (saved as ${THINKING_LABELS[saved]}, clamped to nearest supported level)`
        : label,
    )
    .children(clamped ? `${effective} (from ${saved})` : effective);
};

const clippedBlock = (h: H, label: string, value: ClippedText, cls?: string) =>
  h.div
    .class("stack gap-3")
    .children(
      h.div
        .class("row gap-6")
        .children(
          h.span.class("tool-detail-label").children(label),
          value.clipped && h.span.class("chip chip-clipped").children("clipped"),
        ),
      h.pre.class("tool-detail-pre", cls).children(value.text),
    );

const toolCalls = (
  h: H,
  model: ControlPlaneModel,
  taskId: TaskId,
  traces: ReadonlyArray<ToolCallTrace>,
) => {
  const isExpanded = ({ toolCallId }: ToolCallTrace) =>
    model.expandedToolCalls.includes(toolCallKey(taskId, toolCallId));
  const muted = (text: string) => h.p.class("flush muted").children(text);
  return h.div.class("stack gap-6").children(
    h.div.class("wrap gap-5").children(
      traces.map((entry) => {
        const [icon, cls] = TOOL_OUTCOMES[entry.outcome._tag];
        const { toolCallId } = entry;
        return Button(h)
          .key(toolCallId)
          .attr("aria-expanded", isExpanded(entry) ? "true" : "false")
          .class("tool-chip", cls, isExpanded(entry) && "tool-chip-expanded")
          .on("click", ControlPlaneMessage.ToggledToolCall({ taskId, toolCallId }))
          .children(`${icon} ${entry.name}`);
      }),
    ),
    traces.filter(isExpanded).map((entry) =>
      h.div
        .key(`detail-${entry.toolCallId}`)
        .attr("role", "region")
        .attr("aria-label", `${entry.name} details`)
        .class("stack gap-6 box tool-detail-panel")
        .children(
          h.div
            .class("split gap-8 text-sm")
            .children(
              h.strong.children(entry.name),
              h.span.class("mono muted text-xs").children(entry.outcome._tag.toLowerCase()),
            ),
          clippedBlock(h, "Input", entry.input),
          Match.value(entry.outcome).pipe(
            Match.tagsExhaustive({
              Running: () => muted("Running…"),
              Succeeded: ({ detail }) =>
                detail ? clippedBlock(h, "Result", detail) : muted("No output"),
              Failed: ({ error }) => clippedBlock(h, "Error", error, "tool-detail-error"),
              Interrupted: () => muted("Interrupted before tool finished."),
            }),
          ),
        ),
    ),
  );
};

/** A run's tool calls, behind a toggle that loads the ones not seen live. */
const toolTrace = (h: H, model: ControlPlaneModel, task: TaskRecord) => {
  const trace = model.toolTraces[task.id];
  const countLabel = (n: number | undefined) =>
    Predicate.isUndefined(n) ? "Tool calls" : `${n} tool call${n === 1 ? "" : "s"}`;
  const toggle = (label: string, open: boolean) =>
    Button(h)
      .class("btn-link tool-trace-toggle")
      .attr("aria-expanded", open ? "true" : "false")
      .on("click", ControlPlaneMessage.ToggledRunTrace({ taskId: task.id }))
      .children(`${open ? "▾" : "▸"} ${label}`);
  if (Predicate.isUndefined(trace)) {
    return (
      task.toolCount !== 0 &&
      h.div.class("stack gap-6").children(toggle(countLabel(task.toolCount), false))
    );
  }
  const { entries, loadStatus, open } = trace;
  const moreToLoad = loadStatus === "idle" && entries.length < (task.toolCount ?? 0);
  const count = Math.max(entries.length, task.toolCount ?? 0);
  const known = Predicate.isNotUndefined(task.toolCount) || count > 0 ? count : undefined;
  const label =
    loadStatus === "loading"
      ? "Loading tool calls…"
      : moreToLoad
        ? `Show all ${countLabel(known)}`
        : countLabel(known);
  return h.div
    .class("stack gap-6")
    .children(
      (loadStatus !== "idle" || !open || moreToLoad) && toggle(label, open && !moreToLoad),
      open && entries.length > 0 && toolCalls(h, model, task.id, entries),
      open &&
        loadStatus === "loaded" &&
        entries.length === 0 &&
        h.p.class("flush muted").children("No tool calls."),
    );
};

const subagentChips = (h: H, subagents: ReadonlyArray<Subagent>) =>
  subagents.length > 0 &&
  h.div
    .class("wrap gap-5")
    .attr("aria-label", "Subagents")
    .children(
      subagents.map(({ id, status, description, totalTokens }) => {
        const [icon, cls] = SUBAGENTS[status];
        const tokens = totalTokens > 0 ? ` · ${formatTokens(totalTokens)}` : "";
        return h.span
          .key(id)
          .class("tool-chip", cls)
          .attr("title", `Subagent ${status}`)
          .children(`${icon} ↳ ${description}${tokens}`);
      }),
    );

const contextMeter = (h: H, usage: ContextUsage | undefined) => {
  if (Predicate.isUndefined(usage)) return false;
  const { usedTokens, maxTokens } = usage;
  const pct = maxTokens && Math.min(100, Math.round((usedTokens / maxTokens) * 100));
  const text = (format: (n: number) => string) =>
    maxTokens ? `${format(usedTokens)} / ${format(maxTokens)}` : format(usedTokens);
  const share = Predicate.isUndefined(pct) ? "" : ` (${pct}%)`;
  const label = `Context ${text(formatTokens)}${share || " tokens"}`;
  return h.div
    .class(
      "box context-meter",
      (pct ?? 0) >= 90 ? "context-meter-danger" : (pct ?? 0) >= 70 && "context-meter-warn",
    )
    .attr("role", "status")
    .attr("aria-label", label)
    .attr("title", `Context: ${text((n) => n.toLocaleString())} tokens${share}`)
    .children(
      h.span.class("context-meter-label").children(label),
      Predicate.isNotUndefined(pct) &&
        h.span
          .class("context-meter-bar")
          .attr("aria-hidden", "true")
          .children(h.span.class("context-meter-fill").attr("style", `width: ${pct}%`)),
    );
};

/** What was asked and what came of it. */
const turn = (h: H, model: ControlPlaneModel) => {
  const origins = runOriginsOf(model.workTasks);
  const workerSessions = new Set(
    model.chatSessions.filter((s) => s.owner._tag === "WorkTask").map((s) => s.id),
  );

  const reply = (task: TaskRecord) => {
    const { state } = task;
    const streamed = model.deltas[task.id] ?? "";
    const body = (text: string, ...end: ReadonlyArray<ReturnType<typeof cancel> | false>) =>
      h.div
        .class("stack gap-8")
        .children(
          text.length > 0 && h.p.class("turn-text").children(text),
          toolTrace(h, model, task),
          subagentChips(h, model.subagents[task.id] ?? []),
          state._tag === "WaitingApproval" &&
            state.approvals.map((request) => requestCard(h, model, request)),
          state._tag === "Failed" &&
            h.p.attr("role", "alert").class("alert-inline").children(state.error),
          state._tag === "Cancelled" && h.p.class("flush muted").children("Cancelled"),
          ...end,
        );
    const cancel = () =>
      h.div.class("split gap-8").children(
        Button(h)
          .class("btn btn-danger")
          .disabled(h.isRunning(CancelTask))
          .on("click", ControlPlaneMessage.RequestedCancel({ taskId: task.id }))
          .children("Cancel run"),
      );
    const card = (cls: string, label: string, cost?: number) =>
      h.div
        .class("split gap-8 box turn-card")
        .children(
          h.div
            .class("row gap-8")
            .children(
              h.span.class("badge", cls).children(label),
              Predicate.isNotUndefined(cost) &&
                h.span.class("mono muted text-xs").children(`$${cost.toFixed(4)}`),
            ),
        );
    return Match.value(state).pipe(
      Match.tagsExhaustive({
        Running: () => body(model.deltas[task.id] ?? "Running...", cancel()),
        WaitingApproval: () => body(streamed, cancel()),
        Done: (s) => body(s.output || "Completed.", card("badge-ok", "Done", s.costUsd)),
        Failed: (s) => body(s.output, card("badge-danger", "Failed")),
        Cancelled: (s) => body(s.output, card("badge-muted", "Cancelled")),
      }),
    );
  };

  const request = (task: TaskRecord) => {
    const origin = origins.get(task.id);
    if (Predicate.isUndefined(origin)) {
      return h.div
        .class("stack gap-4 msg-user")
        .children(
          task.inheritedFrom &&
            h.div
              .class("msg-sender msg-sender-inherited")
              .children(`From ${task.inheritedFrom.sourceName}`),
          h.div
            .class("bubble bubble-user")
            .children(h.h3.class("prompt-heading").children(task.state.prompt)),
        );
    }
    const { workTask, actor } = origin;
    const sessionId = task.owner.chatSessionId;
    return h.div.class("stack gap-4 msg-user").children(
      h.div
        .class("msg-sender")
        .children(
          `Delegated by ${actorLabel(actor, model.bots)}`,
          Predicate.isNotUndefined(sessionId) &&
            workerSessions.has(sessionId) &&
            h.span
              .class("chip")
              .attr("title", "Ran in a separate worker, not in this bot's conversation")
              .children("worker"),
        ),
      Button(h)
        .class("gap-8 card task-origin")
        .on("click", goTo(model, workTask.projectId, { tab: "tasks", task: workTask.id }))
        .children(
          h.span.class("task-origin-icon").attr("aria-hidden", "true").children("📋"),
          h.span.class("clip bold").children(workTask.title),
          statusBadge(h, workTask.status),
        ),
    );
  };

  return (task: TaskRecord) => {
    const look = { mood: RUN_MOODS[task.state._tag], size: "sm" } as const;
    return h.article
      .key(task.id)
      .class("stack gap-10", task.inheritedFrom && "turn-group-inherited")
      .children(
        request(task),
        h.div
          .class("stack gap-4 msg-bot")
          .children(
            h.div
              .class("msg-sender msg-sender-bot")
              .children(
                task.owner._tag === "Bot"
                  ? botAvatar(h, model, task.owner.botId, look)
                  : clankerAvatar(h, { ...look, seed: task.owner.chatSessionId }),
              ),
            h.div.class("bubble bubble-bot").children(reply(task)),
          ),
      );
  };
};

const forkButton = (h: H, session: ChatSession | undefined, blocker: string | undefined) =>
  session && Predicate.isUndefined(blocker)
    ? Button(h)
        .class("btn btn-sm")
        .attr(
          "title",
          "Fork into a new one-off chat (both conversations share the same project files)",
        )
        .on("click", ControlPlaneMessage.RequestedForkSession({ chatSessionId: session.id }))
        .children("Fork")
    : Button(h)
        .class("btn btn-sm")
        .disabled(true)
        .attr("title", blocker)
        .attr("aria-description", blocker)
        .children("Fork");

const forkBanner = (h: H, model: ControlPlaneModel, origin: ForkOrigin) => {
  const source = Match.value(origin).pipe(
    Match.tagsExhaustive({
      Bot: ({ sourceBotId }) => {
        const bot = model.bots.find((b) => b.id === sourceBotId);
        return bot && goTo(model, bot.projectId, { bot: bot.id, chat: undefined });
      },
      OneOff: ({ sourceSessionId }) => {
        const chat = model.chatSessions.find(
          (s) => s.id === sourceSessionId && !s.archived && s.owner._tag === "OneOff",
        );
        return chat && goTo(model, chat.projectId, { chat: chat.id, tab: "sessions" });
      },
    }),
  );
  return h.div
    .class("row wrap gap-8 box fork-banner")
    .attr("role", "note")
    .children(
      h.span.children(
        "Forked from ",
        source
          ? Button(h)
              .class("btn-link fork-source-link")
              .on("click", source)
              .children(origin.sourceName)
          : h.strong.children(origin.sourceName),
        ".",
      ),
      h.span.class("flush muted").children("Both conversations share the same project files."),
    );
};

/** Under the header: the rename and model form, or the delete question. */
const itemEditPanel = (
  h: H,
  model: ControlPlaneModel,
  edit: ItemEdit,
  label: string,
  current: HarnessTarget,
) => {
  const cancel = (text: string) =>
    Button(h)
      .class("btn btn-sm")
      .on("click", ControlPlaneMessage.ChangedItemEdit({ edit: ItemEditClosed.make({}) }))
      .children(text);
  return Match.value(edit).pipe(
    Match.tagsExhaustive({
      Closed: () => false as const,
      Editing: (editing) => {
        const change = (next: Partial<typeof editing>) =>
          ControlPlaneMessage.ChangedItemEdit({ edit: { ...editing, ...next } });
        const { name, target, notes } = editing;
        return h.form
          .class("row wrap gap-8 item-edit")
          .attr("aria-label", `Edit ${label}`)
          .on("submit", ControlPlaneMessage.SubmittedEdit())
          .children(
            h.input
              .attr("aria-label", "Name")
              .value(name)
              .on("input", ({ value }) => change({ name: value })),
            ModelPicker(h, {
              catalog: model.harnessCatalog,
              target,
              label: "Model",
              refreshing: h.isRunning(LoadHarnessModels),
              compact: true,
              onPick: (picked) => change({ target: picked }),
              onRefresh: ControlPlaneMessage.RequestedRefreshModels(),
            }),
            openCodeNote(h, target),
            target._tag !== current._tag &&
              h.span.class("item-edit-note").children(`${target._tag} starts a fresh context.`),
            h.button
              .attr("type", "submit")
              .class("btn btn-sm btn-primary")
              .disabled(h.isRunning(UpdateBot) || h.isRunning(UpdateChatSession))
              .children("Save"),
            cancel("Cancel"),
            notes &&
              h.label.class("stack gap-4 item-edit-notes").children(
                "Notes: what it remembers after a reset. It updates them too.",
                h.textarea
                  .attr("aria-label", "Notes")
                  .attr("rows", "8")
                  .attr("maxlength", String(MAX_BOT_NOTES))
                  .value(notes.after)
                  .on("input", ({ value }) =>
                    change({ notes: { before: notes.before, after: value } }),
                  ),
              ),
          );
      },
      ConfirmingDelete: ({ item }) =>
        h.div
          .class("row wrap gap-8 item-edit item-delete")
          .attr("role", "group")
          .attr("aria-label", `Delete ${label}?`)
          .children(
            h.span.children(
              item._tag === "Bot"
                ? `Delete ${label}? Its sessions and run history go with it.`
                : `Delete ${label}? Its messages go with it.`,
            ),
            Button(h)
              .class("btn btn-sm btn-danger")
              .disabled(h.isRunning(RemoveBot) || h.isRunning(DeleteChatSession))
              .on("click", ControlPlaneMessage.ConfirmedDelete())
              .children("Delete"),
            cancel("Keep"),
          ),
    }),
  );
};

/** The conversation with the selected bot or one-off chat. */
export const chatView = (h: H, model: ControlPlaneModel, { project, bot, chat }: Shown) => {
  // What the header can rename, re-model or delete.
  const shown = chat
    ? {
        id: chat.id,
        name: chatTitle(chat),
        target: chat.target,
        cwd: chat.cwd,
        item: EditedChatSession.make({ chatSessionId: chat.id }),
        turns: turnsOf(model.tasks, chat),
        conversation: chat,
      }
    : bot &&
      project && {
        id: bot.id,
        name: bot.name,
        target: bot.target,
        cwd: bot.cwd ?? project.cwd,
        item: EditedBot.make({ botId: bot.id }),
        turns: turnsOf(model.tasks, bot),
        // What you type goes here, never to a worker.
        conversation: model.chatSessions
          .filter((s) => !s.archived && s.owner._tag === "Bot" && s.owner.botId === bot.id)
          .at(-1),
      };
  const forkedFrom = chat?.forkedFrom;
  const turns = shown?.turns ?? [];
  const status = statusOf(turns);
  const badge = badgeOf(status);
  const edit = shown ? itemEditFor(model.itemEdit, shown.item) : ItemEditClosed.make({});

  const itemButtons = (item: EditedItem, name: string, target: HarnessTarget) => [
    Button(h)
      .class("btn btn-sm")
      .attr("aria-label", `Edit ${name}`)
      .attr("aria-expanded", edit._tag === "Editing" ? "true" : "false")
      .on(
        "click",
        ControlPlaneMessage.ChangedItemEdit({
          edit:
            edit._tag === "Editing"
              ? ItemEditClosed.make({})
              : ItemEditing.make({
                  item,
                  name,
                  target,
                  notes: chat || !bot ? null : { before: bot.notes, after: bot.notes },
                }),
        }),
      )
      .children("Edit"),
    Button(h)
      .class("btn btn-sm btn-danger")
      .attr("aria-label", `Delete ${name}`)
      .on(
        "click",
        ControlPlaneMessage.ChangedItemEdit({ edit: ItemConfirmingDelete.make({ item }) }),
      )
      .children("Delete"),
  ];

  const header = () => {
    if (!shown) {
      return h.div
        .class("split wrap gap-10")
        .children(h.span.class("flush muted").children("Select a bot or start a one-off chat"));
    }
    const { target, name, conversation } = shown;
    return h.div.class("split wrap gap-10").children(
      h.div.class("row wrap gap-8").children(
        !chat && bot && botAvatar(h, model, bot.id, { mood: status.mood, size: "lg" }),
        h.strong.class("chat-title").children(name),
        !chat && h.span.class(badge.cls).children(badge.text),
        chat && h.span.class("chip").children("one-off"),
        forkedFrom && h.span.class("chip chip-fork").children("fork"),
        h.span
          .class("chip")
          .attr(
            "title",
            `${SUBSCRIPTION_LABELS[harnessIdOfTarget(target)]} · ${displayNameForTarget(model.harnessCatalog, target)}`,
          )
          .children(target.model),
        thinkingChip(h, model, target),
        isSavedModelMissing(model.harnessCatalog, target) &&
          h.span.class("badge badge-warn").children("Model no longer offered"),
        chat && h.span.class(badge.cls).children(badge.text),
      ),
      h.div.class("row wrap gap-8").children(
        contextMeter(h, conversation?.contextUsage),
        forkButton(
          h,
          conversation,
          forkBlocker(conversation, target, turns, h.isRunning(ForkChatSession)),
        ),
        !chat &&
          bot &&
          model.chatSessions.some(
            (s) => !s.archived && s.owner._tag !== "OneOff" && s.owner.botId === bot.id,
          ) &&
          Button(h)
            .class("btn btn-sm")
            .disabled(h.isRunning(ResetBotSession))
            .on("click", ControlPlaneMessage.RequestedResetBotSession({ botId: bot.id }))
            .children("Reset session"),
        ...itemButtons(shown.item, name, target),
        chat &&
          Button(h)
            .class("btn btn-sm")
            .disabled(h.isRunning(ArchiveChatSession))
            .on("click", ControlPlaneMessage.RequestedArchiveSession({ chatSessionId: chat.id }))
            .children("Close chat"),
      ),
    );
  };

  const empty = () =>
    h.div
      .class("stack gap-12 empty-chat")
      .children(
        !chat && bot
          ? botAvatar(h, model, bot.id, { mood: status.mood, size: "xl" })
          : h.img.class("mascot").attrs({ src: "/assets/clanker-mascot.svg", alt: "" }),
        h.p.children(
          forkedFrom
            ? `Forked from ${forkedFrom.sourceName}. Both conversations share the same project files.`
            : chat
              ? "One-off session ready. Send a prompt — it stays separate from your bots' context."
              : bot
                ? `${bot.name} is warmed up and slightly rattling. Give it something to do.`
                : "No clanker selected. Click + New in the sidebar to add a bot or start a chat.",
        ),
      );

  const inherited = turns.filter((t) => Predicate.isNotUndefined(t.inheritedFrom));
  const renderTurn = turn(h, model);
  return h.section
    .attr("aria-label", "Tasks")
    .class("chat")
    .children(
      h.header
        .class("chat-header")
        .children(
          header(),
          forkedFrom && forkBanner(h, model, forkedFrom),
          shown && itemEditPanel(h, model, edit, shown.name, shown.target),
        ),
      // Scrolls from the bottom (see .messages). Keyed so each conversation opens on
      // its latest turn instead of inheriting the last one's scroll position.
      h.div
        .key(shown?.id ?? "none")
        .class("messages")
        .children(
          h.div.class("stack gap-16 messages-inner").children(
            turns.length === 0 && empty(),
            inherited.map(renderTurn),
            forkedFrom &&
              inherited.length > 0 &&
              h.div
                .class("row gap-10 fork-divider")
                .attr("role", "separator")
                .attr("aria-label", `Forked from ${forkedFrom.sourceName}`)
                .children(
                  h.span.children(
                    `Earlier turns from ${forkedFrom.sourceName} · New messages below stay in this fork`,
                  ),
                ),
            turns.filter((t) => Predicate.isUndefined(t.inheritedFrom)).map(renderTurn),
          ),
        ),
      ErrorNote(h, model.error, "error-banner"),
      Composer(h, {
        // A fresh one per chat: a menu left open doesn't follow you to the next.
        key: shown?.id ?? "none",
        props: {
          prompt: model.prompt,
          placeholder: shown
            ? `Message ${shown.name}...`
            : "Select a bot or chat to send a message...",
          target: shown ? { harness: harnessIdOfTarget(shown.target), cwd: shown.cwd } : null,
          sending: h.isRunning(DelegateTask) || h.isRunning(SendToChatSession),
        },
        onEmit: {
          Changed: ({ prompt }) => ControlPlaneMessage.ChangedPrompt({ prompt }),
          Submitted: () => ControlPlaneMessage.SubmittedPrompt(),
        },
      }),
    );
};
