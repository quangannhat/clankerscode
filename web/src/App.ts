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
  JiraAuthStatus,
  JiraWorkItem,
  TaskRecord,
} from "../../src/shared/types.ts";
import {
  createBotApi,
  deleteBotApi,
  deleteTaskApi,
  dispatchTaskApi,
  eventSourceStream,
  importBundleApi,
  importClaudeSessionApi,
  listClaudeSessionsApi,
  loadAppMode,
  resetBotApi,
  resolveApprovalApi,
  reviewTaskApi,
  runTaskApi,
  saveAppMode,
  searchJiraIssuesApi,
  sendMessageApi,
  stopBotApi,
  updateBotApi,
} from "./api.ts";
import { AVATAR_CHOICES, resolveAvatarSrc } from "./avatars.ts";
import {
  focusComposer,
  focusSearch,
  keyboardStream,
  scrollFocusedIntoView,
  type VimKeyEvent,
  type VimMode,
} from "./keyboard.ts";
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

class DispatchTaskCmd extends Command.Service<DispatchTaskCmd>()("tasks/Dispatch", {
  args: Schema.Struct({
    title: Schema.String,
    prompt: Schema.String,
    assignedBotId: Schema.String,
    externalKey: Schema.optional(Schema.String),
    externalUrl: Schema.optional(Schema.String),
    autoRun: Schema.optional(Schema.Boolean),
  }),
  success: SendOutcome,
}) {}

class RunTaskCmd extends Command.Service<RunTaskCmd>()("tasks/Run", {
  args: Schema.Struct({ taskId: Schema.String }),
  success: SendOutcome,
}) {}

const JiraSearchOutcome = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    status: Schema.Any,
    issues: Schema.Array(Schema.Any),
    cached: Schema.Boolean,
  }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);

class SearchJiraCmd extends Command.Service<SearchJiraCmd>()("jira/Search", {
  args: Schema.Struct({ jql: Schema.String, refresh: Schema.optional(Schema.Boolean) }),
  success: JiraSearchOutcome,
}) {}

class ReviewTaskCmd extends Command.Service<ReviewTaskCmd>()("tasks/Review", {
  args: Schema.Struct({
    taskId: Schema.String,
    action: Schema.Literals(["done", "reopen"]),
  }),
  success: Schema.Void,
}) {}

class DeleteTaskCmd extends Command.Service<DeleteTaskCmd>()("tasks/Delete", {
  args: Schema.Struct({ taskId: Schema.String }),
  success: Schema.Void,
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
  DispatchTaskCmd.toLayer((args) =>
    Effect.tryPromise({
      try: async () => {
        await dispatchTaskApi({
          title: args.title,
          prompt: args.prompt,
          assignedBotId: args.assignedBotId,
          ...(args.externalKey !== undefined ? { externalKey: args.externalKey } : {}),
          ...(args.externalUrl !== undefined ? { externalUrl: args.externalUrl } : {}),
          ...(args.autoRun !== undefined ? { autoRun: args.autoRun } : {}),
        });
        return { ok: true as const };
      },
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    }).pipe(Effect.catch((error) => Effect.succeed({ ok: false as const, error }))),
  ),
  ReviewTaskCmd.toLayer((args) =>
    Effect.promise(() => reviewTaskApi(args.taskId, args.action).then(() => undefined)),
  ),
  DeleteTaskCmd.toLayer((args) => Effect.promise(() => deleteTaskApi(args.taskId))),
  RunTaskCmd.toLayer((args) =>
    Effect.tryPromise({
      try: async () => {
        await runTaskApi(args.taskId);
        return { ok: true as const };
      },
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    }).pipe(Effect.catch((error) => Effect.succeed({ ok: false as const, error }))),
  ),
  SearchJiraCmd.toLayer((args) =>
    Effect.tryPromise({
      try: async () => {
        const res = await searchJiraIssuesApi(args.jql, args.refresh === true);
        return {
          ok: true as const,
          status: res.status,
          issues: [...res.issues],
          cached: res.cached,
        };
      },
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    }).pipe(Effect.catch((error) => Effect.succeed({ ok: false as const, error }))),
  ),
);

interface AppModel {
  readonly appMode: "minimum" | "office";
  readonly bots: ReadonlyArray<BotRecord>;
  readonly tasks: ReadonlyArray<TaskRecord>;
  readonly harnesses: ReadonlyArray<HarnessStatus>;
  readonly selectedBotId: string | null;
  readonly viewMode: "tasks" | "chat" | "office";
  readonly officeMode: "3d" | "2d";
  readonly drawerOpen: boolean;
  readonly taskFilter: "needs_review" | "running" | "all" | "done";
  readonly expandedTaskId: string | null;
  readonly showDispatchModal: boolean;
  readonly dispatchTitle: string;
  readonly dispatchPrompt: string;
  readonly dispatchBotId: string;
  readonly showJiraModal: boolean;
  readonly jiraStatus: JiraAuthStatus | null;
  readonly jiraJql: string;
  readonly jiraFilter: string;
  readonly jiraIssues: ReadonlyArray<JiraWorkItem>;
  readonly jiraLoading: boolean;
  readonly jiraCached: boolean;
  readonly jiraImportingKey: string | null;
  readonly jiraTargetBotId: string;
  readonly jiraAutoRun: boolean;
  readonly search: string;
  readonly draft: string;
  readonly error: string | null;
  readonly vimMode: VimMode;
  readonly focusedTaskId: string | null;
  readonly showHelpModal: boolean;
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
  KeyEvent: { event: Schema.Unknown },
  OpenHelpModal: {},
  CloseHelpModal: {},
  SetAppMode: { mode: Schema.Literals(["minimum", "office"]) },
  SetViewMode: { mode: Schema.Literals(["tasks", "chat", "office"]) },
  SetOfficeMode: { mode: Schema.Literals(["3d", "2d"]) },
  SetTaskFilter: { filter: Schema.Literals(["needs_review", "running", "all", "done"]) },
  ToggleTaskExpand: { taskId: Schema.String },
  OpenDispatchModal: {},
  CloseDispatchModal: {},
  SetDispatchField: { field: Schema.String, value: Schema.String },
  SubmitDispatchTask: {},
  ReviewTask: { taskId: Schema.String, action: Schema.Literals(["done", "reopen"]) },
  DeleteTask: { taskId: Schema.String },
  RunTask: { taskId: Schema.String },
  OpenJiraModal: {},
  CloseJiraModal: {},
  SetJiraJql: { jql: Schema.String },
  SetJiraFilter: { filter: Schema.String },
  SetJiraTargetBot: { botId: Schema.String },
  SetJiraAutoRun: { autoRun: Schema.Boolean },
  SearchJira: {},
  RefreshJira: {},
  JiraSearchLoaded: {
    status: Schema.Any,
    issues: Schema.Array(Schema.Any),
    cached: Schema.Boolean,
  },
  JiraImportDone: {},
  ImportJiraIssue: {
    key: Schema.String,
    summary: Schema.String,
    description: Schema.String,
    status: Schema.String,
    priority: Schema.String,
    issueType: Schema.String,
    url: Schema.NullOr(Schema.String),
  },
  SelectBot: { botId: Schema.String },
  CloseDrawer: {},
  SetSearch: { search: Schema.String },
  SetDraft: { draft: Schema.String },
  Send: {},
  Stop: {},
  Reset: {},
  Delete: {},
  ChangeModel: { value: Schema.String },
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

function upsertTask(tasks: ReadonlyArray<TaskRecord>, task: TaskRecord): ReadonlyArray<TaskRecord> {
  const idx = tasks.findIndex((t) => t.id === task.id);
  const next = idx === -1 ? [task, ...tasks] : tasks.map((t, i) => (i === idx ? task : t));
  return [...next].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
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

function statusBubbleText(bot: BotRecord, reviewCount = 0): string {
  switch (bot.status) {
    case "running":
      return "Typing furiously...";
    case "waiting_approval":
      return "Needs manager sign-off!";
    case "error":
      return "Desk on fire!";
    case "idle":
      if (reviewCount > 0) return `Review Ready (${reviewCount})`;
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
  init: ($) => {
    const initialAppMode = loadAppMode();
    return $.set({
      appMode: initialAppMode,
      bots: [],
      tasks: [],
      harnesses: [],
      selectedBotId: null,
      viewMode: initialAppMode === "office" ? "office" : "tasks",
      officeMode: "3d",
      drawerOpen: false,
      taskFilter: "needs_review",
      expandedTaskId: null,
      showDispatchModal: false,
      dispatchTitle: "",
      dispatchPrompt: "",
      dispatchBotId: "",
      showJiraModal: false,
      jiraStatus: null,
      jiraJql: "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC",
      jiraFilter: "",
      jiraIssues: [],
      jiraLoading: false,
      jiraCached: false,
      jiraImportingKey: null,
      jiraTargetBotId: "",
      jiraAutoRun: false,
      search: "",
      draft: "",
      error: null,
      vimMode: "NORMAL",
      focusedTaskId: null,
      showHelpModal: false,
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
    });
  },
  subscriptions: () => [
    Subscription.make(
      "sse",
      eventSourceStream().pipe(Stream.map((event) => Msg.WireEvent({ event }))),
    ),
    Subscription.make(
      "keyboard",
      keyboardStream().pipe(Stream.map((event) => Msg.KeyEvent({ event }))),
    ),
  ],
  update: ($, message) =>
    Msg.match(message, {
      OpenHelpModal: () => $.set({ ...$.model, showHelpModal: true }),
      CloseHelpModal: () => $.set({ ...$.model, showHelpModal: false }),
      KeyEvent: ({ event }) => {
        const kev = event as VimKeyEvent;
        if (kev.type === "mode") {
          return $.set({ ...$.model, vimMode: kev.mode });
        }
        const action = kev.action;
        const hasModalOpen =
          $.model.showNewModal ||
          $.model.showImportModal ||
          $.model.showExportModal ||
          $.model.showDispatchModal ||
          $.model.showJiraModal ||
          $.model.showHelpModal;

        if (action === "escape") {
          if (hasModalOpen) {
            return $.set({
              ...$.model,
              showNewModal: false,
              showImportModal: false,
              showExportModal: false,
              showDispatchModal: false,
              showJiraModal: false,
              showHelpModal: false,
            });
          }
          if ($.model.drawerOpen) {
            return $.set({ ...$.model, drawerOpen: false });
          }
          return $.model;
        }

        if (action === "help") {
          return $.set({ ...$.model, showHelpModal: !$.model.showHelpModal });
        }

        if (hasModalOpen) return $.model;

        const queryText = $.model.search.trim().toLowerCase();
        const visibleBots = queryText
          ? $.model.bots.filter(
              (b) =>
                b.name.toLowerCase().includes(queryText) ||
                b.role.toLowerCase().includes(queryText) ||
                b.project.toLowerCase().includes(queryText),
            )
          : $.model.bots;
        const filteredTasks = $.model.tasks.filter((t) =>
          $.model.taskFilter === "all" ? true : t.status === $.model.taskFilter,
        );

        switch (action) {
          case "nav_down":
          case "nav_up":
          case "nav_first":
          case "nav_last": {
            if ($.model.viewMode === "tasks" && filteredTasks.length > 0) {
              const curIdx = filteredTasks.findIndex((t) => t.id === $.model.focusedTaskId);
              const nextIdx =
                action === "nav_first"
                  ? 0
                  : action === "nav_last"
                    ? filteredTasks.length - 1
                    : action === "nav_down"
                      ? curIdx < 0
                        ? 0
                        : Math.min(filteredTasks.length - 1, curIdx + 1)
                      : curIdx <= 0
                        ? 0
                        : curIdx - 1;
              scrollFocusedIntoView();
              return $.set({ ...$.model, focusedTaskId: filteredTasks[nextIdx]!.id });
            }
            if (visibleBots.length > 0) {
              const curIdx = visibleBots.findIndex((b) => b.id === $.model.selectedBotId);
              const nextIdx =
                action === "nav_first"
                  ? 0
                  : action === "nav_last"
                    ? visibleBots.length - 1
                    : action === "nav_down"
                      ? curIdx < 0
                        ? 0
                        : Math.min(visibleBots.length - 1, curIdx + 1)
                      : curIdx <= 0
                        ? 0
                        : curIdx - 1;
              scrollFocusedIntoView();
              return $.set({ ...$.model, selectedBotId: visibleBots[nextIdx]!.id });
            }
            return $.model;
          }
          case "open": {
            if ($.model.viewMode === "tasks") {
              const targetId = $.model.focusedTaskId ?? filteredTasks[0]?.id ?? null;
              if (!targetId) return $.model;
              return $.set({
                ...$.model,
                focusedTaskId: targetId,
                expandedTaskId: $.model.expandedTaskId === targetId ? null : targetId,
              });
            }
            if ($.model.viewMode === "office") {
              return $.set({ ...$.model, drawerOpen: true });
            }
            focusComposer();
            return $.model;
          }
          case "back": {
            if ($.model.viewMode === "office" && $.model.drawerOpen) {
              return $.set({ ...$.model, drawerOpen: false });
            }
            if ($.model.viewMode === "tasks" && $.model.expandedTaskId) {
              return $.set({ ...$.model, expandedTaskId: null });
            }
            return $.model;
          }
          case "view_tasks":
            return $.set({ ...$.model, viewMode: "tasks", drawerOpen: false });
          case "view_chat":
            return $.set({ ...$.model, viewMode: "chat", drawerOpen: false });
          case "view_office": {
            saveAppMode("office");
            return $.set({ ...$.model, appMode: "office", viewMode: "office" });
          }
          case "toggle_app_mode": {
            const nextMode = $.model.appMode === "minimum" ? "office" : "minimum";
            saveAppMode(nextMode);
            return $.set({
              ...$.model,
              appMode: nextMode,
              viewMode:
                nextMode === "office"
                  ? "office"
                  : $.model.viewMode === "office"
                    ? "tasks"
                    : $.model.viewMode,
              drawerOpen: nextMode === "minimum" ? false : $.model.drawerOpen,
            });
          }
          case "toggle_3d":
            return $.model.viewMode === "office"
              ? $.set({ ...$.model, officeMode: $.model.officeMode === "3d" ? "2d" : "3d" })
              : $.model;
          case "focus_composer": {
            focusComposer();
            if ($.model.viewMode === "tasks") {
              return $.set({ ...$.model, viewMode: "chat" });
            }
            if ($.model.viewMode === "office" && !$.model.drawerOpen) {
              return $.set({ ...$.model, drawerOpen: true });
            }
            return $.model;
          }
          case "focus_search":
            focusSearch();
            return $.model;
          case "dispatch":
            return $.set({
              ...$.model,
              showDispatchModal: true,
              dispatchBotId:
                $.model.dispatchBotId || $.model.selectedBotId || $.model.bots[0]?.id || "",
              error: null,
            });
          case "jira":
            return $.set({
              ...$.model,
              showJiraModal: true,
              jiraLoading: true,
              jiraTargetBotId:
                $.model.jiraTargetBotId || $.model.selectedBotId || $.model.bots[0]?.id || "",
              error: null,
            }).run(
              SearchJiraCmd.make({ jql: $.model.jiraJql }).pipe(
                Command.map((res) =>
                  res.ok
                    ? Msg.JiraSearchLoaded({
                        status: res.status,
                        issues: res.issues,
                        cached: res.cached,
                      })
                    : Msg.CommandFailed({ error: res.error }),
                ),
              ),
            );
          case "hire":
            return $.set({ ...$.model, showNewModal: true, error: null });
          case "task_done": {
            if ($.model.viewMode !== "tasks") return $.model;
            const target =
              filteredTasks.find((t) => t.id === $.model.focusedTaskId) ?? filteredTasks[0];
            if (!target) return $.model;
            const reviewAction = target.status === "done" ? "reopen" : "done";
            return $.run(
              ReviewTaskCmd.make({ taskId: target.id, action: reviewAction }).pipe(Command.asNoop),
            );
          }
          case "task_open_chat": {
            if ($.model.viewMode !== "tasks") return $.model;
            const target =
              filteredTasks.find((t) => t.id === $.model.focusedTaskId) ?? filteredTasks[0];
            if (!target) return $.model;
            return $.set({
              ...$.model,
              selectedBotId: target.assignedBotId,
              viewMode: "chat",
              drawerOpen: false,
            });
          }
          case "filter_prev":
          case "filter_next": {
            if ($.model.viewMode !== "tasks") return $.model;
            const order: ReadonlyArray<AppModel["taskFilter"]> = [
              "needs_review",
              "running",
              "all",
              "done",
            ];
            const idx = order.indexOf($.model.taskFilter);
            const nextIdx =
              action === "filter_next"
                ? (idx + 1) % order.length
                : (idx - 1 + order.length) % order.length;
            return $.set({ ...$.model, taskFilter: order[nextIdx]! });
          }
          default:
            return $.model;
        }
      },
      WireEvent: ({ event }) => {
        const wire = event as BotWireEvent;
        if (wire.type === "snapshot") {
          return $.set({
            ...$.model,
            bots: wire.bots,
            tasks: wire.tasks,
            harnesses: wire.harnesses,
            selectedBotId: $.model.selectedBotId ?? wire.bots[0]?.id ?? null,
            dispatchBotId: $.model.dispatchBotId || wire.bots[0]?.id || "",
            jiraTargetBotId: $.model.jiraTargetBotId || wire.bots[0]?.id || "",
          });
        }
        if (wire.type === "task.updated") {
          return $.set({
            ...$.model,
            tasks: upsertTask($.model.tasks, wire.task),
          });
        }
        if (wire.type === "task.deleted") {
          return $.set({
            ...$.model,
            tasks: $.model.tasks.filter((t) => t.id !== wire.taskId),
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
      SetAppMode: ({ mode }) => {
        saveAppMode(mode);
        return $.set({
          ...$.model,
          appMode: mode,
          viewMode:
            mode === "office"
              ? "office"
              : $.model.viewMode === "office"
                ? "tasks"
                : $.model.viewMode,
          drawerOpen: mode === "minimum" ? false : $.model.drawerOpen,
        });
      },
      SetViewMode: ({ mode }) => $.set({ ...$.model, viewMode: mode }),
      SetOfficeMode: ({ mode }) => $.set({ ...$.model, officeMode: mode }),
      SetTaskFilter: ({ filter }) => $.set({ ...$.model, taskFilter: filter }),
      ToggleTaskExpand: ({ taskId }) =>
        $.set({
          ...$.model,
          expandedTaskId: $.model.expandedTaskId === taskId ? null : taskId,
        }),
      OpenDispatchModal: () =>
        $.set({
          ...$.model,
          showDispatchModal: true,
          dispatchBotId:
            $.model.dispatchBotId || $.model.selectedBotId || $.model.bots[0]?.id || "",
          error: null,
        }),
      CloseDispatchModal: () => $.set({ ...$.model, showDispatchModal: false }),
      SetDispatchField: ({ field, value }) => {
        if (field === "title") return $.set({ ...$.model, dispatchTitle: value });
        if (field === "prompt") return $.set({ ...$.model, dispatchPrompt: value });
        if (field === "botId") return $.set({ ...$.model, dispatchBotId: value });
        return $.model;
      },
      SubmitDispatchTask: () => {
        const title = $.model.dispatchTitle.trim();
        const prompt = $.model.dispatchPrompt.trim();
        const assignedBotId = $.model.dispatchBotId || $.model.selectedBotId || $.model.bots[0]?.id;
        if (!title || !prompt || !assignedBotId) return $.model;
        return $.set({
          ...$.model,
          showDispatchModal: false,
          dispatchTitle: "",
          dispatchPrompt: "",
          error: null,
        }).run(
          DispatchTaskCmd.make({ title, prompt, assignedBotId }).pipe(
            Command.map((res) =>
              res.ok
                ? Msg.SetTaskFilter({ filter: "all" })
                : Msg.CommandFailed({ error: res.error }),
            ),
          ),
        );
      },
      ReviewTask: ({ taskId, action }) =>
        $.run(ReviewTaskCmd.make({ taskId, action }).pipe(Command.asNoop)),
      DeleteTask: ({ taskId }) => $.run(DeleteTaskCmd.make({ taskId }).pipe(Command.asNoop)),
      RunTask: ({ taskId }) =>
        $.run(
          RunTaskCmd.make({ taskId }).pipe(
            Command.map((res) =>
              res.ok
                ? Msg.SetTaskFilter({ filter: "all" })
                : Msg.CommandFailed({ error: res.error }),
            ),
          ),
        ),
      OpenJiraModal: () =>
        $.set({
          ...$.model,
          showJiraModal: true,
          jiraLoading: true,
          jiraTargetBotId:
            $.model.jiraTargetBotId || $.model.selectedBotId || $.model.bots[0]?.id || "",
          error: null,
        }).run(
          SearchJiraCmd.make({ jql: $.model.jiraJql }).pipe(
            Command.map((res) =>
              res.ok
                ? Msg.JiraSearchLoaded({
                    status: res.status,
                    issues: res.issues,
                    cached: res.cached,
                  })
                : Msg.CommandFailed({ error: res.error }),
            ),
          ),
        ),
      CloseJiraModal: () =>
        $.set({ ...$.model, showJiraModal: false, jiraLoading: false, jiraImportingKey: null }),
      SetJiraJql: ({ jql }) => $.set({ ...$.model, jiraJql: jql }),
      SetJiraFilter: ({ filter }) => $.set({ ...$.model, jiraFilter: filter }),
      SetJiraTargetBot: ({ botId }) => $.set({ ...$.model, jiraTargetBotId: botId }),
      SetJiraAutoRun: ({ autoRun }) => $.set({ ...$.model, jiraAutoRun: autoRun }),
      SearchJira: () =>
        $.set({ ...$.model, jiraLoading: true, error: null }).run(
          SearchJiraCmd.make({ jql: $.model.jiraJql }).pipe(
            Command.map((res) =>
              res.ok
                ? Msg.JiraSearchLoaded({
                    status: res.status,
                    issues: res.issues,
                    cached: res.cached,
                  })
                : Msg.CommandFailed({ error: res.error }),
            ),
          ),
        ),
      RefreshJira: () =>
        $.set({ ...$.model, jiraLoading: true, error: null }).run(
          SearchJiraCmd.make({ jql: $.model.jiraJql, refresh: true }).pipe(
            Command.map((res) =>
              res.ok
                ? Msg.JiraSearchLoaded({
                    status: res.status,
                    issues: res.issues,
                    cached: res.cached,
                  })
                : Msg.CommandFailed({ error: res.error }),
            ),
          ),
        ),
      JiraSearchLoaded: ({ status, issues, cached }) =>
        $.set({
          ...$.model,
          jiraLoading: false,
          jiraCached: cached,
          jiraStatus: status as JiraAuthStatus,
          jiraIssues: issues as ReadonlyArray<JiraWorkItem>,
        }),
      JiraImportDone: () =>
        $.set({
          ...$.model,
          showJiraModal: false,
          jiraImportingKey: null,
          taskFilter: "all",
        }),
      ImportJiraIssue: (issue) => {
        const assignedBotId =
          $.model.jiraTargetBotId || $.model.selectedBotId || $.model.bots[0]?.id;
        if (!assignedBotId) return $.model;
        const promptParts = [
          `Jira Issue: ${issue.key} — ${issue.summary}`,
          `Type: ${issue.issueType} | Status: ${issue.status} | Priority: ${issue.priority}`,
          ...(issue.url ? [`URL: ${issue.url}`] : []),
          "",
          issue.description || "No description provided.",
        ];
        return $.set({ ...$.model, jiraImportingKey: issue.key, error: null }).run(
          DispatchTaskCmd.make({
            title: `[${issue.key}] ${issue.summary}`,
            prompt: promptParts.join("\n"),
            assignedBotId,
            externalKey: issue.key,
            ...(issue.url ? { externalUrl: issue.url } : {}),
            autoRun: $.model.jiraAutoRun,
          }).pipe(
            Command.map((res) =>
              res.ok ? Msg.JiraImportDone() : Msg.CommandFailed({ error: res.error }),
            ),
          ),
        );
      },
      SelectBot: ({ botId }) =>
        $.set({
          ...$.model,
          selectedBotId: botId,
          drawerOpen: $.model.viewMode === "office",
          viewMode: $.model.appMode === "minimum" ? "chat" : $.model.viewMode,
          error: null,
        }),
      CloseDrawer: () => $.set({ ...$.model, drawerOpen: false }),
      SetSearch: ({ search }) => $.set({ ...$.model, search }),
      SetDraft: ({ draft }) => $.set({ ...$.model, draft }),
      CommandFailed: ({ error }) =>
        $.set({ ...$.model, error, jiraLoading: false, jiraImportingKey: null }),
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

    const needsReviewCount = model.tasks.filter((t) => t.status === "needs_review").length;
    const runningTasksCount = model.tasks.filter((t) => t.status === "running").length;
    const doneTasksCount = model.tasks.filter((t) => t.status === "done").length;

    const reviewCountsByBot: Record<string, number> = {};
    for (const task of model.tasks) {
      if (task.status === "needs_review") {
        reviewCountsByBot[task.assignedBotId] = (reviewCountsByBot[task.assignedBotId] ?? 0) + 1;
      }
    }

    const filteredTasks = model.tasks.filter((t) => {
      if (model.taskFilter === "all") return true;
      return t.status === model.taskFilter;
    });

    const botById = new Map(model.bots.map((b) => [b.id, b]));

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
        h.div
          .class("rail-mode-toggle")
          .attr("title", "Global Mode: Minimum (lightweight) or Office (3D/2D)")
          .children(
            h.button
              .class("rail-mode-btn", model.appMode === "minimum" && "active")
              .on("click", Msg.SetAppMode({ mode: "minimum" }))
              .children("MIN"),
            h.button
              .class("rail-mode-btn", model.appMode === "office" && "active")
              .on("click", Msg.SetAppMode({ mode: "office" }))
              .children("OFF"),
          ),
        h.button
          .class("rail-btn", model.viewMode === "tasks" && "active")
          .attr("title", "Review Queue & Tasks")
          .on("click", Msg.SetViewMode({ mode: "tasks" }))
          .children(
            "IN",
            needsReviewCount > 0
              ? h.span.class("rail-badge").children(String(needsReviewCount))
              : null,
          ),
        h.button
          .class("rail-btn", model.viewMode === "chat" && "active")
          .attr("title", "1-on-1 Chat")
          .on("click", Msg.SetViewMode({ mode: "chat" }))
          .children("CH"),
        model.appMode === "office"
          ? h.button
              .class("rail-btn", model.viewMode === "office" && "active")
              .attr("title", "Office Room")
              .on("click", Msg.SetViewMode({ mode: "office" }))
              .children("RM")
          : null,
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

      // Main Area: Review Queue (Tasks), Manager's Office Room, OR 1-on-1 Chat + Vim Statusline
      h.div.class("workspace-area").children(
        h.div.class("workspace-main").children(
          model.viewMode === "tasks"
            ? h.section.class("tasks-pane").children(
                h.header
                  .class("office-hud")
                  .children(
                    h.div
                      .class("hud-title-block")
                      .children(
                        h.div.class("hud-title").children("Review Queue & Tasks"),
                        h.div
                          .class("hud-sub")
                          .children(
                            "Track parallel delegated work from your Orchestrator and mark finished results reviewed",
                          ),
                      ),
                    h.div
                      .class("hud-stats")
                      .children(
                        h.span
                          .class("stat-chip", needsReviewCount > 0 && "approval")
                          .children(`${needsReviewCount} Needs Review`),
                        h.span
                          .class("stat-chip", runningTasksCount > 0 && "working")
                          .children(`${runningTasksCount} Running`),
                        h.span.class("stat-chip").children(`${doneTasksCount} Done`),
                        h.button
                          .class("ghost-btn")
                          .on("click", Msg.OpenJiraModal())
                          .children("Import Jira"),
                        h.button
                          .class("btn-allow")
                          .on("click", Msg.OpenDispatchModal())
                          .children("+ Dispatch Task"),
                      ),
                  ),
                h.div.class("task-filter-bar").children(
                  (
                    [
                      ["needs_review", `Needs Review (${needsReviewCount})`],
                      ["running", `Running (${runningTasksCount})`],
                      ["all", `All (${model.tasks.length})`],
                      ["done", `Done (${doneTasksCount})`],
                    ] as const
                  ).map(([key, label]) =>
                    h.button
                      .key(key)
                      .class("tab-btn", model.taskFilter === key && "active")
                      .on("click", Msg.SetTaskFilter({ filter: key }))
                      .children(label),
                  ),
                ),
                h.div.class("task-list").children(
                  filteredTasks.length === 0
                    ? h.div
                        .class("empty-chat")
                        .children(
                          h.h2("Queue is clear"),
                          h.p(
                            "Dispatch a task directly or ask your Orchestrator bot to delegate work in parallel.",
                          ),
                        )
                    : filteredTasks.map((task) => {
                        const assignee = botById.get(task.assignedBotId);
                        const delegator = task.delegatedByBotId
                          ? botById.get(task.delegatedByBotId)
                          : null;
                        const isExpanded = model.expandedTaskId === task.id;
                        return h.div
                          .key(task.id)
                          .class(
                            "task-card",
                            task.status,
                            model.focusedTaskId === task.id && "kb-focused",
                          )
                          .children(
                            h.div
                              .class("task-card-top")
                              .children(
                                h.div
                                  .class("task-card-title-row")
                                  .children(
                                    h.span
                                      .class("task-status-pill", task.status)
                                      .children(task.status.replace("_", " ")),
                                    task.externalKey
                                      ? task.externalUrl
                                        ? h.a
                                            .class("harness-tag")
                                            .attr("href", task.externalUrl)
                                            .attr("target", "_blank")
                                            .attr("rel", "noreferrer")
                                            .children(task.externalKey)
                                        : h.span.class("harness-tag").children(task.externalKey)
                                      : null,
                                    h.span.class("task-title").children(task.title),
                                    delegator
                                      ? h.span
                                          .class("harness-tag")
                                          .children(`via ${delegator.name}`)
                                      : null,
                                  ),
                                h.div
                                  .class("task-card-meta")
                                  .children(
                                    assignee
                                      ? [
                                          h.img
                                            .class("task-bot-avatar")
                                            .attr("src", resolveAvatarSrc(assignee.avatar))
                                            .attr("alt", assignee.name),
                                          h.span(assignee.name),
                                          h.span
                                            .class("harness-tag", assignee.harness)
                                            .children(
                                              assignee.harness === "claude" ? "Claude" : "Gemini",
                                            ),
                                        ]
                                      : h.span(task.assignedBotId),
                                    h.span(relativeTime(task.updatedAt)),
                                  ),
                              ),
                            h.div.class("task-summary").children(task.error || task.summary),
                            isExpanded && task.resultText
                              ? h.pre.class("task-result-pre").children(task.resultText)
                              : null,
                            h.div.class("task-card-actions").children(
                              task.status === "queued"
                                ? h.button
                                    .class("btn-allow")
                                    .on("click", Msg.RunTask({ taskId: task.id }))
                                    .children("Start")
                                : null,
                              task.resultText
                                ? h.button
                                    .class("ghost-btn")
                                    .on("click", Msg.ToggleTaskExpand({ taskId: task.id }))
                                    .children(isExpanded ? "Hide Output" : "Inspect Output")
                                : null,
                              assignee
                                ? h.button
                                    .class("ghost-btn")
                                    .on("click", Msg.SelectBot({ botId: assignee.id }))
                                    .children("Open Chat")
                                : null,
                              task.status === "needs_review" || task.status === "error"
                                ? h.button
                                    .class("btn-allow")
                                    .on(
                                      "click",
                                      Msg.ReviewTask({ taskId: task.id, action: "done" }),
                                    )
                                    .children("Mark Done")
                                : task.status === "done"
                                  ? h.button
                                      .class("ghost-btn")
                                      .on(
                                        "click",
                                        Msg.ReviewTask({ taskId: task.id, action: "reopen" }),
                                      )
                                      .children("Reopen")
                                  : null,
                              h.button
                                .class("ghost-btn", "danger")
                                .on("click", Msg.DeleteTask({ taskId: task.id }))
                                .children("Delete"),
                            ),
                          );
                      }),
                ),
              )
            : model.viewMode === "office" && model.appMode === "office"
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
                              reviewCounts: reviewCountsByBot,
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
                                          .class(
                                            "status-bubble",
                                            bot.status === "idle" &&
                                              (reviewCountsByBot[bot.id] ?? 0) > 0
                                              ? "review_ready"
                                              : bot.status,
                                          )
                                          .children(
                                            statusBubbleText(bot, reviewCountsByBot[bot.id] ?? 0),
                                          ),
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
                                                        h.span
                                                          .class("harness-tag")
                                                          .children(bot.model),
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
        h.footer
          .class("vim-statusline")
          .children(
            h.div
              .class("vim-status-left")
              .children(
                h.span
                  .class(
                    "vim-mode-pill",
                    model.vimMode === "INSERT"
                      ? "insert"
                      : model.vimMode === "PENDING_G"
                        ? "pending"
                        : "normal",
                  )
                  .children(model.vimMode === "PENDING_G" ? "g…" : model.vimMode),
                h.span
                  .class("vim-seg")
                  .children(`${model.appMode.toUpperCase()} · ${model.viewMode.toUpperCase()}`),
                selected ? h.span.class("vim-seg").children(selected.name) : null,
              ),
            h.div
              .class("vim-hints")
              .children(
                h.span("j/k nav"),
                h.span("Enter/l open"),
                h.span("gi/gc/go views"),
                h.span("i chat"),
                h.span("/ search"),
                h.span("m mode"),
                h.button
                  .class("vim-help-btn")
                  .on("click", Msg.OpenHelpModal())
                  .children("? shortcuts"),
              ),
          ),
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

      // Import from Jira Modal
      model.showJiraModal
        ? (() => {
            const jf = model.jiraFilter.trim().toLowerCase();
            const filteredJira = jf
              ? model.jiraIssues.filter(
                  (issue) =>
                    issue.key.toLowerCase().includes(jf) ||
                    issue.summary.toLowerCase().includes(jf) ||
                    issue.status.toLowerCase().includes(jf) ||
                    issue.priority.toLowerCase().includes(jf) ||
                    issue.issueType.toLowerCase().includes(jf),
                )
              : model.jiraIssues;
            return h.div.class("modal-backdrop").children(
              h.div
                .class("modal-card")
                .attr("style", "width: 620px;")
                .children(
                  h.h3("Import Tasks from Jira (acli)"),
                  h.div
                    .class("jira-status-bar")
                    .children(
                      h.div
                        .attr(
                          "style",
                          "display: flex; align-items: center; gap: 8px; min-width: 0;",
                        )
                        .children(
                          model.jiraLoading ? h.span.class("spinner") : null,
                          h.span(
                            model.jiraLoading
                              ? "Loading Jira issues via acli..."
                              : model.jiraStatus
                                ? model.jiraStatus.authenticated
                                  ? `Connected: ${model.jiraStatus.site ?? "Jira"} (${model.jiraStatus.email ?? "OAuth"})`
                                  : `Not authenticated: ${model.jiraStatus.detail}`
                                : "Checking acli auth...",
                          ),
                        ),
                      !model.jiraLoading && model.jiraIssues.length > 0
                        ? h.span
                            .class("harness-tag")
                            .children(
                              `${filteredJira.length} issues · ${model.jiraCached ? "cached" : "live"}`,
                            )
                        : null,
                    ),
                  h.div.class("field").children(
                    h.span("JQL Query"),
                    h.div.attr("style", "display: flex; gap: 8px;").children(
                      h.input
                        .attr("style", "flex: 1;")
                        .prop("value", model.jiraJql)
                        .on("input", (ev) => Msg.SetJiraJql({ jql: ev.value }))
                        .on("keydown", (ev) => (ev.key === "Enter" ? Msg.SearchJira() : undefined)),
                      h.button
                        .class("btn-allow")
                        .prop("disabled", model.jiraLoading)
                        .on("click", Msg.SearchJira())
                        .children(
                          model.jiraLoading
                            ? [h.span.class("spinner"), h.span("Searching...")]
                            : "Search",
                        ),
                      h.button
                        .class("ghost-btn")
                        .prop("disabled", model.jiraLoading)
                        .attr("title", "Bypass cache and fetch fresh results from Jira")
                        .on("click", Msg.RefreshJira())
                        .children("Refresh"),
                    ),
                  ),
                  h.div.class("field").children(
                    h.span("Instant Filter (loaded issues)"),
                    h.input
                      .attr("placeholder", "Filter by key, summary, status, priority...")
                      .prop("value", model.jiraFilter)
                      .on("input", (ev) => Msg.SetJiraFilter({ filter: ev.value })),
                  ),
                  h.div.attr("style", "display: flex; gap: 10px; align-items: center;").children(
                    h.div
                      .class("field")
                      .attr("style", "flex: 1;")
                      .children(
                        h.span("Assign To Bot"),
                        h.select
                          .prop("value", model.jiraTargetBotId)
                          .on("change", (ev) => Msg.SetJiraTargetBot({ botId: ev.value }))
                          .children(
                            model.bots.map((b) =>
                              h.option
                                .key(b.id)
                                .attr("value", b.id)
                                .children(
                                  `${b.name} (${b.harness === "claude" ? "Claude" : "Gemini"})`,
                                ),
                            ),
                          ),
                      ),
                    h.div
                      .class("field")
                      .attr("style", "width: 170px;")
                      .children(
                        h.span("On Import"),
                        h.select
                          .prop("value", model.jiraAutoRun ? "run" : "queue")
                          .on("change", (ev) => Msg.SetJiraAutoRun({ autoRun: ev.value === "run" }))
                          .children(
                            h.option.attr("value", "queue").children("Queue only"),
                            h.option.attr("value", "run").children("Run immediately"),
                          ),
                      ),
                  ),
                  h.div.class("import-list").children(
                    model.jiraLoading
                      ? [0, 1, 2, 3].map((idx) =>
                          h.div
                            .key(`skel-${idx}`)
                            .class("jira-skeleton-row")
                            .children(
                              h.div.class("jira-skeleton-bar", "wide"),
                              h.div.class("jira-skeleton-bar", "narrow"),
                            ),
                        )
                      : filteredJira.length === 0
                        ? h.span
                            .attr("style", "color: var(--muted); font-size: 12px;")
                            .children("No matching Jira issues found.")
                        : filteredJira.map((issue) => {
                            const isImporting = model.jiraImportingKey === issue.key;
                            return h.div
                              .key(issue.key)
                              .class("import-row")
                              .children(
                                h.div
                                  .class("import-row-info")
                                  .children(
                                    h.div
                                      .class("import-row-title")
                                      .children(`[${issue.key}] ${issue.summary}`),
                                    h.div
                                      .class("import-row-sub")
                                      .children(
                                        `${issue.issueType} · ${issue.status} · ${issue.priority}`,
                                      ),
                                  ),
                                h.button
                                  .class("btn-allow")
                                  .prop("disabled", model.jiraImportingKey !== null)
                                  .on("click", Msg.ImportJiraIssue(issue))
                                  .children(
                                    isImporting
                                      ? [h.span.class("spinner"), h.span("Importing...")]
                                      : model.jiraAutoRun
                                        ? "Import & Run"
                                        : "Queue",
                                  ),
                              );
                          }),
                  ),
                  h.div
                    .class("modal-actions")
                    .children(
                      h.button
                        .class("ghost-btn")
                        .on("click", Msg.CloseJiraModal())
                        .children("Close"),
                    ),
                ),
            );
          })()
        : null,

      // Dispatch Task Modal
      model.showDispatchModal
        ? h.div.class("modal-backdrop").children(
            h.div.class("modal-card").children(
              h.h3("Dispatch Tracked Task"),
              h.div.class("field").children(
                h.span("Assign To Bot"),
                h.select
                  .prop("value", model.dispatchBotId)
                  .on("change", (ev) => Msg.SetDispatchField({ field: "botId", value: ev.value }))
                  .children(
                    model.bots.map((b) =>
                      h.option
                        .key(b.id)
                        .attr("value", b.id)
                        .children(`${b.name} (${b.harness === "claude" ? "Claude" : "Gemini"})`),
                    ),
                  ),
              ),
              h.div.class("field").children(
                h.span("Task Title"),
                h.input
                  .attr("placeholder", "e.g. Audit auth middleware")
                  .prop("value", model.dispatchTitle)
                  .on("input", (ev) => Msg.SetDispatchField({ field: "title", value: ev.value })),
              ),
              h.div.class("field").children(
                h.span("Instructions"),
                h.textarea
                  .attr("placeholder", "Describe the self-contained task...")
                  .prop("value", model.dispatchPrompt)
                  .on("input", (ev) => Msg.SetDispatchField({ field: "prompt", value: ev.value })),
              ),
              h.div
                .class("modal-actions")
                .children(
                  h.button
                    .class("ghost-btn")
                    .on("click", Msg.CloseDispatchModal())
                    .children("Cancel"),
                  h.button
                    .class("btn-allow")
                    .on("click", Msg.SubmitDispatchTask())
                    .children("Dispatch"),
                ),
            ),
          )
        : null,

      // Keyboard Shortcuts (Vim) Modal
      model.showHelpModal
        ? h.div.class("modal-backdrop").children(
            h.div
              .class("modal-card")
              .attr("style", "width: 560px;")
              .children(
                h.h3("Keyboard Shortcuts (Vim)"),
                h.div.class("kbd-grid").children(
                  (
                    [
                      ["j / k", "Move down / up (tasks or bots)"],
                      ["gg / G", "Jump to first / last item"],
                      ["Enter / l", "Expand task, open drawer, or focus chat"],
                      ["h / Esc", "Close drawer, collapse task, or exit Insert"],
                      ["gi / 1", "Go to Review Queue (Inbox)"],
                      ["gc / 2", "Go to 1-on-1 Chat"],
                      ["go / 3", "Go to 3D/2D Office Room"],
                      ["m", "Toggle global Minimum / Office mode"],
                      ["v", "Toggle 3D / 2D inside Office mode"],
                      ["i / a", "Enter Insert mode in chat composer"],
                      ["/", "Focus bot/project search"],
                      ["d / J / n", "Dispatch task / Import Jira / Hire bot"],
                      ["x / o", "Mark task Done/Reopen / Open bot chat"],
                      ["[ / ]", "Previous / Next task filter tab"],
                      ["?", "Toggle this shortcuts sheet"],
                    ] as const
                  ).map(([key, desc]) =>
                    h.div.key(key).class("kbd-row").children(h.kbd(key), h.span(desc)),
                  ),
                ),
                h.div
                  .class("modal-actions")
                  .children(
                    h.button
                      .class("ghost-btn")
                      .on("click", Msg.CloseHelpModal())
                      .children("Close (Esc)"),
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
