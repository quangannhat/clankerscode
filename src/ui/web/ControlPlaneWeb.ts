import { Match, Option, Predicate, Schema } from "effect";
import { Html } from "effect/ui/html";
import { DialogTrigger } from "effect/ui/kit";
import {
  type HarnessModelStatus,
  type HarnessUsageStatus,
  displayNameForTarget,
  formatResetTime,
  isSavedModelMissing,
  resolveEffectiveThinking,
  SUBSCRIPTION_LABELS,
  harnessIdOfTarget,
  usageWarningsOf,
} from "../../harness/controlsSchema.ts";
import {
  type ContextUsage,
  type UsageHarnessId,
  type HarnessTarget,
  type NonBlankString,
  type Subagent,
  type ThinkingLevel,
} from "../../harness/schema.ts";
import { botGear, NO_GEAR, sharedRoleOf } from "../../orchestrator/roles.ts";
import type {
  BotConfig,
  ChatSession,
  ClippedText,
  ForkOrigin,
  PendingRequest,
  ProjectConfig,
  TaskId,
  TaskRecord,
  TaskSource,
  ToolCallOutcome,
  ToolCallTrace,
  WorkTask,
  WorkTaskActivity,
  WorkTaskActor,
} from "../../orchestrator/schema.ts";
import {
  MAX_BOT_NOTES,
  type Role,
  type RoleGear,
  RoleId,
  WorkTaskStatus,
} from "../../orchestrator/schema.ts";
import {
  activeRunForWorkTask,
  actorLabel,
  ArchiveChatSession,
  botForkAvailability,
  type ForkAvailability,
  ForkChatSession,
  oneOffForkAvailability,
  avatarCandidates,
  newBotAvatarSeed,
  type NewBotForm,
  CancelTask,
  ControlPlaneLogic,
  ControlPlaneMessage,
  CreateChatSession,
  type CreateKind,
  CreateRole,
  CreateWorkTask,
  type NewSessionForm,
  type SidebarGroup,
  RemoveRole,
  type RoleField,
  roleInputOf,
  type RolesDialogOpen,
  UpdateRole,
  UpdateWorkTask,
  DelegateTask,
  DispatchWorkTask,
  ImportJiraIssues,
  LoadHarnessModels,
  LoadHarnessUsage,
  ResetBotSession,
  DeleteChatSession,
  EditedBot,
  EditedChatSession,
  type EditedItem,
  itemEditFor,
  ItemEditClosed,
  RemoveBot,
  targetChoice,
  UpdateBot,
  UpdateChatSession,
  SendToChatSession,
  importedJiraKeys,
  RegisterBot,
  RegisterProject,
  ResolveApproval,
  runOriginsOf,
  toolCallKey,
} from "../ControlPlaneLogic.ts";
import { Button, DialogFrame, formatTimestamp, pathText, TabBar } from "./parts.ts";
import { RoutinesPage } from "./RoutinesPage.ts";
import { Composer } from "./Composer.ts";
import { NewProjectForm } from "./NewProjectForm.ts";
import { JiraPanel } from "./JiraPanel.ts";
import { type ClankerMood, clankerAvatar } from "./ClankerAvatar.ts";
import {
  pendingBadgeText,
  renderNeedsYouBanner,
  renderPendingRequestCard,
} from "./UserRequestCards.ts";

const decodeWorkTaskStatus = Schema.decodeUnknownOption(WorkTaskStatus);
const JIRA_DIALOG_ID = "jira-dialog";
const ROLES_DIALOG_ID = "roles-dialog";
const CREATE_DIALOG_ID = "create-dialog";

const THINKING_LABELS: Readonly<Record<ThinkingLevel, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

const HAT_LABELS: Record<RoleGear["hat"], string> = {
  none: "No hat",
  crown: "Crown",
  hardhat: "Hard hat",
  mortarboard: "Mortarboard",
};
const FACE_LABELS: Record<RoleGear["face"], string> = { none: "Nothing", monocle: "Monocle" };
const PROP_LABELS: Record<RoleGear["prop"], string> = {
  none: "Empty-handed",
  pointer: "Pointer",
  hammer: "Hammer",
  magnifier: "Magnifier",
  flask: "Flask",
  clipboard: "Clipboard",
};
const BACK_LABELS: Record<RoleGear["back"], string> = { none: "Nothing", net: "Bug net" };

const decodeRoleId = Schema.decodeUnknownOption(RoleId);
/** The role picker's value for "its own settings"; role ids are never this. */
const OWN_ROLE = "__own__";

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

const formatTokens = (n: number): string => {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
};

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

const toolOutcomeMeta = (
  outcome: ToolCallOutcome,
): { readonly icon: string; readonly cls: string; readonly label: string } =>
  Match.type<ToolCallOutcome>().pipe(
    Match.tagsExhaustive({
      Running: () => ({ icon: "⋯", cls: "tool-chip tool-running", label: "running" }),
      Succeeded: () => ({ icon: "✓", cls: "tool-chip tool-ok", label: "succeeded" }),
      Failed: () => ({ icon: "✕", cls: "tool-chip tool-fail", label: "failed" }),
      Interrupted: () => ({ icon: "⊘", cls: "tool-chip tool-interrupted", label: "interrupted" }),
    }),
  )(outcome);

const WORKER_SETUP_LABELS = { slim: "Core tools", full: "All tools and connectors" };

const subagentChipMeta = (
  status: Subagent["status"],
): { readonly icon: string; readonly cls: string } =>
  Match.value(status).pipe(
    Match.when("running", () => ({ icon: "⋯", cls: "tool-chip tool-running" })),
    Match.when("completed", () => ({ icon: "✓", cls: "tool-chip tool-ok" })),
    Match.whenOr("failed", "stopped", () => ({ icon: "✕", cls: "tool-chip tool-fail" })),
    Match.exhaustive,
  );

/** A page's own error goes to the banner they share; null clears it. */
const reported = ({ error }: { readonly error: string | null }) =>
  Predicate.isNull(error)
    ? ControlPlaneMessage.CommandSucceeded()
    : ControlPlaneMessage.CommandFailed({ message: error });

/** Thin HTML host adapter over `ControlPlaneLogic` — zero domain logic here. */
export const ControlPlaneWeb = Html.component(ControlPlaneLogic).make({
  view: (h, model) => {
    const projectById = new Map<string, ProjectConfig>(model.projects.map((p) => [p.id, p]));
    const botById = new Map<string, BotConfig>(model.bots.map((b) => [b.id, b]));
    const sessionById = new Map<string, ChatSession>(model.chatSessions.map((s) => [s.id, s]));
    /** A bot's face seed: the one picked at creation, else its id. */
    const avatarSeedOf = (botId: BotConfig["id"]): string =>
      botById.get(botId)?.avatarSeed ?? botId;
    const roleById = new Map<RoleId, Role>(model.roles.map((r) => [r.id, r]));
    /** What a bot's role dresses its avatar in. */
    const gearOf = (botId: BotConfig["id"]) =>
      Option.match(Option.fromUndefinedOr(botById.get(botId)), {
        onNone: () => NO_GEAR,
        onSome: (bot) => botGear(bot, roleById),
      });
    // Everything below is scoped to the selected project.
    const selectedProject = Predicate.isNotNull(model.selectedProjectId)
      ? projectById.get(model.selectedProjectId)
      : undefined;
    const projectBots = model.bots.filter((b) => b.projectId === model.selectedProjectId);
    const projectOneOffSessions = model.chatSessions.filter(
      (s) => s.projectId === model.selectedProjectId && !s.archived && s.owner._tag === "OneOff",
    );
    const projectWorkTasks = model.workTasks.filter((w) => w.projectId === model.selectedProjectId);
    const sel = model.selection;
    const selectedChatSession =
      sel._tag === "ChatSession"
        ? projectOneOffSessions.find((s) => s.id === sel.chatSessionId)
        : undefined;
    const selectedBot =
      sel._tag === "Bot" ? projectBots.find((b) => b.id === sel.botId) : undefined;

    /** Who answers a message typed now, and where they work. */
    const composerTarget = Predicate.isNotUndefined(selectedChatSession)
      ? { harness: harnessIdOfTarget(selectedChatSession.target), cwd: selectedChatSession.cwd }
      : Predicate.isNotUndefined(selectedBot) && Predicate.isNotUndefined(selectedProject)
        ? {
            harness: harnessIdOfTarget(selectedBot.target),
            cwd: selectedBot.cwd ?? selectedProject.cwd,
          }
        : null;

    const drawer = model.drawer;
    const selectedWorkTask =
      drawer._tag === "WorkTaskDetail"
        ? model.workTasks.find((w) => w.id === drawer.workTaskId)
        : undefined;
    const openBotSessions = Predicate.isNotUndefined(selectedBot)
      ? model.chatSessions.filter(
          (s) => !s.archived && s.owner._tag !== "OneOff" && s.owner.botId === selectedBot.id,
        )
      : [];
    /** The bot's own conversation: what you type in its chat goes here, never to a worker. */
    const botConversation = openBotSessions.filter((s) => s.owner._tag === "Bot").at(-1);
    const workerSessionIds = new Set(
      model.chatSessions.filter((s) => s.owner._tag === "WorkTask").map((s) => s.id),
    );

    const allApprovals: Array<PendingRequest> = model.tasks.flatMap((t) =>
      t.state._tag === "WaitingApproval" ? [...t.state.approvals] : [],
    );

    const visibleTurns = Predicate.isNotUndefined(selectedChatSession)
      ? model.tasks.filter(
          (t) => t.owner._tag === "OneOff" && t.owner.chatSessionId === selectedChatSession.id,
        )
      : Predicate.isNotUndefined(selectedBot)
        ? model.tasks.filter((t) => t.owner._tag === "Bot" && t.owner.botId === selectedBot.id)
        : [];

    const runOrigins = runOriginsOf(model.workTasks);
    const labelOf = (actor: WorkTaskActor) => actorLabel(actor, model.bots);

    const isResolvingApproval = h.isRunning(ResolveApproval);
    const isCancellingTask = h.isRunning(CancelTask);

    const botStatus = (
      botId: BotConfig["id"],
    ): { mood: ClankerMood; badgeClass: string; badgeText: string } => {
      const botTasks = model.tasks.filter((t) => t.owner._tag === "Bot" && t.owner.botId === botId);
      const pendingRequests = botTasks.flatMap((t) =>
        t.state._tag === "WaitingApproval" ? [...t.state.approvals] : [],
      );
      if (pendingRequests.length > 0) {
        return {
          mood: "waiting",
          badgeClass: "badge badge-warn",
          badgeText: pendingBadgeText(pendingRequests),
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

    /** The bot or one-off chat on screen, which its header can rename, re-model or delete. */
    const shownItem: EditedItem | undefined = Predicate.isNotUndefined(selectedChatSession)
      ? EditedChatSession.make({ chatSessionId: selectedChatSession.id })
      : Predicate.isNotUndefined(selectedBot)
        ? EditedBot.make({ botId: selectedBot.id })
        : undefined;
    const shownEdit = Predicate.isUndefined(shownItem)
      ? ItemEditClosed.make({})
      : itemEditFor(model.itemEdit, shownItem);

    const renderItemButtons = (item: EditedItem, label: string) => [
      Button(h)
        .class("btn btn-sm")
        .attr("aria-label", `Edit ${label}`)
        .attr("aria-expanded", shownEdit._tag === "Editing" ? "true" : "false")
        .on(
          "click",
          shownEdit._tag === "Editing"
            ? ControlPlaneMessage.CancelledEdit()
            : ControlPlaneMessage.StartedEditing({ item }),
        )
        .children("Edit"),
      Button(h)
        .class("btn btn-sm btn-danger")
        .attr("aria-label", `Delete ${label}`)
        .on("click", ControlPlaneMessage.RequestedDelete({ item }))
        .children("Delete"),
    ];

    const openCodePermissionNote = () =>
      h.p
        .class("new-bot-role-summary")
        .children("OpenCode settings control which tools ask for approval.");

    const renderModelAndThinkingPicker = (opts: {
      readonly target: HarnessTarget;
      readonly modelLabel: string;
      readonly onModelChange: (value: string) => ControlPlaneMessage;
      readonly onThinkingChange: (value: string) => ControlPlaneMessage;
      readonly compact?: boolean;
    }) => {
      const catalog = model.harnessCatalog;
      const thinking = resolveEffectiveThinking(catalog, opts.target);
      const missingModel = isSavedModelMissing(catalog, opts.target);
      const renderGroupOptions = (tag: HarnessTarget["_tag"], status: HarnessModelStatus) => {
        const list = status.models;
        const hasSaved = opts.target._tag === tag && !list.some((m) => m.id === opts.target.model);
        const savedLabel =
          status._tag === "Ready" ? `${opts.target.model} (no longer offered)` : opts.target.model;
        return [
          ...list.map((m) =>
            h.option.key(`${tag}/${m.id}`).attr("value", `${tag}/${m.id}`).children(m.displayName),
          ),
          ...(hasSaved
            ? [
                h.option
                  .key(`${tag}/${opts.target.model}`)
                  .attr("value", `${tag}/${opts.target.model}`)
                  .children(savedLabel),
              ]
            : []),
        ];
      };
      const groups = [
        { tag: "Claude", harness: "claude" },
        { tag: "Gemini", harness: "gemini" },
        { tag: "OpenCode", harness: "opencode" },
      ] as const;
      const fallbackNotes = groups.flatMap(({ harness }) => {
        const status = catalog[harness];
        return status._tag === "Fallback" && status.fetchedAt > 0
          ? [`${SUBSCRIPTION_LABELS[harness]}: ${status.reason}`]
          : [];
      });

      return h.div
        .class(opts.compact === true ? "model-picker-inline" : "model-picker-block")
        .children(
          h.div.class("form-row model-picker-row").children(
            h.select
              .attr("aria-label", opts.modelLabel)
              .value(targetChoice(opts.target))
              .on("change", ({ value }) => opts.onModelChange(value))
              .children(
                ...groups.map(({ tag, harness }) =>
                  h.optgroup
                    .key(tag)
                    .attr("label", SUBSCRIPTION_LABELS[harness])
                    .children(...renderGroupOptions(tag, catalog[harness])),
                ),
              ),
            thinking.supported.length > 0
              ? h.select
                  .attr("aria-label", "Thinking")
                  .value(thinking.effective ?? thinking.saved)
                  .on("change", ({ value }) => opts.onThinkingChange(value))
                  .children(
                    ...thinking.supported.map((level) =>
                      h.option
                        .key(level)
                        .attr("value", level)
                        .children(`Thinking: ${THINKING_LABELS[level]}`),
                    ),
                  )
              : h.select
                  .attr("aria-label", "Thinking")
                  .disabled(true)
                  .value("")
                  .children(h.option.attr("value", "").children("Thinking: Off")),
            Button(h)
              .class("btn btn-sm")
              .attr("aria-label", "Refresh models")
              .attr("title", "Refresh model lists from harnesses")
              .disabled(h.isRunning(LoadHarnessModels))
              .on("click", ControlPlaneMessage.RequestedRefreshModels())
              .children(h.isRunning(LoadHarnessModels) ? "…" : "↻"),
          ),
          missingModel &&
            h.p
              .class("model-warn-note")
              .children(`Saved model "${opts.target.model}" is no longer offered by this harness.`),
          thinking.clamped &&
            Predicate.isNotUndefined(thinking.effective) &&
            h.p
              .class("model-hint-note")
              .children(
                `Using ${THINKING_LABELS[thinking.effective]} thinking (${THINKING_LABELS[thinking.saved]} is not supported by this model).`,
              ),
          ...fallbackNotes.map((note, idx) =>
            h.p
              .key(`fallback-${idx}`)
              .class("model-hint-note")
              .children(`${note} (using defaults)`),
          ),
        );
    };

    const renderThinkingChip = (target: HarnessTarget) => {
      const thinking = resolveEffectiveThinking(model.harnessCatalog, target);
      if (Predicate.isUndefined(thinking.effective)) return false;
      const label = thinking.clamped
        ? `${thinking.effective} (from ${thinking.saved})`
        : thinking.effective;
      const title = thinking.clamped
        ? `Thinking: ${THINKING_LABELS[thinking.effective]} (saved as ${THINKING_LABELS[thinking.saved]}, clamped to nearest supported level)`
        : `Thinking: ${THINKING_LABELS[thinking.effective]}`;
      return h.span.class("chip chip-thinking").attr("title", title).children(label);
    };

    /** Under the header: the rename and model form, or the delete question. */
    const renderItemEditPanel = (label: string, current: HarnessTarget) =>
      Match.value(shownEdit).pipe(
        Match.tagsExhaustive({
          Closed: () => false as const,
          Editing: (edit) =>
            h.form
              .class("item-edit")
              .attr("aria-label", `Edit ${label}`)
              .on("submit", ControlPlaneMessage.SubmittedEdit())
              .children(
                h.input
                  .attr("aria-label", "Name")
                  .value(edit.name)
                  .on("input", ({ value }) => ControlPlaneMessage.ChangedEditName({ value })),
                renderModelAndThinkingPicker({
                  target: edit.target,
                  modelLabel: "Model",
                  onModelChange: (value) => ControlPlaneMessage.PickedEditModel({ value }),
                  onThinkingChange: (value) => ControlPlaneMessage.PickedEditThinking({ value }),
                  compact: true,
                }),
                edit.target._tag === "OpenCode" && openCodePermissionNote(),
                edit.target._tag !== current._tag &&
                  h.span
                    .class("item-edit-note")
                    .children(`${edit.target._tag} starts a fresh context.`),
                h.button
                  .attr("type", "submit")
                  .class("btn btn-sm btn-primary")
                  .disabled(h.isRunning(UpdateBot) || h.isRunning(UpdateChatSession))
                  .children("Save"),
                Button(h)
                  .class("btn btn-sm")
                  .on("click", ControlPlaneMessage.CancelledEdit())
                  .children("Cancel"),
                Predicate.isNotNull(edit.notes) &&
                  h.label.class("item-edit-notes").children(
                    "Notes: what it remembers after a reset. It updates them too.",
                    h.textarea
                      .attr("aria-label", "Notes")
                      .attr("rows", "8")
                      .attr("maxlength", String(MAX_BOT_NOTES))
                      .value(edit.notes.after)
                      .on("input", ({ value }) => ControlPlaneMessage.ChangedEditNotes({ value })),
                  ),
              ),
          ConfirmingDelete: (edit) =>
            h.div
              .class("item-edit item-delete")
              .attr("role", "group")
              .attr("aria-label", `Delete ${label}?`)
              .children(
                h.span.children(
                  edit.item._tag === "Bot"
                    ? `Delete ${label}? Its sessions and run history go with it.`
                    : `Delete ${label}? Its messages go with it.`,
                ),
                Button(h)
                  .class("btn btn-sm btn-danger")
                  .disabled(h.isRunning(RemoveBot) || h.isRunning(DeleteChatSession))
                  .on("click", ControlPlaneMessage.ConfirmedDelete())
                  .children("Delete"),
                Button(h)
                  .class("btn btn-sm")
                  .on("click", ControlPlaneMessage.CancelledEdit())
                  .children("Keep"),
              ),
        }),
      );

    /** A bot's card, kept small: avatar, name, status, role and model. */
    const renderBotCard = (bot: BotConfig) => {
      const status = botStatus(bot.id);
      const isSelected = model.selection._tag === "Bot" && model.selection.botId === bot.id;
      // Only a shared role is worth naming; a bot with its own settings shows none.
      const roleLabel = Match.value(bot.role).pipe(
        Match.tagsExhaustive({
          Shared: () =>
            Option.some(
              Option.match(sharedRoleOf(bot, roleById), {
                onNone: () => "Missing role",
                onSome: (role) => role.shortName,
              }),
            ),
          Own: () => Option.none<string>(),
        }),
      );
      // The card is one button named by its aria-label; its details become the description.
      const descId = (part: string) => `bot-card-${bot.id}-${part}`;
      return h.button
        .key(bot.id)
        .attr("type", "button")
        .attr("aria-label", `${bot.name} (${bot.target._tag})`)
        .attr("aria-pressed", isSelected ? "true" : "false")
        .attr("aria-describedby", `${descId("meta")} ${descId("status")}`)
        .class(`bot-card bot-card-${status.mood}${isSelected ? " bot-card-active" : ""}`)
        .on("click", ControlPlaneMessage.SelectedBot({ botId: bot.id }))
        .children(
          clankerAvatar(h, {
            seed: avatarSeedOf(bot.id),
            gear: gearOf(bot.id),
            mood: status.mood,
            size: "md",
          }),
          h.div.class("bot-card-title").children(
            h.span.class("bot-name").children(bot.name),
            h.span
              .id(descId("meta"))
              .class("bot-card-meta")
              .children(
                ...Option.toArray(
                  Option.map(roleLabel, (label) => h.span.class("bot-role").children(label)),
                ),
                h.span.class("bot-card-model").children(
                  (() => {
                    const thinking = resolveEffectiveThinking(model.harnessCatalog, bot.target);
                    const base = Predicate.isNotUndefined(thinking.effective)
                      ? `${bot.target.model} · ${thinking.effective}`
                      : bot.target.model;
                    return isSavedModelMissing(model.harnessCatalog, bot.target)
                      ? `${base} (not offered)`
                      : base;
                  })(),
                ),
              ),
          ),
          h.span.id(descId("status")).class(status.badgeClass).children(status.badgeText),
        );
    };

    const sessionStatus = (
      chatSessionId: ChatSession["id"],
    ): { mood: ClankerMood; badgeClass: string; badgeText: string } => {
      const sessionTasks = model.tasks.filter(
        (t) =>
          t.owner._tag === "OneOff" &&
          t.owner.chatSessionId === chatSessionId &&
          Predicate.isUndefined(t.inheritedFrom),
      );
      const pendingRequests = sessionTasks.flatMap((t) =>
        t.state._tag === "WaitingApproval" ? [...t.state.approvals] : [],
      );
      if (pendingRequests.length > 0) {
        return {
          mood: "waiting",
          badgeClass: "badge badge-warn",
          badgeText: pendingBadgeText(pendingRequests),
        };
      }
      if (sessionTasks.some((t) => t.state._tag === "Running")) {
        return { mood: "working", badgeClass: "badge badge-info", badgeText: "working" };
      }
      if (sessionTasks.at(-1)?.state._tag === "Failed") {
        return { mood: "broken", badgeClass: "badge badge-danger", badgeText: "broke" };
      }
      return { mood: "idle", badgeClass: "badge badge-muted", badgeText: "idle" };
    };

    const renderOneOffSessionCard = (session: ChatSession) => {
      const title = session.owner._tag === "OneOff" ? session.owner.title : session.id;
      const status = sessionStatus(session.id);
      const isSelected =
        model.selection._tag === "ChatSession" && model.selection.chatSessionId === session.id;
      return h.button
        .key(session.id)
        .attr("type", "button")
        .attr("aria-label", `${title} (one-off ${session.target._tag})`)
        .attr("aria-pressed", isSelected ? "true" : "false")
        .class(isSelected ? "bot-item bot-item-active" : "bot-item")
        .on("click", ControlPlaneMessage.SelectedChatSession({ chatSessionId: session.id }))
        .children(
          h.div
            .class("bot-row")
            .children(
              h.span.class("bot-name").children(title),
              h.span.class(status.badgeClass).children(status.badgeText),
            ),
          h.div
            .class("bot-card-chips")
            .children(
              h.span.class("chip").children("one-off"),
              Predicate.isNotUndefined(session.forkedFrom) &&
                h.span.class("chip chip-fork").children("fork"),
              h.span.class("chip").children(session.target.model),
              renderThinkingChip(session.target),
              isSavedModelMissing(model.harnessCatalog, session.target) &&
                h.span.class("badge badge-warn").children("not offered"),
              session.mode === "plan" &&
                (session.target._tag === "OpenCode"
                  ? h.span.class("chip").children("plan")
                  : h.span.class("chip chip-readonly").children("read-only")),
              session.mode === "auto" && h.span.class("chip").children("auto"),
            ),
        );
    };

    const renderApprovalCard = (request: PendingRequest) =>
      renderPendingRequestCard(h, request, model.requestDrafts, isResolvingApproval);

    const expandedToolSet = new Set(model.expandedToolCalls);

    const renderClippedBlock = (label: string, value: ClippedText, extraClass?: string) =>
      h.div
        .class("tool-detail-section")
        .children(
          h.div
            .class("tool-detail-head")
            .children(
              h.span.class("tool-detail-label").children(label),
              value.clipped && h.span.class("chip chip-clipped").children("clipped"),
            ),
          h.pre
            .class(
              Predicate.isNotUndefined(extraClass)
                ? `tool-detail-pre ${extraClass}`
                : "tool-detail-pre",
            )
            .children(value.text),
        );

    const renderToolTraceChips = (taskId: TaskId, traces: ReadonlyArray<ToolCallTrace>) => {
      const expandedEntries = traces.filter((entry) =>
        expandedToolSet.has(toolCallKey(taskId, entry.toolCallId)),
      );
      return h.div.class("tool-trace-group").children(
        h.div.class("tool-chips").children(
          ...traces.map((entry) => {
            const meta = toolOutcomeMeta(entry.outcome);
            const expanded = expandedToolSet.has(toolCallKey(taskId, entry.toolCallId));
            return h.button
              .key(entry.toolCallId)
              .attr("type", "button")
              .attr("aria-expanded", expanded ? "true" : "false")
              .class(expanded ? `${meta.cls} tool-chip-expanded` : meta.cls)
              .on(
                "click",
                ControlPlaneMessage.ToggledToolCall({ taskId, toolCallId: entry.toolCallId }),
              )
              .children(`${meta.icon} ${entry.name}`);
          }),
        ),
        ...expandedEntries.map((entry) =>
          h.div
            .key(`detail-${entry.toolCallId}`)
            .attr("role", "region")
            .attr("aria-label", `${entry.name} details`)
            .class("tool-detail-panel")
            .children(
              h.div
                .class("tool-detail-title")
                .children(
                  h.strong.children(entry.name),
                  h.span.class("mono-muted").children(toolOutcomeMeta(entry.outcome).label),
                ),
              renderClippedBlock("Input", entry.input),
              Match.type<ToolCallOutcome>().pipe(
                Match.tagsExhaustive({
                  Running: () => h.p.class("muted-text").children("Running…"),
                  Succeeded: (o) =>
                    Predicate.isNotUndefined(o.detail)
                      ? renderClippedBlock("Result", o.detail)
                      : h.p.class("muted-text").children("No output"),
                  Failed: (o) => renderClippedBlock("Error", o.error, "tool-detail-error"),
                  Interrupted: () =>
                    h.p.class("muted-text").children("Interrupted before tool finished."),
                }),
              )(entry.outcome),
            ),
        ),
      );
    };

    const renderToolTraceSection = (task: TaskRecord) => {
      const trace = model.toolTraces[task.id];
      const countLabel = (n: number) => `${n} tool call${n === 1 ? "" : "s"}`;
      if (Predicate.isUndefined(trace)) {
        if (task.toolCount === 0) return false;
        const label = Predicate.isNotUndefined(task.toolCount)
          ? countLabel(task.toolCount)
          : "Tool calls";
        return h.div.class("tool-trace-section").children(
          Button(h)
            .class("btn-link tool-trace-toggle")
            .attr("aria-expanded", "false")
            .on("click", ControlPlaneMessage.ToggledRunTrace({ taskId: task.id }))
            .children(`▸ ${label}`),
        );
      }
      const isLoading = trace.loadStatus === "loading";
      const hasUnloadedEarlier =
        trace.loadStatus === "idle" &&
        Predicate.isNotUndefined(task.toolCount) &&
        trace.entries.length < task.toolCount;
      const showToggle = trace.loadStatus !== "idle" || !trace.open || hasUnloadedEarlier;
      const toggleCount = Predicate.isNotUndefined(task.toolCount)
        ? Math.max(trace.entries.length, task.toolCount)
        : trace.entries.length > 0
          ? trace.entries.length
          : undefined;
      const toggleLabel = isLoading
        ? "Loading tool calls…"
        : hasUnloadedEarlier && Predicate.isNotUndefined(toggleCount)
          ? `Show all ${countLabel(toggleCount)}`
          : Predicate.isNotUndefined(toggleCount)
            ? countLabel(toggleCount)
            : "Tool calls";
      return h.div.class("tool-trace-section").children(
        showToggle &&
          Button(h)
            .class("btn-link tool-trace-toggle")
            .attr("aria-expanded", trace.open && !hasUnloadedEarlier ? "true" : "false")
            .on("click", ControlPlaneMessage.ToggledRunTrace({ taskId: task.id }))
            .children(`${trace.open && !hasUnloadedEarlier ? "▾" : "▸"} ${toggleLabel}`),
        trace.open && trace.entries.length > 0 && renderToolTraceChips(task.id, trace.entries),
        trace.open &&
          trace.loadStatus === "loaded" &&
          trace.entries.length === 0 &&
          h.p.class("muted-text").children("No tool calls."),
      );
    };

    const renderSubagentChips = (subagents: ReadonlyArray<Subagent>) =>
      subagents.length > 0 &&
      h.div
        .class("tool-chips")
        .attr("aria-label", "Subagents")
        .children(
          ...subagents.map((subagent) => {
            const meta = subagentChipMeta(subagent.status);
            const tokens =
              subagent.totalTokens > 0 ? ` · ${formatTokens(subagent.totalTokens)}` : "";
            return h.span
              .key(subagent.id)
              .class(meta.cls)
              .attr("title", `Subagent ${subagent.status}`)
              .children(`${meta.icon} ↳ ${subagent.description}${tokens}`);
          }),
        );

    const renderContextMeter = (usage: ContextUsage | undefined) => {
      if (Predicate.isUndefined(usage)) return false;
      const pct = Predicate.isNotUndefined(usage.maxTokens)
        ? Math.min(100, Math.round((usage.usedTokens / usage.maxTokens) * 100))
        : undefined;
      const tone = Predicate.isUndefined(pct)
        ? ""
        : pct >= 90
          ? " context-meter-danger"
          : pct >= 70
            ? " context-meter-warn"
            : "";
      const label =
        Predicate.isNotUndefined(usage.maxTokens) && Predicate.isNotUndefined(pct)
          ? `${formatTokens(usage.usedTokens)} / ${formatTokens(usage.maxTokens)} (${pct}%)`
          : `${formatTokens(usage.usedTokens)} tokens`;
      const tooltip =
        Predicate.isNotUndefined(usage.maxTokens) && Predicate.isNotUndefined(pct)
          ? `Context: ${usage.usedTokens.toLocaleString()} / ${usage.maxTokens.toLocaleString()} tokens (${pct}%)`
          : `Context: ${usage.usedTokens.toLocaleString()} tokens`;
      return h.div
        .class(`context-meter${tone}`)
        .attr("role", "status")
        .attr("aria-label", `Context ${label}`)
        .attr("title", tooltip)
        .children(
          h.span.class("context-meter-label").children(`Context ${label}`),
          Predicate.isNotUndefined(pct) &&
            h.span
              .class("context-meter-bar")
              .attr("aria-hidden", "true")
              .children(h.span.class("context-meter-fill").attr("style", `width: ${pct}%`)),
        );
    };

    const renderSessionTurn = (task: TaskRecord) => {
      const streamingDelta = model.deltas[task.id];
      const subagents = model.subagents[task.id] ?? [];

      const replyContent = Match.type<TaskRecord["state"]>().pipe(
        Match.tagsExhaustive({
          Running: () =>
            h.div.class("turn-body").children(
              h.p.class("turn-text").children(streamingDelta ?? "Running..."),
              renderToolTraceSection(task),
              renderSubagentChips(subagents),
              h.div.class("turn-actions").children(
                Button(h)
                  .class("btn btn-danger")
                  .disabled(isCancellingTask)
                  .on("click", ControlPlaneMessage.RequestedCancel({ taskId: task.id }))
                  .children("Cancel run"),
              ),
            ),
          WaitingApproval: (s) =>
            h.div.class("turn-body").children(
              Predicate.isNotUndefined(streamingDelta) &&
                streamingDelta.length > 0 &&
                h.p.class("turn-text").children(streamingDelta),
              renderToolTraceSection(task),
              renderSubagentChips(subagents),
              ...s.approvals.map(renderApprovalCard),
              h.div.class("turn-actions").children(
                Button(h)
                  .class("btn btn-danger")
                  .disabled(isCancellingTask)
                  .on("click", ControlPlaneMessage.RequestedCancel({ taskId: task.id }))
                  .children("Cancel run"),
              ),
            ),
          Done: (s) =>
            h.div
              .class("turn-body")
              .children(
                h.p.class("turn-text").children(s.output || "Completed."),
                renderToolTraceSection(task),
                renderSubagentChips(subagents),
                h.div
                  .class("turn-card")
                  .children(
                    h.div
                      .class("turn-card-meta")
                      .children(
                        h.span.class("badge badge-ok").children("Done"),
                        Predicate.isNotUndefined(s.costUsd) &&
                          h.span.class("mono-muted").children(`$${s.costUsd.toFixed(4)}`),
                      ),
                  ),
              ),
          Failed: (s) =>
            h.div
              .class("turn-body")
              .children(
                s.output.length > 0 && h.p.class("turn-text").children(s.output),
                renderToolTraceSection(task),
                renderSubagentChips(subagents),
                h.p.attr("role", "alert").class("alert-inline").children(s.error),
                h.div
                  .class("turn-card")
                  .children(
                    h.div
                      .class("turn-card-meta")
                      .children(h.span.class("badge badge-danger").children("Failed")),
                  ),
              ),
          Cancelled: (s) =>
            h.div
              .class("turn-body")
              .children(
                s.output.length > 0 && h.p.class("turn-text").children(s.output),
                renderToolTraceSection(task),
                renderSubagentChips(subagents),
                h.p.class("muted-text").children("Cancelled"),
                h.div
                  .class("turn-card")
                  .children(
                    h.div
                      .class("turn-card-meta")
                      .children(h.span.class("badge badge-muted").children("Cancelled")),
                  ),
              ),
        }),
      )(task.state);

      const inherited = task.inheritedFrom;
      const origin = runOrigins.get(task.id);
      const request = Predicate.isNotUndefined(origin)
        ? h.div.class("msg msg-user").children(
            h.div
              .class("msg-sender")
              .children(
                `Delegated by ${labelOf(origin.actor)}`,
                Predicate.isNotUndefined(task.owner.chatSessionId) &&
                  workerSessionIds.has(task.owner.chatSessionId) &&
                  h.span
                    .class("chip")
                    .attr("title", "Ran in a separate worker, not in this bot's conversation")
                    .children("worker"),
              ),
            Button(h)
              .class("task-origin")
              .on("click", ControlPlaneMessage.OpenedWorkTask({ workTaskId: origin.workTask.id }))
              .children(
                h.span.class("task-origin-icon").attr("aria-hidden", "true").children("📋"),
                h.span.class("task-origin-title").children(origin.workTask.title),
                h.span
                  .class(workTaskStatusMeta(origin.workTask.status).cls)
                  .children(workTaskStatusMeta(origin.workTask.status).label),
              ),
          )
        : h.div
            .class("msg msg-user")
            .children(
              Predicate.isNotUndefined(inherited) &&
                h.div
                  .class("msg-sender msg-sender-inherited")
                  .children(`From ${inherited.sourceName}`),
              h.div
                .class("bubble bubble-user")
                .children(h.h3.class("prompt-heading").children(task.state.prompt)),
            );

      return h.article
        .key(task.id)
        .class(
          Predicate.isNotUndefined(inherited) ? "turn-group turn-group-inherited" : "turn-group",
        )
        .children(
          request,
          h.div.class("msg msg-bot").children(
            h.div.class("msg-sender msg-sender-bot").children(
              Match.type<TaskRecord["owner"]>().pipe(
                Match.tagsExhaustive({
                  Bot: ({ botId }) =>
                    clankerAvatar(h, {
                      seed: avatarSeedOf(botId),
                      gear: gearOf(botId),
                      mood: taskMood(task.state),
                      size: "sm",
                    }),
                  OneOff: ({ chatSessionId }) =>
                    clankerAvatar(h, {
                      seed: chatSessionId,
                      mood: taskMood(task.state),
                      size: "sm",
                    }),
                }),
              )(task.owner),
            ),
            h.div.class("bubble bubble-bot").children(replyContent),
          ),
        );
    };

    /** Up to two letters for a project tile: "clankers-code" → "CC". */
    const projectInitials = (name: string): string => {
      const words = name.split(/[\s\-_.]+/).filter((w) => w.length > 0);
      const letters =
        words.length >= 2 ? `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}` : name.slice(0, 2);
      return letters.toUpperCase();
    };
    const projectHue = (id: string): number =>
      [...id].reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) % 360, 7);
    /** Whether any bot or one-off session in a project needs you or is busy, for its rail tile. */
    const projectPulse = (projectId: ProjectConfig["id"]): "warn" | "info" | "none" => {
      const runs = model.tasks.filter((t) =>
        Match.type<TaskRecord["owner"]>().pipe(
          Match.tagsExhaustive({
            Bot: ({ botId }) => botById.get(botId)?.projectId === projectId,
            OneOff: ({ chatSessionId }) => sessionById.get(chatSessionId)?.projectId === projectId,
          }),
        )(t.owner),
      );
      if (runs.some((t) => t.state._tag === "WaitingApproval")) return "warn";
      if (runs.some((t) => t.state._tag === "Running")) return "info";
      return "none";
    };

    const usageWarnings = usageWarningsOf(model.harnessUsage);

    const renderProjectRail = () => {
      const isFormOpen = model.addingProject;
      const onRoutines = model.workspaceArea === "routines";
      const onUsage = model.workspaceArea === "usage";
      const hasUsageLimitHit = usageWarnings.some((w) => w.window.limitHit);
      return h.nav
        .attr("aria-label", "Projects")
        .class("project-rail")
        .children(
          h.img.class("rail-logo").attrs({ src: "/assets/favicon.svg", alt: "clankerscode" }),
          Button(h)
            .attr("aria-label", "Routines")
            .attr("aria-current", onRoutines ? "true" : undefined)
            .attr("title", "Scheduled routines (local/routines/*.ts)")
            .class(
              onRoutines ? "rail-tile rail-routines rail-tile-active" : "rail-tile rail-routines",
            )
            .on("click", ControlPlaneMessage.SelectedRoutinesView())
            .children("⏱"),
          Button(h)
            .attr("aria-label", "Usage & limits")
            .attr("aria-current", onUsage ? "true" : undefined)
            .attr("title", "Subscription usage & limits")
            .class(onUsage ? "rail-tile rail-usage rail-tile-active" : "rail-tile rail-usage")
            .on("click", ControlPlaneMessage.SelectedUsageView())
            .children(
              "◔",
              usageWarnings.length > 0 &&
                h.span
                  .class(
                    hasUsageLimitHit
                      ? "rail-pulse rail-pulse-danger"
                      : "rail-pulse rail-pulse-warn",
                  )
                  .attr("aria-hidden", "true"),
            ),
          h.span.class("rail-divider").attr("aria-hidden", "true"),
          ...model.projects.map((project) => {
            const isSelected =
              !onRoutines && !onUsage && project.id === model.selectedProjectId && !isFormOpen;
            const pulse = projectPulse(project.id);
            const pulseText =
              pulse === "warn" ? ", needs you" : pulse === "info" ? ", bots working" : "";
            return h.button
              .key(project.id)
              .attr("type", "button")
              .attr("aria-label", `${project.name}${pulseText}`)
              .attr("aria-current", isSelected ? "true" : undefined)
              .attr("title", `${project.name}\n${project.cwd}`)
              .attr("style", `--tile-hue: ${projectHue(project.id)}`)
              .class(isSelected ? "rail-tile rail-tile-active" : "rail-tile")
              .on("click", ControlPlaneMessage.SelectedProject({ projectId: project.id }))
              .children(
                projectInitials(project.name),
                pulse !== "none" &&
                  h.span.class(`rail-pulse rail-pulse-${pulse}`).attr("aria-hidden", "true"),
              );
          }),
          Button(h)
            .attr("aria-label", isFormOpen ? "Close new project form" : "+ Project")
            .attr("aria-expanded", isFormOpen ? "true" : "false")
            .attr("title", "New project")
            .class(
              !onRoutines && !onUsage && isFormOpen
                ? "rail-tile rail-add rail-tile-active"
                : "rail-tile rail-add",
            )
            .on("click", ControlPlaneMessage.ToggledNewProjectForm())
            .children(isFormOpen ? "×" : "+"),
          // Roles serve every project, so they sit with the projects, not inside one.
          DialogTrigger(h, {
            element: h.button
              .attr("aria-label", "Roles")
              .attr("title", "Roles, shared by every project")
              .class("rail-tile rail-roles"),
            props: { open: model.rolesDialog._tag === "Open", popupId: ROLES_DIALOG_ID },
            onPress: ControlPlaneMessage.OpenedRoles(),
          }).children(
            clankerAvatar(h, {
              seed: "roles",
              gear: { hat: "crown", face: "monocle", prop: "none", back: "none" },
              size: "sm",
            }),
          ),
        );
    };

    const renderUsageSubscriptionCard = (
      harness: UsageHarnessId,
      status: HarnessUsageStatus | undefined,
    ) => {
      const title = SUBSCRIPTION_LABELS[harness];
      return h.article
        .key(harness)
        .class("usage-card")
        .attr("aria-label", title)
        .children(
          h.header
            .class("usage-card-head")
            .children(
              h.div
                .class("row-gap")
                .children(
                  h.h3.class("usage-card-title").children(title),
                  Predicate.isNotUndefined(status) &&
                    status._tag === "Available" &&
                    Predicate.isNotUndefined(status.plan) &&
                    h.span.class("chip").children(status.plan),
                ),
              Predicate.isNotUndefined(status) &&
                status.checkedAt > 0 &&
                h.span
                  .class("muted-text usage-checked")
                  .children(`Read ${formatTimestamp(status.checkedAt)}`),
            ),
          Predicate.isUndefined(status)
            ? h.p.attr("role", "status").class("muted-text").children("Loading usage…")
            : Match.type<HarnessUsageStatus>().pipe(
                Match.tagsExhaustive({
                  Unavailable: ({ reason }) =>
                    h.div
                      .class("usage-unavailable")
                      .children(
                        h.span.class("badge badge-muted").children("Unavailable"),
                        h.p.class("muted-text").children(reason),
                      ),
                  Available: ({ windows }) =>
                    h.div.class("usage-windows").children(
                      ...windows.map((win) => {
                        const pct = Math.min(100, Math.max(0, Math.round(win.usedPercent)));
                        const tone = win.limitHit
                          ? " usage-meter-danger"
                          : pct >= 80
                            ? " usage-meter-warn"
                            : "";
                        return h.div
                          .key(win.id)
                          .class("usage-window")
                          .children(
                            h.div
                              .class("usage-window-head")
                              .children(
                                h.span.class("usage-window-label").children(win.label),
                                h.span
                                  .class(
                                    win.limitHit
                                      ? "badge badge-danger"
                                      : pct >= 80
                                        ? "badge badge-warn"
                                        : "usage-window-pct",
                                  )
                                  .children(
                                    win.limitHit ? `${pct}% · Limit reached` : `${pct}% used`,
                                  ),
                              ),
                            h.div
                              .class(`usage-meter${tone}`)
                              .attr("role", "progressbar")
                              .attr("aria-label", `${title} ${win.label}`)
                              .attr("aria-valuemin", "0")
                              .attr("aria-valuemax", "100")
                              .attr("aria-valuenow", String(pct))
                              .children(
                                h.span.class("usage-meter-fill").attr("style", `width: ${pct}%`),
                              ),
                            (Predicate.isNotUndefined(win.resetsAt) || win.usedPercent === 0) &&
                              h.span
                                .class("muted-text usage-reset")
                                .children(
                                  Predicate.isNotUndefined(win.resetsAt)
                                    ? `Resets ${formatResetTime(win.resetsAt)}`
                                    : "Window has not started",
                                ),
                          );
                      }),
                    ),
                }),
              )(status),
        );
    };

    const renderUsageSidebar = () => {
      const refreshing = h.isRunning(LoadHarnessUsage);
      const summaryRow = (harness: UsageHarnessId, status: HarnessUsageStatus | undefined) => {
        const badge = Predicate.isUndefined(status)
          ? { cls: "badge badge-muted", text: "Loading…" }
          : status._tag === "Unavailable"
            ? { cls: "badge badge-muted", text: "Unavailable" }
            : status.windows.some((w) => w.limitHit)
              ? { cls: "badge badge-danger", text: "Limit hit" }
              : status.windows.some((w) => w.usedPercent >= 80)
                ? { cls: "badge badge-warn", text: "High" }
                : { cls: "badge badge-ok", text: "OK" };
        return h.div
          .key(harness)
          .class("usage-sidebar-row")
          .children(
            h.span.class("bot-name").children(SUBSCRIPTION_LABELS[harness]),
            h.span.class(badge.cls).children(badge.text),
          );
      };
      return h.div.class("project-pane").children(
        h.header.class("project-head").children(
          h.div.class("routine-head-row").children(
            h.h2.class("project-title").children("Usage & limits"),
            Button(h)
              .class("btn btn-sm")
              .disabled(refreshing)
              .on("click", ControlPlaneMessage.RequestedRefreshUsage())
              .children(refreshing ? "Refreshing…" : "Refresh"),
          ),
        ),
        h.div
          .class("sidebar-list")
          .children(
            summaryRow("claude", model.harnessUsage?.claude),
            summaryRow("gemini", model.harnessUsage?.gemini),
          ),
      );
    };

    const renderUsageMainView = () => {
      const refreshing = h.isRunning(LoadHarnessUsage);
      return h.section
        .attr("aria-label", "Usage & limits")
        .class("task-view")
        .children(
          h.header.class("chat-header").children(
            h.div.class("chat-header-row").children(
              h.strong.class("chat-title").children("Usage & limits"),
              Button(h)
                .class("btn btn-sm")
                .disabled(refreshing)
                .on("click", ControlPlaneMessage.RequestedRefreshUsage())
                .children(refreshing ? "Refreshing…" : "Refresh"),
            ),
          ),
          h.div
            .class("usage-grid")
            .children(
              renderUsageSubscriptionCard("claude", model.harnessUsage?.claude),
              renderUsageSubscriptionCard("gemini", model.harnessUsage?.gemini),
              h.p
                .class("muted-text")
                .children(
                  "OpenCode doesn't report usage. Check the provider you signed in to OpenCode with.",
                ),
            ),
        );
    };

    const renderWorkTaskItem = (wt: WorkTask) => {
      const meta = workTaskStatusMeta(wt.status);
      const isSelected =
        model.drawer._tag === "WorkTaskDetail" && model.drawer.workTaskId === wt.id;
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
              h.span.class("bot-name").children(wt.title),
              h.span.class(meta.cls).children(meta.label),
            ),
          (Predicate.isNotUndefined(assigneeId) || wt.source._tag !== "Local") &&
            h.div.class("bot-meta bot-meta-assignee").children(
              Predicate.isNotUndefined(assigneeId) &&
                clankerAvatar(h, {
                  seed: avatarSeedOf(assigneeId),
                  gear: gearOf(assigneeId),
                  size: "sm",
                }),
              Predicate.isNotUndefined(assigneeId) && (botById.get(assigneeId)?.name ?? assigneeId),
              wt.source._tag !== "Local" &&
                h.span.class("chip").children(sourceBadgeLabel(wt.source)),
            ),
        );
    };

    /** The selected project: its name and folder once, then its bots or tasks. */
    const renderProjectSidebar = (project: ProjectConfig) => {
      const onBots = model.sidebarTab === "sessions";
      const isTaskFormOpen =
        model.newWorkTaskForm._tag === "Open" && model.newWorkTaskForm.projectId === project.id;
      const oneOffSessions = [...projectOneOffSessions].reverse();
      const renderGroup = (
        group: SidebarGroup,
        label: string,
        items: ReadonlyArray<ReturnType<typeof renderBotCard>>,
      ) => {
        if (items.length === 0) return false;
        const collapsed = model.collapsedSidebarGroups.includes(group);
        return h.section
          .class("sidebar-group")
          .attr("aria-label", label)
          .children(
            Button(h)
              .class("sidebar-group-head")
              .attr("aria-expanded", collapsed ? "false" : "true")
              .on("click", ControlPlaneMessage.ToggledSidebarGroup({ group }))
              .children(
                h.span.class("sidebar-group-label").children(
                  h.span
                    .class("sidebar-group-chevron")
                    .attr("aria-hidden", "true")
                    .children(collapsed ? "▸" : "▾"),
                  h.span.class("sidebar-group-title").children(label),
                ),
                h.span.class("sidebar-group-count").children(String(items.length)),
              ),
            !collapsed && h.div.class("sidebar-group-items").children(...items),
          );
      };
      return h.div.class("project-pane").children(
        h.header
          .class("project-head")
          .children(
            h.h2.class("project-title").children(project.name),
            h.span.class("project-path").attr("title", project.cwd).children(pathText(project.cwd)),
          ),
        h.div.class("sidebar-header").children(
          TabBar(h, {
            key: "sidebar",
            value: onBots ? "sessions" : "tasks",
            tabs: [
              ["sessions", `Bots (${projectBots.length})`],
              ["tasks", `Tasks (${projectWorkTasks.length})`],
            ],
            onSelect: (tab) => ControlPlaneMessage.SelectedTab({ tab }),
          }),
          onBots
            ? DialogTrigger(h, {
                element: h.button
                  .class("btn btn-sm")
                  .attr("aria-label", `+ New in ${project.name}`),
                props: {
                  open: model.createDialog._tag !== "Closed",
                  popupId: CREATE_DIALOG_ID,
                },
                onPress: ControlPlaneMessage.OpenedCreateDialog({ projectId: project.id }),
              }).children("+ New")
            : Button(h)
                .class("btn btn-sm")
                .attr(
                  "aria-label",
                  isTaskFormOpen
                    ? `Close new task form for ${project.name}`
                    : `+ Task in ${project.name}`,
                )
                .attr("aria-expanded", isTaskFormOpen ? "true" : "false")
                .on("click", ControlPlaneMessage.OpenedNewWorkTaskForm({ projectId: project.id }))
                .children(isTaskFormOpen ? "×" : "+ Task"),
          !onBots &&
            DialogTrigger(h, {
              element: h.button
                .class("btn btn-sm")
                .attr("aria-label", `Find Jira work for ${project.name}`),
              props: {
                open: model.jiraImport._tag === "Open" && model.jiraImport.projectId === project.id,
                popupId: JIRA_DIALOG_ID,
              },
              onPress: ControlPlaneMessage.OpenedJiraImport({ projectId: project.id }),
            }).children("Jira"),
        ),
        onBots
          ? h.div
              .class("sidebar-list")
              .children(
                projectBots.length === 0 &&
                  oneOffSessions.length === 0 &&
                  h.p.class("project-empty").children("No bots or chats yet"),
                renderGroup("bots", "Bots", projectBots.map(renderBotCard)),
                renderGroup("one_off", "One-off", oneOffSessions.map(renderOneOffSessionCard)),
              )
          : h.div
              .class("sidebar-list")
              .children(
                renderNewWorkTaskForm(project),
                projectWorkTasks.length === 0 &&
                  !isTaskFormOpen &&
                  h.p.class("project-empty").children("No tasks yet"),
                ...[...projectWorkTasks].reverse().map(renderWorkTaskItem),
              ),
      );
    };

    /** Find Jira work with filters, read it, pick it, import it as tasks. */
    const renderJiraDialog = () => {
      const panel = model.jiraImport;
      const open = panel._tag === "Open";
      const project = open ? projectById.get(panel.projectId) : undefined;
      return DialogFrame(h, {
        key: "jira",
        id: JIRA_DIALOG_ID,
        open,
        title: `Find Jira work${Predicate.isNotUndefined(project) ? ` for ${project.name}` : ""}`,
        onClose: (outsidePress) => ControlPlaneMessage.ClosedJiraImport({ outsidePress }),
        children: [
          open &&
            JiraPanel(h, {
              key: panel.projectId,
              props: {
                projectId: panel.projectId,
                picked: panel.picked,
                imported: importedJiraKeys(model.workTasks, panel.projectId),
                importing: h.isRunning(ImportJiraIssues),
                note: panel.note,
                remembered: model.jiraFilter,
              },
              onEmit: {
                Searched: ({ filter }) => ControlPlaneMessage.SearchedJira({ filter }),
                Picked: ({ keys }) => ControlPlaneMessage.PickedJiraIssues({ keys }),
                Submitted: () => ControlPlaneMessage.SubmittedJiraImport(),
                Cancelled: () => ControlPlaneMessage.ClosedJiraImport({ outsidePress: false }),
                Failed: ({ message }) => ControlPlaneMessage.CommandFailed({ message }),
              },
            }),
        ],
      });
    };

    const renderRoutines = () =>
      RoutinesPage(h, {
        props: { selected: model.selectedRoutineId, error: model.error },
        onEmit: {
          Selected: ({ routineId }) => ControlPlaneMessage.SelectedRoutine({ routineId }),
          Reported: reported,
        },
      });

    /** Bots, in any project, that have the role. */
    const botsWithRole = (roleId: RoleId) =>
      model.bots.filter((b) => b.role._tag === "Shared" && b.role.roleId === roleId);

    const renderRoleEditor = (dialog: typeof RolesDialogOpen.Type) => {
      const draft = dialog.draft;
      const saving = h.isRunning(CreateRole) || h.isRunning(UpdateRole);
      const field = (
        label: string,
        id: string,
        roleField: RoleField,
        value: string,
        placeholder: string,
      ) =>
        h.div.class("role-field").children(
          h.label.class("field-label").attr("for", id).children(label),
          h.input
            .id(id)
            .attr("placeholder", placeholder)
            .attr("autocomplete", "off")
            .value(value)
            .on("input", ({ value }) =>
              ControlPlaneMessage.ChangedRoleField({ field: roleField, value }),
            ),
        );
      const choice = <K extends string>(
        label: string,
        id: string,
        roleField: RoleField,
        value: K,
        labels: Record<K, string>,
        keys: ReadonlyArray<K>,
      ) =>
        h.div.class("role-field").children(
          h.label.class("field-label").attr("for", id).children(label),
          h.select
            .id(id)
            .value(value)
            .on("change", ({ value }) =>
              ControlPlaneMessage.ChangedRoleField({ field: roleField, value }),
            )
            .children(
              ...keys.map((key) => h.option.key(key).attr("value", key).children(labels[key])),
            ),
        );
      const users = dialog.editing._tag === "Existing" ? botsWithRole(dialog.editing.roleId) : [];
      return h.form
        .attr("aria-label", "Role")
        .class("role-editor")
        .on("submit", ControlPlaneMessage.SubmittedRole())
        .children(
          h.div.class("role-editor-top").children(
            h.div.class("role-preview").children(
              clankerAvatar(h, {
                seed: draft.botName || "new-role",
                gear: draft.gear,
                size: "xl",
              }),
            ),
            h.div
              .class("role-editor-names")
              .children(
                field("Name", "role-name", "name", draft.name, "e.g. Reviewer (Read-Only)"),
                h.div
                  .class("form-row")
                  .children(
                    field("Short name", "role-short", "shortName", draft.shortName, "Reviewer"),
                    field("Bot name", "role-bot-name", "botName", draft.botName, "@reviewer"),
                  ),
              ),
          ),
          h.div
            .class("form-row")
            .children(
              choice(
                "Mode",
                "role-mode",
                "mode",
                draft.mode,
                { default: "Default", auto: "Auto", plan: "Plan" },
                ["default", "auto", "plan"],
              ),
              choice(
                "Workers load (Claude only)",
                "role-worker-setup",
                "workerSetup",
                draft.workerSetup,
                WORKER_SETUP_LABELS,
                ["slim", "full"],
              ),
            ),
          h.fieldset
            .class("role-gear")
            .children(
              h.legend.class("field-label").children("Gear"),
              h.div
                .class("form-row")
                .children(
                  choice("Hat", "role-hat", "hat", draft.gear.hat, HAT_LABELS, [
                    "none",
                    "crown",
                    "hardhat",
                    "mortarboard",
                  ]),
                  choice("Face", "role-face", "face", draft.gear.face, FACE_LABELS, [
                    "none",
                    "monocle",
                  ]),
                  choice("Holds", "role-prop", "prop", draft.gear.prop, PROP_LABELS, [
                    "none",
                    "pointer",
                    "hammer",
                    "magnifier",
                    "flask",
                    "clipboard",
                  ]),
                  choice("Back", "role-back", "back", draft.gear.back, BACK_LABELS, [
                    "none",
                    "net",
                  ]),
                ),
            ),
          h.div.class("role-field").children(
            h.label.class("field-label").attr("for", "role-prompt").children("Instructions"),
            h.textarea
              .id("role-prompt")
              .attr("rows", "6")
              .attr("placeholder", "What a bot in this role does, and how.")
              .value(draft.systemPrompt)
              .on("input", ({ value }) =>
                ControlPlaneMessage.ChangedRoleField({ field: "systemPrompt", value }),
              ),
          ),
          // The app's error banner sits behind the dialog; say it here too.
          Predicate.isNotNull(model.error) &&
            h.p.attr("role", "alert").class("jira-error").children(model.error),
          h.footer.class("role-editor-foot").children(
            Match.value(dialog.editing).pipe(
              Match.tagsExhaustive({
                New: () => h.span.class("role-note").children("Not saved yet"),
                Existing: ({ roleId }) =>
                  users.length > 0
                    ? h.span
                        .class("role-note")
                        .children(
                          `Held by ${users.map((b) => b.name).join(", ")}; changes apply from their next run.`,
                        )
                    : Button(h)
                        .class("btn btn-danger")
                        .disabled(h.isRunning(RemoveRole))
                        .on("click", ControlPlaneMessage.RequestedRoleRemoval({ roleId }))
                        .children("Delete role"),
              }),
            ),
            h.button
              .attr("type", "submit")
              .class("btn btn-primary")
              .disabled(saving || Option.isNone(roleInputOf(draft)))
              .children(dialog.editing._tag === "New" ? "Create role" : "Save role"),
          ),
        );
    };

    const renderRolesDialog = () => {
      const dialogState = model.rolesDialog;
      const body = (open: typeof RolesDialogOpen.Type) => {
        const editingId = open.editing._tag === "Existing" ? open.editing.roleId : null;
        return h.div.class("roles-body").children(
          h.nav
            .attr("aria-label", "All roles")
            .class("roles-list")
            .children(
              h.ul.children(
                ...model.roles.map((role) => {
                  const count = botsWithRole(role.id).length;
                  return h.li.key(role.id).children(
                    Button(h)
                      .attr("aria-current", role.id === editingId ? "true" : undefined)
                      .class(role.id === editingId ? "role-item role-item-active" : "role-item")
                      .on("click", ControlPlaneMessage.PickedRoleToEdit({ roleId: role.id }))
                      .children(
                        clankerAvatar(h, { seed: role.botName, gear: role.gear, size: "sm" }),
                        h.span.class("role-item-name").children(role.name),
                        h.span
                          .class("role-item-count")
                          .children(count === 1 ? "1 bot" : `${count} bots`),
                      ),
                  );
                }),
              ),
              Button(h)
                .class(open.editing._tag === "New" ? "btn btn-sm role-new-active" : "btn btn-sm")
                .on("click", ControlPlaneMessage.StartedNewRole())
                .children("+ New role"),
            ),
          renderRoleEditor(open),
        );
      };
      return DialogFrame(h, {
        key: "roles",
        id: ROLES_DIALOG_ID,
        class: "roles-dialog",
        open: dialogState._tag === "Open",
        title: "Roles",
        note: "Shared by every project. A bot with a role works as the role says now.",
        onClose: () => ControlPlaneMessage.ClosedRoles(),
        children: [dialogState._tag === "Open" && body(dialogState)],
      });
    };

    /** Pick the new bot's face: the automatic one (from its name) or one of a shuffled batch. */
    const renderAvatarPicker = (form: NewBotForm) => {
      const formRole = form.role;
      const gear =
        formRole._tag === "Shared" ? (roleById.get(formRole.roleId)?.gear ?? NO_GEAR) : NO_GEAR;
      const options: ReadonlyArray<{
        readonly pick: NonBlankString | null;
        readonly seed: string;
      }> = [
        { pick: null, seed: newBotAvatarSeed({ ...form, avatarSeed: null }) },
        ...avatarCandidates(form).map((seed) => ({ pick: seed, seed })),
      ];
      // Native radios: one tab stop and arrow keys for free; the face is the label.
      return h.fieldset.class("avatar-picker").children(
        h.div
          .class("avatar-picker-head")
          .children(
            h.legend.class("avatar-picker-label").children("Face"),
            Button(h)
              .class("btn btn-sm")
              .attr("aria-label", "Shuffle faces")
              .on("click", ControlPlaneMessage.ShuffledAvatars())
              .children("Shuffle"),
          ),
        h.div.class("avatar-options").children(
          ...options.map((option, i) => {
            const isPicked = option.pick === form.avatarSeed;
            return h.label
              .key(`face-option-${i}`)
              .class(isPicked ? "avatar-option avatar-option-picked" : "avatar-option")
              .children(
                h.input
                  .attr("type", "radio")
                  .attr("name", `face-${form.avatarNonce}`)
                  .attr("aria-label", i === 0 ? "Automatic face" : `Face ${i}`)
                  .class("visually-hidden")
                  .checked(isPicked)
                  .on("change", () => ControlPlaneMessage.PickedAvatar({ seed: option.pick })),
                clankerAvatar(h, { seed: option.seed, gear, size: "md" }),
              );
          }),
        ),
      );
    };

    const renderNewBotFormFields = (form: NewBotForm) => {
      return h.form
        .class("create-dialog-form")
        .on("submit", ControlPlaneMessage.SubmittedNewBot())
        .children(
          h.input
            .attr("aria-label", "Bot name")
            .attr("placeholder", "Bot name (e.g. @builder)")
            .value(form.name)
            .on("input", ({ value }) =>
              ControlPlaneMessage.ChangedNewBotField({ field: "name", value }),
            ),
          renderAvatarPicker(form),
          renderModelAndThinkingPicker({
            target: form.target,
            modelLabel: "Model",
            onModelChange: (value) =>
              ControlPlaneMessage.ChangedNewBotField({ field: "model", value }),
            onThinkingChange: (value) =>
              ControlPlaneMessage.ChangedNewBotField({ field: "thinkingLevel", value }),
          }),
          form.target._tag === "OpenCode" && openCodePermissionNote(),
          h.div.class("form-row").children(
            h.select
              .attr("aria-label", "Role")
              .value(form.role._tag === "Shared" ? form.role.roleId : OWN_ROLE)
              .on("change", ({ value }) =>
                value === OWN_ROLE
                  ? ControlPlaneMessage.PickedBotRole({ roleId: null })
                  : Option.match(decodeRoleId(value), {
                      onNone: () => undefined,
                      onSome: (roleId) => ControlPlaneMessage.PickedBotRole({ roleId }),
                    }),
              )
              .children(
                ...model.roles.map((role) =>
                  h.option.key(role.id).attr("value", role.id).children(role.name),
                ),
                h.option.attr("value", OWN_ROLE).children("Its own settings…"),
              ),
            DialogTrigger(h, {
              element: h.button.class("btn btn-sm"),
              props: { open: model.rolesDialog._tag === "Open", popupId: ROLES_DIALOG_ID },
              onPress: ControlPlaneMessage.OpenedRoles(),
            }).children("Edit roles"),
          ),
          Match.value(form.role).pipe(
            Match.tagsExhaustive({
              Shared: ({ roleId }) =>
                Option.match(Option.fromUndefinedOr(roleById.get(roleId)), {
                  onNone: () => null,
                  onSome: (role) =>
                    h.p
                      .attr("aria-label", "Role summary")
                      .class("new-bot-role-summary")
                      .children(
                        form.target._tag === "OpenCode"
                          ? `Mode: ${role.mode}. `
                          : role.mode === "plan"
                            ? "Read-only. "
                            : "Can edit. ",
                        role.systemPrompt,
                      ),
                }),
              Own: (own) =>
                h.div.class("new-bot-own").children(
                  h.div.class("form-row").children(
                    h.select
                      .attr("aria-label", "Mode")
                      .value(own.mode)
                      .on("change", ({ value }) =>
                        ControlPlaneMessage.ChangedNewBotField({ field: "mode", value }),
                      )
                      .children(
                        h.option.attr("value", "default").children("default"),
                        h.option.attr("value", "auto").children("auto"),
                        h.option.attr("value", "plan").children("plan"),
                      ),
                    form.target._tag === "Claude" &&
                      h.select
                        .attr("aria-label", "Workers load")
                        .value(own.workerSetup)
                        .on("change", ({ value }) =>
                          ControlPlaneMessage.ChangedNewBotField({ field: "workerSetup", value }),
                        )
                        .children(
                          h.option
                            .attr("value", "slim")
                            .children(`Workers load: ${WORKER_SETUP_LABELS.slim}`),
                          h.option
                            .attr("value", "full")
                            .children(`Workers load: ${WORKER_SETUP_LABELS.full}`),
                        ),
                  ),
                  h.textarea
                    .attr("aria-label", "Role instructions")
                    .attr("placeholder", "Initial instructions / role (optional)...")
                    .attr("rows", "3")
                    .value(own.systemPrompt)
                    .on("input", ({ value }) =>
                      ControlPlaneMessage.ChangedNewBotField({ field: "systemPrompt", value }),
                    ),
                ),
            }),
          ),
          Predicate.isNotNull(model.error) &&
            h.p.attr("role", "alert").class("jira-error").children(model.error),
          h.footer
            .class("create-dialog-foot")
            .children(
              Button(h)
                .class("btn")
                .on("click", ControlPlaneMessage.ReturnedToCreateType())
                .children("← Back"),
              h.div
                .class("row-gap")
                .children(
                  Button(h)
                    .class("btn")
                    .on("click", ControlPlaneMessage.ClosedCreateDialog())
                    .children("Cancel"),
                  h.button
                    .attr("type", "submit")
                    .class("btn btn-primary")
                    .disabled(h.isRunning(RegisterBot))
                    .children("Create Bot"),
                ),
            ),
        );
    };

    const renderNewSessionFormFields = (form: NewSessionForm) => {
      const projectName =
        model.projects.find((p) => p.id === form.projectId)?.name ?? form.projectId;
      return h.form
        .attr("aria-label", `New one-off chat in ${projectName}`)
        .class("create-dialog-form")
        .on("submit", ControlPlaneMessage.SubmittedNewSession())
        .children(
          h.input
            .attr("aria-label", "Chat title")
            .attr("placeholder", "One-off chat title (optional)")
            .value(form.title)
            .on("input", ({ value }) =>
              ControlPlaneMessage.ChangedNewSessionField({ field: "title", value }),
            ),
          renderModelAndThinkingPicker({
            target: form.target,
            modelLabel: "Chat model",
            onModelChange: (value) =>
              ControlPlaneMessage.ChangedNewSessionField({ field: "model", value }),
            onThinkingChange: (value) =>
              ControlPlaneMessage.ChangedNewSessionField({ field: "thinkingLevel", value }),
          }),
          h.select
            .attr("aria-label", "Chat mode")
            .value(form.mode)
            .on("change", ({ value }) =>
              ControlPlaneMessage.ChangedNewSessionField({ field: "mode", value }),
            )
            .children(
              h.option.attr("value", "default").children("default"),
              h.option.attr("value", "auto").children("auto"),
              h.option.attr("value", "plan").children("plan"),
            ),
          form.target._tag === "OpenCode" && openCodePermissionNote(),
          Predicate.isNotNull(model.error) &&
            h.p.attr("role", "alert").class("jira-error").children(model.error),
          h.footer
            .class("create-dialog-foot")
            .children(
              Button(h)
                .class("btn")
                .on("click", ControlPlaneMessage.ReturnedToCreateType())
                .children("← Back"),
              h.div
                .class("row-gap")
                .children(
                  Button(h)
                    .class("btn")
                    .on("click", ControlPlaneMessage.ClosedCreateDialog())
                    .children("Cancel"),
                  h.button
                    .attr("type", "submit")
                    .class("btn btn-primary")
                    .disabled(h.isRunning(CreateChatSession))
                    .children("Start Chat"),
                ),
            ),
        );
    };

    const typeCard = (kind: CreateKind, title: string, chip: string, description: string) =>
      Button(h)
        .class("create-type-card")
        .on("click", ControlPlaneMessage.PickedCreateKind({ kind }))
        .children(
          h.div
            .class("create-type-head")
            .children(
              h.span.class("create-type-title").children(title),
              h.span.class("chip").children(chip),
            ),
          h.p.class("create-type-desc").children(description),
        );

    const renderCreateDialog = () => {
      const state = model.createDialog;
      const { step, title, note, children } = Match.value(state).pipe(
        Match.tagsExhaustive({
          Closed: () => ({ step: "", title: "", note: "", children: null }),
          ChooseType: ({ projectId }) => ({
            step: "Step 1 of 2",
            title: `New in ${projectById.get(projectId)?.name ?? projectId}`,
            note: "Pick a bot to come back to, or a one-off chat.",
            children: h.div
              .class("create-type-grid")
              .children(
                typeCard(
                  "bot",
                  "Bot",
                  "Named",
                  "Keeps one ongoing conversation. Tasks you hand it continue there, or start a fresh worker.",
                ),
                typeCard(
                  "one_off",
                  "One-off chat",
                  "Standalone",
                  "Quick standalone conversation separate from your bots' context. Archive anytime.",
                ),
              ),
          }),
          Bot: ({ form }) => ({
            step: "Step 2 of 2",
            title: "New bot",
            note: "Keeps one ongoing conversation until you reset it.",
            children: renderNewBotFormFields(form),
          }),
          OneOff: ({ form }) => ({
            step: "Step 2 of 2",
            title: "New one-off chat",
            note: "Standalone session separate from your bots' context.",
            children: renderNewSessionFormFields(form),
          }),
        }),
      );
      return DialogFrame(h, {
        key: "create",
        id: CREATE_DIALOG_ID,
        class: "create-dialog",
        open: state._tag !== "Closed",
        step,
        title,
        note,
        onClose: () => ControlPlaneMessage.ClosedCreateDialog(),
        children: [children],
      });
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
              Button(h)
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
          h.span.class("activity-time").children(formatTimestamp(entry.at)),
          entry.actor._tag === "Bot" &&
            clankerAvatar(h, {
              seed: avatarSeedOf(entry.actor.botId),
              gear: gearOf(entry.actor.botId),
              size: "sm",
            }),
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
          h.select
            .attr("aria-label", "Conversation")
            .value(model.delegateDraft.session)
            .on("change", ({ value }) =>
              ControlPlaneMessage.ChangedDelegateDraft({ field: "session", value }),
            )
            .children(
              h.option.attr("value", "resume").children("Resume conversation"),
              h.option.attr("value", "new").children("New worker"),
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
      const assigneeId = workTask.assignedBotId;
      const statusMeta = workTaskStatusMeta(workTask.status);
      const activeRun = activeRunForWorkTask(workTask, model.tasks);
      const hasActiveRun = Predicate.isNotUndefined(activeRun);
      const statusBusy =
        hasActiveRun || h.isRunning(UpdateWorkTask) || h.isRunning(DispatchWorkTask);

      return h.section
        .attr("aria-label", "Task Details")
        .class("task-view")
        .children(
          h.header.class("chat-header").children(
            h.div.class("chat-header-row").children(
              h.div
                .class("row-gap")
                .children(
                  h.strong.class("chat-title").children(workTask.title),
                  h.span.class(statusMeta.cls).children(statusMeta.label),
                  workTask.source._tag !== "Local" &&
                    h.span.class("pill").children(sourceBadgeLabel(workTask.source)),
                ),
              h.div.class("row-gap").children(
                h.select
                  .attr("aria-label", "Status")
                  .class("status-select")
                  .disabled(statusBusy)
                  .value(workTask.status)
                  .on("change", ({ value }) =>
                    Option.match(decodeWorkTaskStatus(value), {
                      onNone: () => undefined,
                      onSome: (status) =>
                        ControlPlaneMessage.RequestedWorkTaskStatus({
                          workTaskId: workTask.id,
                          status,
                        }),
                    }),
                  )
                  .children(
                    ...WorkTaskStatus.literals.map((status) =>
                      h.option
                        .key(status)
                        .attr("value", status)
                        .children(workTaskStatusMeta(status).label),
                    ),
                  ),
                (workTask.status === "done" || workTask.status === "blocked") &&
                  Button(h)
                    .class("btn btn-sm")
                    .disabled(statusBusy)
                    .on(
                      "click",
                      ControlPlaneMessage.RequestedWorkTaskStatus({
                        workTaskId: workTask.id,
                        status: "todo",
                      }),
                    )
                    .children("Reopen"),
                Predicate.isNotUndefined(activeRun) &&
                  Button(h)
                    .class("btn-link")
                    .on("click", ControlPlaneMessage.OpenedTask({ taskId: activeRun.id }))
                    .children(`Run ${activeRun.id} active →`),
                Predicate.isNotUndefined(assigneeId)
                  ? h.span.class("assignee-chip").children(
                      clankerAvatar(h, {
                        seed: avatarSeedOf(assigneeId),
                        gear: gearOf(assigneeId),
                        size: "sm",
                      }),
                      botById.get(assigneeId)?.name ?? assigneeId,
                    )
                  : h.span.class("muted-text").children("Unassigned"),
              ),
            ),
          ),
          workTask.status === "in_review" &&
            h.div
              .attr("role", "group")
              .attr("aria-label", "Review actions")
              .class("review-bar")
              .children(
                Button(h)
                  .class("btn btn-primary")
                  .disabled(statusBusy)
                  .on(
                    "click",
                    ControlPlaneMessage.RequestedWorkTaskStatus({
                      workTaskId: workTask.id,
                      status: "done",
                    }),
                  )
                  .children("Accept"),
                Predicate.isNotUndefined(assigneeId) &&
                  h.form
                    .attr("aria-label", "Send back")
                    .class("send-back-form")
                    .on(
                      "submit",
                      ControlPlaneMessage.SubmittedSendBack({ workTaskId: workTask.id }),
                    )
                    .children(
                      h.input
                        .attr("aria-label", "Send back comment")
                        .attr("placeholder", "Comment for the bot (required to send back)")
                        .class("send-back-input")
                        .disabled(statusBusy)
                        .value(model.sendBackComment)
                        .on("input", ({ value }) =>
                          ControlPlaneMessage.ChangedSendBackComment({ value }),
                        ),
                      h.button
                        .attr("type", "submit")
                        .class("btn")
                        .disabled(statusBusy || model.sendBackComment.trim().length === 0)
                        .children("Send back"),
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
                      : "No report yet. The bot's final answer is saved here when it finishes.",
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
              Button(h)
                .class("btn")
                .on("click", ControlPlaneMessage.ClosedNewWorkTaskForm())
                .children("Cancel"),
            ),
        );
    };

    const firstApproval = allApprovals[0];
    /** The bar is global, so with several projects say which one is asking. */
    const approverLabel = (approval: PendingRequest): string =>
      Match.type<PendingRequest["owner"]>().pipe(
        Match.tagsExhaustive({
          Bot: ({ botId }) => {
            const bot = botById.get(botId);
            const name = bot?.name ?? botId;
            const project = Predicate.isNotUndefined(bot)
              ? projectById.get(bot.projectId)
              : undefined;
            return model.projects.length > 1 && Predicate.isNotUndefined(project)
              ? `${name} in ${project.name}`
              : name;
          },
          OneOff: ({ chatSessionId }) => {
            const session = sessionById.get(chatSessionId);
            const name =
              Predicate.isNotUndefined(session) && session.owner._tag === "OneOff"
                ? session.owner.title
                : chatSessionId;
            const project = Predicate.isNotUndefined(session)
              ? projectById.get(session.projectId)
              : undefined;
            return model.projects.length > 1 && Predicate.isNotUndefined(project)
              ? `${name} in ${project.name}`
              : name;
          },
        }),
      )(approval.owner);

    const renderForkButton = (availability: ForkAvailability) =>
      Match.value(availability).pipe(
        Match.tagsExhaustive({
          Ready: ({ chatSessionId }) =>
            Button(h)
              .class("btn btn-sm")
              .attr(
                "title",
                "Fork into a new one-off chat (both conversations share the same project files)",
              )
              .on("click", ControlPlaneMessage.RequestedForkSession({ chatSessionId }))
              .children("Fork"),
          Unavailable: ({ reason }) =>
            Button(h)
              .class("btn btn-sm")
              .disabled(true)
              .attr("title", reason)
              .attr("aria-description", reason)
              .children("Fork"),
        }),
      );

    const renderForkBanner = (origin: ForkOrigin) => {
      const sourceLabel = Match.value(origin).pipe(
        Match.tagsExhaustive({
          Bot: ({ sourceBotId, sourceName }) =>
            botById.has(sourceBotId)
              ? Button(h)
                  .class("btn-link fork-source-link")
                  .on("click", ControlPlaneMessage.SelectedBot({ botId: sourceBotId }))
                  .children(sourceName)
              : h.strong.children(sourceName),
          OneOff: ({ sourceSessionId, sourceName }) => {
            const src = sessionById.get(sourceSessionId);
            return Predicate.isNotUndefined(src) && !src.archived && src.owner._tag === "OneOff"
              ? Button(h)
                  .class("btn-link fork-source-link")
                  .on(
                    "click",
                    ControlPlaneMessage.SelectedChatSession({ chatSessionId: sourceSessionId }),
                  )
                  .children(sourceName)
              : h.strong.children(sourceName);
          },
        }),
      );
      return h.div
        .class("fork-banner")
        .attr("role", "note")
        .children(
          h.span.children("Forked from ", sourceLabel, "."),
          h.span.class("muted-text").children("Both conversations share the same project files."),
        );
    };

    const isForking = h.isRunning(ForkChatSession);
    const inheritedTurns = visibleTurns.filter((t) => Predicate.isNotUndefined(t.inheritedFrom));
    const ownTurns = visibleTurns.filter((t) => Predicate.isUndefined(t.inheritedFrom));

    return h.div.class("app-root").children(
      Predicate.isNotUndefined(firstApproval) &&
        renderNeedsYouBanner(
          h,
          firstApproval,
          allApprovals.length,
          approverLabel(firstApproval),
          isResolvingApproval,
        ),
      model.workspaceArea !== "usage" &&
        (() => {
          const top = usageWarnings[0];
          if (Predicate.isUndefined(top)) return false as const;
          const who = top.harness === "claude" ? "Claude" : "Antigravity";
          const pct = Math.round(top.window.usedPercent);
          const resetPart = Predicate.isNotUndefined(top.window.resetsAt)
            ? ` · resets ${formatResetTime(top.window.resetsAt)}`
            : "";
          const morePart = usageWarnings.length > 1 ? ` (+${usageWarnings.length - 1} more)` : "";
          const summary = top.window.limitHit
            ? `${who} ${top.window.label} limit reached${resetPart}${morePart}`
            : `${who} ${top.window.label} at ${pct}%${resetPart}${morePart}`;
          return h.div
            .attr("role", "status")
            .attr("aria-label", "Usage limit warning")
            .class(top.window.limitHit ? "usage-warn-bar usage-warn-bar-danger" : "usage-warn-bar")
            .children(
              h.span.class("usage-warn-text").children(summary),
              Button(h)
                .class("btn btn-sm")
                .on("click", ControlPlaneMessage.SelectedUsageView())
                .children("Usage & limits"),
            );
        })(),
      h.main.class("shell").children(
        renderProjectRail(),
        model.workspaceArea === "routines"
          ? renderRoutines()
          : h.aside
              .attr("aria-label", model.workspaceArea === "usage" ? "Usage & limits" : "Project")
              .class("sidebar")
              .children(
                model.workspaceArea === "usage"
                  ? renderUsageSidebar()
                  : model.addingProject
                    ? NewProjectForm(h, {
                        props: { creating: h.isRunning(RegisterProject) },
                        onEmit: {
                          Submitted: ({ project }) =>
                            ControlPlaneMessage.SubmittedNewProject({ project }),
                          Cancelled: () => ControlPlaneMessage.ToggledNewProjectForm(),
                          Reported: reported,
                        },
                      })
                    : Predicate.isNotUndefined(selectedProject)
                      ? renderProjectSidebar(selectedProject)
                      : h.div
                          .class("empty-chat")
                          .children(
                            h.img
                              .class("mascot")
                              .attrs({ src: "/assets/clanker-mascot.svg", alt: "" }),
                            h.p.children("No projects yet. Pick a folder to start one."),
                            Button(h)
                              .class("btn btn-primary")
                              .on("click", ControlPlaneMessage.ToggledNewProjectForm())
                              .children("New project"),
                          ),
              ),
        model.workspaceArea === "routines"
          ? null
          : model.workspaceArea === "usage"
            ? renderUsageMainView()
            : model.sidebarTab === "tasks"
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
                          h.img
                            .class("mascot")
                            .attrs({ src: "/assets/clanker-mascot.svg", alt: "" }),
                          "Create a task with + Task and hand it to a bot. Review its report here, accept it, or send it back with a comment. Select a task in the sidebar to inspect it.",
                        ),
                    )
              : h.section
                  .attr("aria-label", "Tasks")
                  .class("chat")
                  .children(
                    h.header.class("chat-header").children(
                      Predicate.isNotUndefined(selectedChatSession)
                        ? h.div.class("chat-header-row").children(
                            h.div.class("row-gap").children(
                              h.strong
                                .class("chat-title")
                                .children(
                                  selectedChatSession.owner._tag === "OneOff"
                                    ? selectedChatSession.owner.title
                                    : selectedChatSession.id,
                                ),
                              h.span.class("chip").children("one-off"),
                              Predicate.isNotUndefined(selectedChatSession.forkedFrom) &&
                                h.span.class("chip chip-fork").children("fork"),
                              h.span
                                .class("chip")
                                .attr(
                                  "title",
                                  `${SUBSCRIPTION_LABELS[harnessIdOfTarget(selectedChatSession.target)]} · ${displayNameForTarget(model.harnessCatalog, selectedChatSession.target)}`,
                                )
                                .children(selectedChatSession.target.model),
                              renderThinkingChip(selectedChatSession.target),
                              isSavedModelMissing(
                                model.harnessCatalog,
                                selectedChatSession.target,
                              ) &&
                                h.span
                                  .class("badge badge-warn")
                                  .children("Model no longer offered"),
                              h.span
                                .class(sessionStatus(selectedChatSession.id).badgeClass)
                                .children(sessionStatus(selectedChatSession.id).badgeText),
                            ),
                            h.div.class("row-gap").children(
                              renderContextMeter(selectedChatSession.contextUsage),
                              renderForkButton(
                                oneOffForkAvailability(selectedChatSession, model.tasks, isForking),
                              ),
                              ...renderItemButtons(
                                EditedChatSession.make({ chatSessionId: selectedChatSession.id }),
                                selectedChatSession.owner._tag === "OneOff"
                                  ? selectedChatSession.owner.title
                                  : selectedChatSession.id,
                              ),
                              Button(h)
                                .class("btn btn-sm")
                                .disabled(h.isRunning(ArchiveChatSession))
                                .on(
                                  "click",
                                  ControlPlaneMessage.RequestedArchiveSession({
                                    chatSessionId: selectedChatSession.id,
                                  }),
                                )
                                .children("Close chat"),
                            ),
                          )
                        : Predicate.isNotUndefined(selectedBot)
                          ? h.div.class("chat-header-row").children(
                              h.div.class("row-gap").children(
                                clankerAvatar(h, {
                                  seed: avatarSeedOf(selectedBot.id),
                                  gear: gearOf(selectedBot.id),
                                  mood: selectedBotMood,
                                  size: "lg",
                                }),
                                h.strong.class("chat-title").children(selectedBot.name),
                                h.span
                                  .class(botStatus(selectedBot.id).badgeClass)
                                  .children(botStatus(selectedBot.id).badgeText),
                                h.span
                                  .class("chip")
                                  .attr(
                                    "title",
                                    `${SUBSCRIPTION_LABELS[harnessIdOfTarget(selectedBot.target)]} · ${displayNameForTarget(model.harnessCatalog, selectedBot.target)}`,
                                  )
                                  .children(selectedBot.target.model),
                                renderThinkingChip(selectedBot.target),
                                isSavedModelMissing(model.harnessCatalog, selectedBot.target) &&
                                  h.span
                                    .class("badge badge-warn")
                                    .children("Model no longer offered"),
                              ),
                              h.div.class("row-gap").children(
                                renderContextMeter(botConversation?.contextUsage),
                                renderForkButton(
                                  botForkAvailability(
                                    selectedBot,
                                    botConversation,
                                    model.tasks,
                                    isForking,
                                  ),
                                ),
                                openBotSessions.length > 0 &&
                                  Button(h)
                                    .class("btn btn-sm")
                                    .disabled(h.isRunning(ResetBotSession))
                                    .on(
                                      "click",
                                      ControlPlaneMessage.RequestedResetBotSession({
                                        botId: selectedBot.id,
                                      }),
                                    )
                                    .children("Reset session"),
                                ...renderItemButtons(
                                  EditedBot.make({ botId: selectedBot.id }),
                                  selectedBot.name,
                                ),
                              ),
                            )
                          : h.div
                              .class("chat-header-row")
                              .children(
                                h.span
                                  .class("muted-text")
                                  .children("Select a bot or start a one-off chat"),
                              ),
                      Predicate.isNotUndefined(selectedChatSession?.forkedFrom) &&
                        renderForkBanner(selectedChatSession.forkedFrom),
                      Predicate.isNotUndefined(selectedChatSession)
                        ? renderItemEditPanel(
                            selectedChatSession.owner._tag === "OneOff"
                              ? selectedChatSession.owner.title
                              : selectedChatSession.id,
                            selectedChatSession.target,
                          )
                        : Predicate.isNotUndefined(selectedBot) &&
                            renderItemEditPanel(selectedBot.name, selectedBot.target),
                    ),
                    // Scrolls from the bottom (see .messages). Keyed so each conversation opens on
                    // its latest turn instead of inheriting the last one's scroll position.
                    h.div
                      .key(selectedChatSession?.id ?? selectedBot?.id ?? "none")
                      .class("messages")
                      .children(
                        h.div.class("messages-inner").children(
                          visibleTurns.length === 0 &&
                            h.div.class("empty-chat").children(
                              Predicate.isNotUndefined(selectedBot)
                                ? clankerAvatar(h, {
                                    seed: avatarSeedOf(selectedBot.id),
                                    gear: gearOf(selectedBot.id),
                                    mood: selectedBotMood,
                                    size: "xl",
                                  })
                                : h.img
                                    .class("mascot")
                                    .attrs({ src: "/assets/clanker-mascot.svg", alt: "" }),
                              h.p.children(
                                Predicate.isNotUndefined(selectedChatSession)
                                  ? Predicate.isNotUndefined(selectedChatSession.forkedFrom)
                                    ? `Forked from ${selectedChatSession.forkedFrom.sourceName}. Both conversations share the same project files.`
                                    : "One-off session ready. Send a prompt — it stays separate from your bots' context."
                                  : Predicate.isNotUndefined(selectedBot)
                                    ? `${selectedBot.name} is warmed up and slightly rattling. Give it something to do.`
                                    : "No clanker selected. Click + New in the sidebar to add a bot or start a chat.",
                              ),
                            ),
                          ...inheritedTurns.map(renderSessionTurn),
                          Predicate.isNotUndefined(selectedChatSession?.forkedFrom) &&
                            inheritedTurns.length > 0 &&
                            h.div
                              .class("fork-divider")
                              .attr("role", "separator")
                              .attr(
                                "aria-label",
                                `Forked from ${selectedChatSession.forkedFrom.sourceName}`,
                              )
                              .children(
                                h.span.children(
                                  `Earlier turns from ${selectedChatSession.forkedFrom.sourceName} · New messages below stay in this fork`,
                                ),
                              ),
                          ...ownTurns.map(renderSessionTurn),
                        ),
                      ),
                    Predicate.isNotNull(model.error) &&
                      h.p.attr("role", "alert").class("error-banner").children(model.error),
                    Composer(h, {
                      // A fresh one per chat: a menu left open doesn't follow you to the next.
                      key: selectedChatSession?.id ?? selectedBot?.id ?? "none",
                      props: {
                        prompt: model.prompt,
                        placeholder: Predicate.isNotUndefined(selectedChatSession)
                          ? `Message ${selectedChatSession.owner._tag === "OneOff" ? selectedChatSession.owner.title : selectedChatSession.id}...`
                          : Predicate.isNotUndefined(selectedBot)
                            ? `Message ${selectedBot.name}...`
                            : "Select a bot or chat to send a message...",
                        target: composerTarget,
                        sending: h.isRunning(DelegateTask) || h.isRunning(SendToChatSession),
                      },
                      onEmit: {
                        Changed: ({ prompt }) => ControlPlaneMessage.ChangedPrompt({ prompt }),
                        Submitted: () => ControlPlaneMessage.SubmittedPrompt(),
                      },
                    }),
                  ),
      ),
      renderJiraDialog(),
      renderCreateDialog(),
      renderRolesDialog(),
    );
  },
});
