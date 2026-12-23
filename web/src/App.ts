import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type {
  BotRecord,
  BotWireEvent,
  ExternalClaudeSession,
  HarnessId,
  HarnessStatus,
  PermissionMode,
} from "../../src/shared/types.ts";
import {
  createBotApi,
  deleteBotApi,
  eventSourceStream,
  importBundleApi,
  importClaudeSessionApi,
  listClaudeSessionsApi,
  resetBotApi,
  resolveApprovalApi,
  sendMessageApi,
  stopBotApi,
  updateBotApi,
} from "./api.ts";
import { AVATAR_CHOICES, resolveAvatarSrc } from "./avatars.ts";
import { Office3DMount } from "./office3d.ts";

const MODEL_OPTIONS: ReadonlyArray<{
  readonly key: string;
  readonly harness: HarnessId;
  readonly model: string;
  readonly label: string;
}> = [
  {
    key: "claude:claude-haiku-5-5",
    harness: "claude",
    model: "claude-haiku-5-5",
    label: "Claude Haiku 4.5",
  },
  {
    key: "claude:claude-sonnet-4-6",
    harness: "claude",
    model: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
  },
  {
    key: "claude:claude-opus-5-6",
    harness: "claude",
    model: "claude-opus-5-6",
    label: "Claude Opus",
  },
  {
    key: "gemini:gemini-4-neon",
    harness: "gemini",
    model: "gemini-4-neon",
    label: "Gemini 4 Neon (agy)",
  },
  {
    key: "gemini:gemini-4-carbon",
    harness: "gemini",
    model: "gemini-4-carbon",
    label: "Gemini 4 Carbon (agy)",
  },
];

const SendOutcome = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true) }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);

const CreateOutcome = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), botId: Schema.String }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);

const SessionsOutcome = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), sessions: Schema.Array(Schema.Any) }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);

class SendMessageCmd extends Command.Service<SendMessageCmd>()("bots/SendMessage", {
  args: Schema.Struct({ botId: Schema.String, message: Schema.String }),
  success: SendOutcome,
}) {}

class StopBotCmd extends Command.Service<StopBotCmd>()("bots/StopBot", {
  args: Schema.Struct({ botId: Schema.String }),
  success: Schema.Void,
}) {}

class ResetBotCmd extends Command.Service<ResetBotCmd>()("bots/ResetBot", {
  args: Schema.Struct({ botId: Schema.String }),
  success: Schema.Void,
}) {}

class DeleteBotCmd extends Command.Service<DeleteBotCmd>()("bots/DeleteBot", {
  args: Schema.Struct({ botId: Schema.String }),
  success: Schema.Void,
}) {}

class UpdateBotModelCmd extends Command.Service<UpdateBotModelCmd>()("bots/UpdateModel", {
  args: Schema.Struct({
    botId: Schema.String,
    harness: Schema.Literals(["claude", "gemini"]),
    model: Schema.String,
  }),
  success: Schema.Void,
}) {}

class UpdateBotModeCmd extends Command.Service<UpdateBotModeCmd>()("bots/UpdateMode", {
  args: Schema.Struct({
    botId: Schema.String,
    mode: Schema.Literals(["plan", "default"]),
  }),
  success: Schema.Void,
}) {}

class ResolveApprovalCmd extends Command.Service<ResolveApprovalCmd>()("bots/ResolveApproval", {
  args: Schema.Struct({
    botId: Schema.String,
    approvalId: Schema.String,
    decision: Schema.Literals(["allow", "deny"]),
  }),
  success: Schema.Void,
}) {}

class CreateBotCmd extends Command.Service<CreateBotCmd>()("bots/CreateBot", {
  args: Schema.Struct({
    project: Schema.String,
    name: Schema.String,
    role: Schema.String,
    systemPrompt: Schema.String,
    avatar: Schema.String,
    accentColor: Schema.String,
    harness: Schema.Literals(["claude", "gemini"]),
    model: Schema.String,
    cwd: Schema.String,
  }),
  success: CreateOutcome,
}) {}

class LoadClaudeSessionsCmd extends Command.Service<LoadClaudeSessionsCmd>()(
  "bots/LoadClaudeSessions",
  {
    args: Schema.Struct({}),
    success: SessionsOutcome,
  },
) {}

class ImportClaudeSessionCmd extends Command.Service<ImportClaudeSessionCmd>()(
  "bots/ImportClaudeSession",
  {
    args: Schema.Struct({
      sessionId: Schema.String,
      cwd: Schema.String,
      name: Schema.String,
      targetHarness: Schema.Literals(["claude", "gemini"]),
    }),
    success: CreateOutcome,
  },
) {}

class ImportBundleCmd extends Command.Service<ImportBundleCmd>()("bots/ImportBundle", {
  args: Schema.Struct({ jsonText: Schema.String }),
  success: CreateOutcome,
}) {}

export const CommandsLayer = Layer.mergeAll(
  SendMessageCmd.toLayer((args) =>
    Effect.tryPromise({
      try: async () => {
        await sendMessageApi(args.botId, args.message);
        return { ok: true as const };
      },
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    }).pipe(Effect.catch((error) => Effect.succeed({ ok: false as const, error }))),
  ),
  StopBotCmd.toLayer((args) => Effect.promise(() => stopBotApi(args.botId))),
  ResetBotCmd.toLayer((args) => Effect.promise(() => resetBotApi(args.botId))),
  DeleteBotCmd.toLayer((args) => Effect.promise(() => deleteBotApi(args.botId))),
  UpdateBotModelCmd.toLayer((args) =>
    Effect.promise(() =>
      updateBotApi(args.botId, { harness: args.harness, model: args.model }).then(() => undefined),
    ),
  ),
  UpdateBotModeCmd.toLayer((args) =>
    Effect.promise(() => updateBotApi(args.botId, { mode: args.mode }).then(() => undefined)),
  ),
  ResolveApprovalCmd.toLayer((args) =>
    Effect.promise(() => resolveApprovalApi(args.botId, args.approvalId, args.decision)),
  ),
  CreateBotCmd.toLayer((args) =>
    Effect.tryPromise({
      try: async () => {
        const bot = await createBotApi({
          ...(args.project.trim() ? { project: args.project.trim() } : {}),
          name: args.name,
          role: args.role,
          ...(args.systemPrompt.trim() ? { systemPrompt: args.systemPrompt.trim() } : {}),
          avatar: args.avatar,
          accentColor: args.accentColor,
          harness: args.harness,
          model: args.model,
          ...(args.cwd.trim() ? { cwd: args.cwd.trim() } : {}),
        });
        return { ok: true as const, botId: bot.id };
      },
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    }).pipe(Effect.catch((error) => Effect.succeed({ ok: false as const, error }))),
  ),
  LoadClaudeSessionsCmd.toLayer(() =>
    Effect.tryPromise({
      try: async () => {
        const sessions = await listClaudeSessionsApi();
        return { ok: true as const, sessions: [...sessions] };
      },
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    }).pipe(Effect.catch((error) => Effect.succeed({ ok: false as const, error }))),
  ),
  ImportClaudeSessionCmd.toLayer((args) =>
    Effect.tryPromise({
      try: async () => {
        const bot = await importClaudeSessionApi(args);
        return { ok: true as const, botId: bot.id };
      },
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    }).pipe(Effect.catch((error) => Effect.succeed({ ok: false as const, error }))),
  ),
  ImportBundleCmd.toLayer((args) =>
    Effect.tryPromise({
      try: async () => {
        const bot = await importBundleApi(args.jsonText);
        return { ok: true as const, botId: bot.id };
      },
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    }).pipe(Effect.catch((error) => Effect.succeed({ ok: false as const, error }))),
  ),
);

interface AppModel {
  readonly bots: ReadonlyArray<BotRecord>;
  readonly harnesses: ReadonlyArray<HarnessStatus>;
  readonly selectedBotId: string | null;
  readonly viewMode: "office" | "chat";
  readonly officeMode: "3d" | "2d";
  readonly drawerOpen: boolean;
  readonly search: string;
  readonly draft: string;
  readonly error: string | null;
  readonly showNewModal: boolean;
  readonly newProject: string;
  readonly newName: string;
  readonly newRole: string;
  readonly newSystemPrompt: string;
  readonly newAvatar: string;
  readonly newAccent: string;
  readonly newHarness: HarnessId;
  readonly newModel: string;
  readonly newCwd: string;
  readonly showImportModal: boolean;
  readonly importTab: "claude" | "bundle";
  readonly importTargetHarness: HarnessId;
  readonly externalSessions: ReadonlyArray<ExternalClaudeSession>;
  readonly bundleDraft: string;
  readonly showExportModal: boolean;
}

const Msg = UiSchema.TaggedEnum({
  WireEvent: { event: Schema.Unknown },
  SetViewMode: { mode: Schema.Literals(["office", "chat"]) },
  SetOfficeMode: { mode: Schema.Literals(["3d", "2d"]) },
  SelectBot: { botId: Schema.String },
  CloseDrawer: {},
  SetSearch: { search: Schema.String },
  SetDraft: { draft: Schema.String },
  Send: {},
  Stop: {},
  Reset: {},
  Delete: {},
  ChangeModel: { value: Schema.String },
  ChangeMode: { mode: Schema.Literals(["plan", "default"]) },
  ResolveApproval: {
    botId: Schema.String,
    approvalId: Schema.String,
    decision: Schema.Literals(["allow", "deny"]),
  },
  CommandFailed: { error: Schema.String },
  OpenNewModal: {},
  CloseNewModal: {},
  SetNewField: { field: Schema.String, value: Schema.String },
  SubmitNewBot: {},
  BotCreated: { botId: Schema.String },
  OpenImportModal: {},
  CloseImportModal: {},
  SetImportTab: { tab: Schema.Literals(["claude", "bundle"]) },
  SetImportTargetHarness: { harness: Schema.Literals(["claude", "gemini"]) },
  SetBundleDraft: { text: Schema.String },
  ClaudeSessionsLoaded: { sessions: Schema.Array(Schema.Any) },
  ImportClaudeSession: { sessionId: Schema.String, cwd: Schema.String, name: Schema.String },
  SubmitBundleImport: {},
  OpenExportModal: {},
  CloseExportModal: {},
});

function upsertBot(bots: ReadonlyArray<BotRecord>, bot: BotRecord): ReadonlyArray<BotRecord> {
  const idx = bots.findIndex((b) => b.id === bot.id);
  if (idx === -1) return [bot, ...bots];
  return bots.map((b, i) => (i === idx ? bot : b));
}

function appendDelta(
  bots: ReadonlyArray<BotRecord>,
  botId: string,
  messageId: string,
  text: string,
): ReadonlyArray<BotRecord> {
  return bots.map((b) => {
    if (b.id !== botId) return b;
    return {
      ...b,
      messages: b.messages.map((m) => (m.id === messageId ? { ...m, text: m.text + text } : m)),
    };
  });
}

function groupByProject(
  bots: ReadonlyArray<BotRecord>,
): ReadonlyArray<{ readonly project: string; readonly bots: ReadonlyArray<BotRecord> }> {
  const groups = new Map<string, BotRecord[]>();
  for (const bot of bots) {
    const key = bot.project || "clankerscode";
    const list = groups.get(key);
    if (list) list.push(bot);
    else groups.set(key, [bot]);
  }
  return Array.from(groups.entries()).map(([project, list]) => ({ project, bots: list }));
}

function statusBubbleText(bot: BotRecord): string {
  switch (bot.status) {
    case "running":
      return "Typing furiously...";
    case "waiting_approval":
      return "Needs manager sign-off!";
    case "error":
      return "Desk on fire!";
    case "idle":
      return bot.messages.length > 0 ? "Idle · ready" : "Idle · awaiting task";
  }
}

function relativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

export const App = Html.component({
  name: "ClankersOfficeApp",
  model: Schema.Any as Schema.Codec<AppModel, AppModel, never, never>,
  message: Msg,
}).make({
  init: ($) =>
    $.set({
      bots: [],
      harnesses: [],
      selectedBotId: null,
      viewMode: "office",
      officeMode: "3d",
      drawerOpen: false,
      search: "",
      draft: "",
      error: null,
      showNewModal: false,
      newProject: "clankerscode",
      newName: "",
      newRole: "",
      newSystemPrompt: "",
      newAvatar: "tin_clanker",
      newAccent: "#3b82f6",
      newHarness: "claude",
      newModel: "claude-haiku-5-5",
      newCwd: "",
      showImportModal: false,
      importTab: "claude",
      importTargetHarness: "claude",
      externalSessions: [],
      bundleDraft: "",
      showExportModal: false,
    }),
  subscriptions: () => [
    Subscription.make(
      "sse",
      eventSourceStream().pipe(Stream.map((event) => Msg.WireEvent({ event }))),
    ),
  ],
  update: ($, message) =>
    Msg.match(message, {
      WireEvent: ({ event }) => {
        const wire = event as BotWireEvent;
        if (wire.type === "snapshot") {
          return $.set({
            ...$.model,
            bots: wire.bots,
            harnesses: wire.harnesses,
            selectedBotId: $.model.selectedBotId ?? wire.bots[0]?.id ?? null,
          });
        }
        if (wire.type === "bot.updated") {
          return $.set({
            ...$.model,
            bots: upsertBot($.model.bots, wire.bot),
            selectedBotId: $.model.selectedBotId ?? wire.bot.id,
          });
        }
        if (wire.type === "bot.deleted") {
          const remaining = $.model.bots.filter((b) => b.id !== wire.botId);
          return $.set({
            ...$.model,
            bots: remaining,
            selectedBotId:
              $.model.selectedBotId === wire.botId
                ? (remaining[0]?.id ?? null)
                : $.model.selectedBotId,
          });
        }
        if (wire.type === "bot.delta") {
          return $.set({
            ...$.model,
            bots: appendDelta($.model.bots, wire.botId, wire.messageId, wire.text),
          });
        }
        return $.model;
      },
      SetViewMode: ({ mode }) => $.set({ ...$.model, viewMode: mode }),
      SetOfficeMode: ({ mode }) => $.set({ ...$.model, officeMode: mode }),
      SelectBot: ({ botId }) =>
        $.set({ ...$.model, selectedBotId: botId, drawerOpen: true, error: null }),
      CloseDrawer: () => $.set({ ...$.model, drawerOpen: false }),
      SetSearch: ({ search }) => $.set({ ...$.model, search }),
      SetDraft: ({ draft }) => $.set({ ...$.model, draft }),
      CommandFailed: ({ error }) => $.set({ ...$.model, error }),
      Send: () => {
        const text = $.model.draft.trim();
        const botId = $.model.selectedBotId;
        if (!text || !botId) return $.model;
        return $.set({ ...$.model, draft: "", error: null }).run(
          SendMessageCmd.make({ botId, message: text }).pipe(
            Command.map((res) =>
              res.ok ? Msg.SetDraft({ draft: "" }) : Msg.CommandFailed({ error: res.error }),
            ),
          ),
        );
      },
      Stop: () => {
        if (!$.model.selectedBotId) return $.model;
        return $.run(StopBotCmd.make({ botId: $.model.selectedBotId }).pipe(Command.asNoop));
      },
      Reset: () => {
        if (!$.model.selectedBotId) return $.model;
        return $.run(ResetBotCmd.make({ botId: $.model.selectedBotId }).pipe(Command.asNoop));
      },
      Delete: () => {
        if (!$.model.selectedBotId) return $.model;
        return $.set({ ...$.model, drawerOpen: false }).run(
          DeleteBotCmd.make({ botId: $.model.selectedBotId }).pipe(Command.asNoop),
        );
      },
      ChangeModel: ({ value }) => {
        const botId = $.model.selectedBotId;
        const opt = MODEL_OPTIONS.find((o) => o.key === value);
        if (!botId || !opt) return $.model;
        return $.run(
          UpdateBotModelCmd.make({ botId, harness: opt.harness, model: opt.model }).pipe(
            Command.asNoop,
          ),
        );
      },
      ChangeMode: ({ mode }) => {
        const botId = $.model.selectedBotId;
        if (!botId) return $.model;
        return $.run(UpdateBotModeCmd.make({ botId, mode }).pipe(Command.asNoop));
      },
      ResolveApproval: ({ botId, approvalId, decision }) =>
        $.run(ResolveApprovalCmd.make({ botId, approvalId, decision }).pipe(Command.asNoop)),
      OpenNewModal: () => $.set({ ...$.model, showNewModal: true, error: null }),
      CloseNewModal: () => $.set({ ...$.model, showNewModal: false }),
      SetNewField: ({ field, value }) => {
        if (field === "harness") {
          const h = value as HarnessId;
          return $.set({
            ...$.model,
            newHarness: h,
            newModel: h === "claude" ? "claude-haiku-5-5" : "gemini-4-neon",
          });
        }
        if (field === "avatar") {
          const choice = AVATAR_CHOICES.find((a) => a.id === value);
          return $.set({
            ...$.model,
            newAvatar: value,
            newAccent: choice?.accent ?? $.model.newAccent,
          });
        }
        const keyMap: Record<string, keyof AppModel> = {
          project: "newProject",
          name: "newName",
          role: "newRole",
          systemPrompt: "newSystemPrompt",
          model: "newModel",
          cwd: "newCwd",
        };
        const target = keyMap[field];
        if (!target) return $.model;
        return $.set({ ...$.model, [target]: value });
      },
      SubmitNewBot: () => {
        if (!$.model.newName.trim() || !$.model.newRole.trim()) return $.model;
        return $.set({ ...$.model, showNewModal: false }).run(
          CreateBotCmd.make({
            project: $.model.newProject,
            name: $.model.newName,
            role: $.model.newRole,
            systemPrompt: $.model.newSystemPrompt,
            avatar: $.model.newAvatar,
            accentColor: $.model.newAccent,
            harness: $.model.newHarness,
            model: $.model.newModel,
            cwd: $.model.newCwd,
          }).pipe(
            Command.map((res) =>
              res.ok
                ? Msg.BotCreated({ botId: res.botId })
                : Msg.CommandFailed({ error: res.error }),
            ),
          ),
        );
      },
      BotCreated: ({ botId }) =>
        $.set({
          ...$.model,
          selectedBotId: botId,
          drawerOpen: true,
          showImportModal: false,
          newName: "",
          newRole: "",
          newSystemPrompt: "",
          newCwd: "",
          bundleDraft: "",
        }),
      OpenImportModal: () =>
        $.set({ ...$.model, showImportModal: true, error: null }).run(
          LoadClaudeSessionsCmd.make({}).pipe(
            Command.map((res) =>
              res.ok
                ? Msg.ClaudeSessionsLoaded({ sessions: res.sessions })
                : Msg.CommandFailed({ error: res.error }),
            ),
          ),
        ),
      CloseImportModal: () => $.set({ ...$.model, showImportModal: false }),
      SetImportTab: ({ tab }) => $.set({ ...$.model, importTab: tab }),
      SetImportTargetHarness: ({ harness }) => $.set({ ...$.model, importTargetHarness: harness }),
      SetBundleDraft: ({ text }) => $.set({ ...$.model, bundleDraft: text }),
      ClaudeSessionsLoaded: ({ sessions }) =>
        $.set({ ...$.model, externalSessions: sessions as ReadonlyArray<ExternalClaudeSession> }),
      ImportClaudeSession: ({ sessionId, cwd, name }) =>
        $.set({ ...$.model, showImportModal: false }).run(
          ImportClaudeSessionCmd.make({
            sessionId,
            cwd,
            name,
            targetHarness: $.model.importTargetHarness,
          }).pipe(
            Command.map((res) =>
              res.ok
                ? Msg.BotCreated({ botId: res.botId })
                : Msg.CommandFailed({ error: res.error }),
            ),
          ),
        ),
      SubmitBundleImport: () => {
        const jsonText = $.model.bundleDraft.trim();
        if (!jsonText) return $.model;
        return $.set({ ...$.model, showImportModal: false }).run(
          ImportBundleCmd.make({ jsonText }).pipe(
            Command.map((res) =>
              res.ok
                ? Msg.BotCreated({ botId: res.botId })
                : Msg.CommandFailed({ error: res.error }),
            ),
          ),
        );
      },
      OpenExportModal: () => $.set({ ...$.model, showExportModal: true }),
      CloseExportModal: () => $.set({ ...$.model, showExportModal: false }),
    }),
  view: (h, model) => {
    const queryText = model.search.trim().toLowerCase();
    const visibleBots = queryText
      ? model.bots.filter(
          (b) =>
            b.name.toLowerCase().includes(queryText) ||
            b.role.toLowerCase().includes(queryText) ||
            b.project.toLowerCase().includes(queryText),
        )
      : model.bots;
    const grouped = groupByProject(visibleBots);
    const selected = model.bots.find((b) => b.id === model.selectedBotId) ?? null;
    const selectedModelKey = selected ? `${selected.harness}:${selected.model}` : "";
    const isBusy = selected?.status === "running" || selected?.status === "waiting_approval";

    const workingCount = model.bots.filter((b) => b.status === "running").length;
    const approvalCount = model.bots.filter((b) => b.status === "waiting_approval").length;
    const idleCount = model.bots.filter((b) => b.status === "idle").length;

    const renderChatPanel = (isDrawer: boolean) => {
      if (!selected) {
        return h.div
          .class("empty-chat")
          .children(
            h.h2("No employee selected"),
            h.p("Click any desk in the Office Room or pick a bot from the sidebar."),
          );
      }

      return h.div.class(isDrawer ? "chat-drawer" : "chat-pane").children(
        h.header
          .class("chat-header")
          .children(
            h.div
              .class("chat-title-group")
              .children(
                h.img
                  .class("avatar-img")
                  .attr("src", resolveAvatarSrc(selected.avatar))
                  .attr("alt", selected.name),
                h.div.children(
                  h.div.class("chat-bot-title").children(selected.name),
                  h.div
                    .class("chat-bot-role")
                    .children(
                      `${selected.project} · ${selected.role}${selected.sessionId ? ` · ${selected.sessionId.slice(0, 6)}` : ""}`,
                    ),
                ),
              ),
            h.div
              .class("header-actions")
              .children(
                h.button.class("ghost-btn").on("click", Msg.OpenExportModal()).children("Export"),
                h.button.class("ghost-btn").on("click", Msg.Reset()).children("Reset"),
                h.button.class("ghost-btn", "danger").on("click", Msg.Delete()).children("Delete"),
                isDrawer
                  ? h.button.class("ghost-btn").on("click", Msg.CloseDrawer()).children("✕")
                  : null,
              ),
          ),
        h.div.class("messages-scroll").children(
          model.error
            ? h.div
                .class("approval-card")
                .children(h.div.class("approval-title").children("Error"), h.span(model.error))
            : null,
          selected.error
            ? h.div
                .class("approval-card")
                .children(
                  h.div.class("approval-title").children("Turn Error"),
                  h.span(selected.error),
                )
            : null,
          selected.messages.length === 0
            ? h.div
                .class("empty-chat")
                .children(
                  h.img
                    .attr("style", "width: 56px; height: 56px; border-radius: 14px;")
                    .attr("src", resolveAvatarSrc(selected.avatar))
                    .attr("alt", selected.name),
                  h.h2(selected.name),
                  h.p(selected.systemPrompt),
                )
            : selected.messages.map((msg) =>
                msg.role === "user"
                  ? h.div
                      .key(msg.id)
                      .class("msg-user-wrap")
                      .children(h.div.class("msg-user-bubble").children(msg.text))
                  : h.div
                      .key(msg.id)
                      .class("msg-bot-wrap")
                      .children(
                        h.div
                          .class("msg-bot-header")
                          .children(
                            h.img
                              .attr("style", "width: 18px; height: 18px; border-radius: 5px;")
                              .attr("src", resolveAvatarSrc(selected.avatar))
                              .attr("alt", selected.name),
                            h.span(selected.name),
                          ),
                        msg.toolCalls.length > 0
                          ? h.div.class("tool-chips").children(
                              msg.toolCalls.map((tc) =>
                                h.span
                                  .key(tc.id)
                                  .class("tool-chip")
                                  .children(
                                    `${tc.status === "running" ? "⟳" : tc.status === "error" ? "✕" : "✓"} ${tc.name}`,
                                  ),
                              ),
                            )
                          : null,
                        h.div
                          .class("msg-bot-body")
                          .children(msg.text || (isBusy ? "Thinking..." : "")),
                        msg.costUsd !== undefined
                          ? h.div.class("msg-meta").children(`$${msg.costUsd.toFixed(4)}`)
                          : null,
                      ),
              ),
          selected.pendingApprovals.map((approval) =>
            h.div
              .key(approval.id)
              .class("approval-card")
              .children(
                h.div.class("approval-title").children(`Approval required: ${approval.toolName}`),
                h.span(approval.description),
                h.pre.class("approval-pre").children(JSON.stringify(approval.input, null, 2)),
                h.div.class("approval-actions").children(
                  h.button
                    .class("btn-allow")
                    .on(
                      "click",
                      Msg.ResolveApproval({
                        botId: selected.id,
                        approvalId: approval.id,
                        decision: "allow",
                      }),
                    )
                    .children("Allow"),
                  h.button
                    .class("btn-deny")
                    .on(
                      "click",
                      Msg.ResolveApproval({
                        botId: selected.id,
                        approvalId: approval.id,
                        decision: "deny",
                      }),
                    )
                    .children("Deny"),
                ),
              ),
          ),
        ),
        h.div.class("composer-outer").children(
          h.div.class("composer-card").children(
            h.textarea
              .class("composer-textarea")
              .attr("placeholder", `Assign a task to ${selected.name}...`)
              .prop("value", model.draft)
              .on("input", (ev) => Msg.SetDraft({ draft: ev.value }))
              .on("keydown", (ev) => (ev.key === "Enter" && !ev.shift ? Msg.Send() : undefined)),
            h.div.class("composer-bar").children(
              h.div.class("composer-selectors").children(
                h.select
                  .class("select-pill")
                  .prop("value", selectedModelKey)
                  .on("change", (ev) => Msg.ChangeModel({ value: ev.value }))
                  .children(
                    MODEL_OPTIONS.map((opt) =>
                      h.option.key(opt.key).attr("value", opt.key).children(opt.label),
                    ),
                  ),
                h.select
                  .class("select-pill")
                  .prop("value", selected.mode)
                  .on("change", (ev) => Msg.ChangeMode({ mode: ev.value as PermissionMode }))
                  .children(
                    h.option.attr("value", "plan").children("plan (read-only)"),
                    h.option.attr("value", "default").children("default (approvals)"),
                  ),
              ),
              isBusy
                ? h.button
                    .class("send-circle", "stop")
                    .attr("title", "Stop")
                    .on("click", Msg.Stop())
                    .children("■")
                : h.button
                    .class("send-circle")
                    .attr("title", "Send")
                    .on("click", Msg.Send())
                    .children("↑"),
            ),
          ),
        ),
      );
    };

    return h.div.class("shell").children(
      // Slim left icon rail
      h.nav.class("rail").children(
        h.button
          .class("rail-btn", model.viewMode === "office" && "active")
          .attr("title", "Office Room")
          .on("click", Msg.SetViewMode({ mode: "office" }))
          .children("RM"),
        h.button
          .class("rail-btn", model.viewMode === "chat" && "active")
          .attr("title", "1-on-1 Chat")
          .on("click", Msg.SetViewMode({ mode: "chat" }))
          .children("CH"),
        h.div.class("rail-spacer"),
        h.div.class("rail-user").attr("title", "Manager").children("M"),
      ),

      // Project-grouped Bots Sidebar
      h.aside.class("sidebar").children(
        h.div.class("search-wrap").children(
          h.input
            .class("search-input")
            .attr("placeholder", "Search bots or projects...")
            .prop("value", model.search)
            .on("input", (ev) => Msg.SetSearch({ search: ev.value })),
        ),
        h.div
          .class("section-header")
          .children(
            h.span("Projects & Bots"),
            h.div
              .attr("style", "display: flex; gap: 4px;")
              .children(
                h.button
                  .class("icon-btn")
                  .attr("title", "Import Conversation")
                  .on("click", Msg.OpenImportModal())
                  .children("⇩"),
                h.button
                  .class("icon-btn")
                  .attr("title", "Hire Bot")
                  .on("click", Msg.OpenNewModal())
                  .children("+"),
              ),
          ),
        h.div.class("bots-list").children(
          grouped.map((group) =>
            h.div
              .key(group.project)
              .class("project-group")
              .children(
                h.div
                  .class("project-group-label")
                  .children(h.span(group.project), h.span(String(group.bots.length))),
                group.bots.map((bot) =>
                  h.button
                    .key(bot.id)
                    .class("bot-row", selected?.id === bot.id && "active")
                    .on("click", Msg.SelectBot({ botId: bot.id }))
                    .children(
                      h.div
                        .class("avatar-wrap")
                        .children(
                          h.img
                            .class("avatar-img")
                            .attr("src", resolveAvatarSrc(bot.avatar))
                            .attr("alt", bot.name),
                          h.span
                            .class("provider-dot", bot.harness)
                            .children(bot.harness === "claude" ? "C" : "G"),
                        ),
                      h.div
                        .class("bot-text")
                        .children(
                          h.div.class("bot-name-line").children(bot.name),
                          h.div.class("bot-preview").children(bot.lastPreview || bot.role),
                        ),
                      h.div
                        .class("bot-right")
                        .children(
                          h.span(relativeTime(bot.updatedAt)),
                          bot.status !== "idle" ? h.span.class("status-ring", bot.status) : null,
                        ),
                    ),
                ),
              ),
          ),
        ),
        h.div.class("sidebar-footer").children(
          model.harnesses.map((item) =>
            h.span
              .key(item.id)
              .class("harness-pill")
              .children(h.span.class("harness-dot", item.available && "up"), h.span(item.label)),
          ),
        ),
      ),

      // Main Area: Manager's Office Room (+ optional slide-over drawer) OR full Chat
      h.div.class("workspace-area").children(
        model.viewMode === "office"
          ? [
              h.section.class("office-pane").children(
                h.header.class("office-hud").children(
                  h.div
                    .class("hud-title-block")
                    .children(
                      h.div.class("hud-title").children("Manager's Office"),
                      h.div
                        .class("hud-sub")
                        .children("Click any employee desk to inspect status or assign a task"),
                    ),
                  h.div.class("hud-stats").children(
                    h.span.class("stat-chip").children(`${model.bots.length} Employees`),
                    workingCount > 0
                      ? h.span.class("stat-chip", "working").children(`${workingCount} Working`)
                      : null,
                    approvalCount > 0
                      ? h.span
                          .class("stat-chip", "approval")
                          .children(`${approvalCount} Needs Sign-off`)
                      : null,
                    h.span.class("stat-chip").children(`${idleCount} Idle`),
                    h.div.class("mode-toggle").children(
                      h.button
                        .class("mode-toggle-btn", model.officeMode === "3d" && "active")
                        .on("click", Msg.SetOfficeMode({ mode: "3d" }))
                        .children("3D"),
                      h.button
                        .class("mode-toggle-btn", model.officeMode === "2d" && "active")
                        .on("click", Msg.SetOfficeMode({ mode: "2d" }))
                        .children("2D"),
                    ),
                    h.button
                      .class("ghost-btn")
                      .on("click", Msg.OpenImportModal())
                      .children("Import"),
                    h.button
                      .class("btn-allow")
                      .on("click", Msg.OpenNewModal())
                      .children("+ Hire Bot"),
                  ),
                ),
                model.officeMode === "3d"
                  ? h.div.class("office-3d-wrap").children(
                      h.div.class("office-3d-stage").onMount(
                        Office3DMount({
                          bots: visibleBots,
                          selectedBotId: model.drawerOpen ? model.selectedBotId : null,
                        }).pipe(Mount.map((botId) => Msg.SelectBot({ botId }))),
                      ),
                      h.div
                        .class("office-3d-hint")
                        .children(
                          "Drag to orbit · Right-drag to pan · Scroll to zoom · Click any bot to chat",
                        ),
                    )
                  : h.div.class("office-floor").children(
                      grouped.map((group) =>
                        h.div
                          .key(group.project)
                          .class("project-pod")
                          .children(
                            h.div
                              .class("pod-header")
                              .children(
                                h.div
                                  .class("pod-title")
                                  .children(
                                    h.span(group.project),
                                    h.span
                                      .class("pod-count")
                                      .children(`${group.bots.length} desk(s)`),
                                  ),
                              ),
                            h.div.class("desks-grid").children(
                              group.bots.map((bot) =>
                                h.button
                                  .key(bot.id)
                                  .class(
                                    "desk-card",
                                    bot.status,
                                    selected?.id === bot.id && model.drawerOpen && "selected",
                                  )
                                  .on("click", Msg.SelectBot({ botId: bot.id }))
                                  .children(
                                    h.div
                                      .class("status-bubble", bot.status)
                                      .children(statusBubbleText(bot)),
                                    h.div
                                      .class("workstation")
                                      .children(
                                        h.img
                                          .class("employee-avatar")
                                          .attr("src", resolveAvatarSrc(bot.avatar))
                                          .attr("alt", bot.name),
                                        h.div
                                          .class("desk-surface")
                                          .children(
                                            h.div
                                              .class("monitor")
                                              .children(
                                                h.span.class("screen-bar"),
                                                h.span.class("screen-bar"),
                                                h.span.class("screen-bar"),
                                              ),
                                            h.div
                                              .class("desk-nameplate")
                                              .children(
                                                h.div.class("desk-name").children(bot.name),
                                                h.div.class("desk-role").children(bot.role),
                                                h.div
                                                  .class("desk-badges")
                                                  .children(
                                                    h.span
                                                      .class("harness-tag", bot.harness)
                                                      .children(
                                                        bot.harness === "claude"
                                                          ? "Claude"
                                                          : "Gemini",
                                                      ),
                                                    h.span.class("harness-tag").children(bot.model),
                                                  ),
                                              ),
                                          ),
                                      ),
                                  ),
                              ),
                            ),
                          ),
                      ),
                    ),
              ),
              model.drawerOpen ? renderChatPanel(true) : null,
            ]
          : renderChatPanel(false),
      ),

      // Hire Bot Modal
      model.showNewModal
        ? h.div.class("modal-backdrop").children(
            h.div.class("modal-card").children(
              h.h3("Hire New Bot"),
              h.div.class("field").children(
                h.span("Character Avatar"),
                h.div.class("swatch-row").children(
                  AVATAR_CHOICES.map((av) =>
                    h.button
                      .key(av.id)
                      .class("avatar-swatch", model.newAvatar === av.id && "selected")
                      .attr("title", av.label)
                      .on("click", Msg.SetNewField({ field: "avatar", value: av.id }))
                      .children(h.img.attr("src", av.src).attr("alt", av.label)),
                  ),
                ),
              ),
              h.div.class("field").children(
                h.span("Project"),
                h.input
                  .attr("placeholder", "e.g. clankerscode")
                  .prop("value", model.newProject)
                  .on("input", (ev) => Msg.SetNewField({ field: "project", value: ev.value })),
              ),
              h.div.class("field").children(
                h.span("Name"),
                h.input
                  .attr("placeholder", "e.g. Security Bot")
                  .prop("value", model.newName)
                  .on("input", (ev) => Msg.SetNewField({ field: "name", value: ev.value })),
              ),
              h.div.class("field").children(
                h.span("Role"),
                h.input
                  .attr("placeholder", "e.g. Audit auth & dependencies")
                  .prop("value", model.newRole)
                  .on("input", (ev) => Msg.SetNewField({ field: "role", value: ev.value })),
              ),
              h.div.class("field").children(
                h.span("System Prompt (optional)"),
                h.textarea
                  .attr("placeholder", "Custom instructions for this bot...")
                  .prop("value", model.newSystemPrompt)
                  .on("input", (ev) => Msg.SetNewField({ field: "systemPrompt", value: ev.value })),
              ),
              h.div.class("field").children(
                h.span("Harness"),
                h.select
                  .prop("value", model.newHarness)
                  .on("change", (ev) => Msg.SetNewField({ field: "harness", value: ev.value }))
                  .children(
                    h.option.attr("value", "claude").children("Claude Code"),
                    h.option.attr("value", "gemini").children("Gemini (Antigravity agy acp)"),
                  ),
              ),
              h.div
                .class("modal-actions")
                .children(
                  h.button.class("ghost-btn").on("click", Msg.CloseNewModal()).children("Cancel"),
                  h.button.class("btn-allow").on("click", Msg.SubmitNewBot()).children("Hire Bot"),
                ),
            ),
          )
        : null,

      // Import Conversation Modal
      model.showImportModal
        ? h.div.class("modal-backdrop").children(
            h.div
              .class("modal-card")
              .attr("style", "width: 520px;")
              .children(
                h.h3("Import Conversation"),
                h.div.class("tab-row").children(
                  h.button
                    .class("tab-btn", model.importTab === "claude" && "active")
                    .on("click", Msg.SetImportTab({ tab: "claude" }))
                    .children("Claude Code"),
                  h.button
                    .class("tab-btn", model.importTab === "bundle" && "active")
                    .on("click", Msg.SetImportTab({ tab: "bundle" }))
                    .children("JSON Bundle"),
                ),
                model.importTab === "claude"
                  ? [
                      h.div.class("field").children(
                        h.span("Target Bot Harness"),
                        h.select
                          .prop("value", model.importTargetHarness)
                          .on("change", (ev) =>
                            Msg.SetImportTargetHarness({ harness: ev.value as HarnessId }),
                          )
                          .children(
                            h.option
                              .attr("value", "claude")
                              .children("Keep as Claude (resumable session)"),
                            h.option
                              .attr("value", "gemini")
                              .children("Convert to Gemini (portable handoff)"),
                          ),
                      ),
                      h.div.class("import-list").children(
                        model.externalSessions.length === 0
                          ? h.span
                              .attr("style", "color: var(--muted); font-size: 12px;")
                              .children("No local Claude Code sessions found.")
                          : model.externalSessions.map((s) =>
                              h.div
                                .key(s.sessionId)
                                .class("import-row")
                                .children(
                                  h.div
                                    .class("import-row-info")
                                    .children(
                                      h.div.class("import-row-title").children(s.summary),
                                      h.div
                                        .class("import-row-sub")
                                        .children(`${s.cwd} · ${s.sessionId.slice(0, 8)}`),
                                    ),
                                  h.button
                                    .class("btn-allow")
                                    .on(
                                      "click",
                                      Msg.ImportClaudeSession({
                                        sessionId: s.sessionId,
                                        cwd: s.cwd,
                                        name: s.summary.slice(0, 28),
                                      }),
                                    )
                                    .children("Import"),
                                ),
                            ),
                      ),
                    ]
                  : h.div.class("field").children(
                      h.span("Paste .clankers.json bundle"),
                      h.textarea
                        .attr("style", "min-height: 160px;")
                        .attr("placeholder", '{ "version": 1, "bot": { ... } }')
                        .prop("value", model.bundleDraft)
                        .on("input", (ev) => Msg.SetBundleDraft({ text: ev.value })),
                    ),
                h.div
                  .class("modal-actions")
                  .children(
                    h.button
                      .class("ghost-btn")
                      .on("click", Msg.CloseImportModal())
                      .children("Close"),
                    model.importTab === "bundle"
                      ? h.button
                          .class("btn-allow")
                          .on("click", Msg.SubmitBundleImport())
                          .children("Import Bundle")
                      : null,
                  ),
              ),
          )
        : null,

      // Export Conversation Modal
      model.showExportModal && selected
        ? h.div.class("modal-backdrop").children(
            h.div.class("modal-card").children(
              h.h3(`Export ${selected.name}`),
              h.div.class("export-links").children(
                h.a
                  .class("export-link")
                  .attr("href", `/api/bots/${encodeURIComponent(selected.id)}/export?format=json`)
                  .attr("download", "")
                  .children("Download .clankers.json"),
                h.a
                  .class("export-link")
                  .attr("href", `/api/bots/${encodeURIComponent(selected.id)}/export?format=md`)
                  .attr("download", "")
                  .children("Download Markdown (.md)"),
              ),
              selected.harness === "claude" && selected.sessionId
                ? h.div
                    .class("field")
                    .children(
                      h.span("Resume in Claude Code CLI"),
                      h.pre.class("approval-pre").children(`claude --resume ${selected.sessionId}`),
                    )
                : null,
              h.div
                .class("modal-actions")
                .children(
                  h.button.class("ghost-btn").on("click", Msg.CloseExportModal()).children("Close"),
                ),
            ),
          )
        : null,
    );
  },
});
