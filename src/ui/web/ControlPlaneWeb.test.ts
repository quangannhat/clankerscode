import { Effect, Schema } from "effect";
import { Router } from "effect/ui";
import { HtmlLocator } from "effect/ui/html/testing";
import { Tabs, TabsEvents } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import {
  HarnessCatalog,
  HarnessModelsFallback,
  HarnessModelsReady,
  HarnessUsageAvailable,
  HarnessUsageSnapshot,
  HarnessUsageUnavailable,
  ModelOption,
} from "../../harness/controlsSchema.ts";
import { type ThinkingLevel, ToolCallId, UsageWindow } from "../../harness/schema.ts";
import { STARTER_ROLES } from "../../orchestrator/roles.ts";
import {
  BotSessionOwner,
  ChatSession,
  OneOffSessionOwner,
  TaskCancelled,
  TaskFailed,
  ToolCallFailed,
  ToolCallSucceeded,
  ToolCallTrace,
  WorkTaskSessionOwner,
} from "../../orchestrator/schema.ts";
import { JiraKey } from "../../rpc/jira.ts";
import { RoutineId } from "../../routines/schema.ts";
import {
  botOf,
  button,
  chatOf,
  claudeBot,
  dispatchedTo,
  done,
  geminiBot,
  mainProject,
  openPage,
  runOf,
  running,
  text,
  textWithin,
  workTaskOf,
} from "../../testing/controlPlane.ts";
import {
  ArchiveChatSession,
  ControlPlaneMessage,
  DelegateTask,
  DeleteChatSession,
  ImportJiraIssues,
  LoadHarnessModels,
  LoadHarnessUsage,
  LoadTaskTrace,
  RemoveBot,
  ResetBotSession,
  SendToChatSession,
  UpdateBot,
  UpdateChatSession,
} from "../ControlPlaneLogic.ts";
import { AppRoute } from "../routes.ts";
import { Composer, ComposerEvents } from "./Composer.ts";
import { CreateDialog, CreateDialogEvents } from "./CreateDialog.ts";
import { JiraPanel, JiraPanelEvents } from "./JiraPanel.ts";
import { RolesDialog, RolesDialogEvents } from "./RolesDialog.ts";
import { RoutinesPage, RoutinesPageEvents } from "./RoutinesPage.ts";
import { WorkTaskEvents, WorkTaskView } from "./WorkTasks.ts";

const { role } = HtmlLocator;
const alert = role("alert");
const conversation = role("region", { name: "Tasks" });
const field = (name: string) => role("textbox", { name });
const isKeyed = Schema.is(Schema.Struct({ elementKey: Schema.String }));

/** Every class name used anywhere under a rendered node. */
const classesWithin = (node: Locator.Node): ReadonlyArray<string> => [
  ...(node.attrs?.["class"]?.split(" ") ?? []),
  ...(node.children ?? []).flatMap(classesWithin),
];
const pickTab = (value: string) => TabsEvents.Selected({ value, activationDirection: "none" });

describe("ControlPlaneWeb", () => {
  it("switches bots, each with its own message list, and sends the prompt", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, visit } = yield* openPage({ bots: [claudeBot, geminiBot] });
        // Its own list, so none inherits another's scroll
        const listKey = () => {
          const list = Locator.elements(s.root).find((n) => n.attrs?.["class"] === "messages");
          return isKeyed(list) ? list.elementKey : undefined;
        };
        expect(listKey()).toBe(claudeBot.id);
        visit(button("Gemini Bot (Gemini)"));
        expect(listKey()).toBe(geminiBot.id);

        s.childEmit(Composer, geminiBot.id, ComposerEvents.Changed({ prompt: "Audit module" }))
          .childEmit(Composer, geminiBot.id, ComposerEvents.Submitted())
          .expectExact(DelegateTask.make({ botId: geminiBot.id, prompt: text("Audit module") }))
          .resolve(DelegateTask, ControlPlaneMessage.CommandFailed({ message: "Offline" }))
          .expect(alert)
          .toHaveText("Offline");
      }).pipe(Effect.scoped),
    ));

  it("adds a bot to the sidebar and selects it; its group folds away", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, land } = yield* openPage();
        s.childEmit(Tabs, "sidebar", pickTab("tasks"));
        land().expect(field("Prompt")).toBeAbsent();
        s.childEmit(Tabs, "sidebar", pickTab("sessions"));
        land().click(button("+ New in clankerscode"));

        const bot = botOf({ ...claudeBot, id: "proj-main-reviewer", name: "@reviewer" });
        s.childEmit(CreateDialog, CreateDialogEvents.BotRegistered({ bot }));
        const card = button("@reviewer (Claude)");
        land().expect(card).toHaveAttribute("aria-pressed", "true");
        const group = button(/^▾?▸?\s*Bots(?! \()/);
        s.click(group).expect(card).toBeAbsent();
        s.click(group).expect(card).toExist();
      }).pipe(Effect.scoped),
    ));

  it("opens the Jira panel for a project, and keeps it open while there's more to say", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, land } = yield* openPage();
        const picked = JiraKey.make("ABC-2");
        const dialog = role("dialog", { name: "Find Jira work for clankerscode" });
        const open = button("Find Jira work for clankerscode");
        s.childEmit(Tabs, "sidebar", pickTab("tasks"));
        land().click(open).expect(dialog).toExist();
        s.childEmit(JiraPanel, mainProject.id, JiraPanelEvents.Cancelled())
          .expect(dialog)
          .toBeAbsent();

        s.click(open)
          .childEmit(JiraPanel, mainProject.id, JiraPanelEvents.Picked({ keys: [picked] }))
          .childEmit(JiraPanel, mainProject.id, JiraPanelEvents.Submitted())
          .resolve(
            ImportJiraIssues,
            ControlPlaneMessage.JiraIssuesImported({
              projectId: mainProject.id,
              result: { imported: [], alreadyImported: [picked] },
            }),
          )
          .expect(dialog)
          .toExist();
        s.childEmit(JiraPanel, mainProject.id, JiraPanelEvents.Failed({ message: "no links" }))
          .expect(Locator.text("no links"))
          .toExist();
      }).pipe(Effect.scoped),
    ));

  it("keeps bot cards to avatar, name, status, role and model, and follows role changes", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const builder = botOf({
          ...claudeBot,
          name: "@builder",
          role: { _tag: "Shared", roleId: "builder" },
        });
        const tinkerer = botOf({ ...claudeBot, id: "bot-tinkerer", name: "tinkerer" });
        const { s } = yield* openPage({
          bots: [builder, tinkerer],
          workTasks: [workTaskOf("wt-1", "Wire the flux", { assignedBotId: builder.id })],
          tasks: [
            runOf(
              "task-old",
              builder.id,
              TaskFailed.make({ prompt: text("Old"), error: "boom", output: "" }),
            ),
            runOf("task-run", builder.id, running("Wire it")),
          ],
        });
        const card = button("@builder (Claude)");
        for (const part of [/Builder/, /working/, /claude-sonnet-5-6/]) {
          s.expect(card).toHaveText(part);
        }
        // Small cards: no current work, last message or run stats.
        expect(textWithin(s.get(card))).not.toMatch(/Wire|shipped|per task/i);
        // Builders wear the hard hat; bots without a shared role wear nothing.
        expect(classesWithin(s.get(card))).toContain("clanker-gear-builder");
        const plain = s.get(button("tinkerer (Claude)"));
        expect(textWithin(plain)).not.toMatch(/Custom role|Freelancer/);
        expect(classesWithin(plain).some((c) => c.startsWith("clanker-gear"))).toBe(false);

        const saved = STARTER_ROLES.find((r) => r.id === "builder");
        if (!saved) return yield* Effect.die("roles");
        s.click(button("Roles"))
          .childEmit(
            RolesDialog,
            RolesDialogEvents.Saved({ role: { ...saved, shortName: "Smith" } }),
          )
          .expect(card)
          .toHaveText(/Smith/);
        s.childEmit(RolesDialog, RolesDialogEvents.Removed({ roleId: saved.id }))
          .expect(card)
          .toHaveText(/Missing role/);
      }).pipe(Effect.scoped),
    ));

  it("starts, uses and closes a one-off chat, and resets a bot's session but not its worker's", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const own = chatOf("sess-bot-1", "unused", {
          owner: BotSessionOwner.make({ botId: claudeBot.id }),
          contextUsage: { usedTokens: 42_000, maxTokens: 200_000 },
        });
        // A worker of the same bot, used more recently than its own conversation
        const workTask = workTaskOf("wt-1", "Side job", {
          assignedBotId: claudeBot.id,
          activity: [dispatchedTo(claudeBot.id, "task-worker")],
        });
        const worker = chatOf("sess-worker", "unused", {
          owner: WorkTaskSessionOwner.make({ botId: claudeBot.id, workTaskId: workTask.id }),
          contextUsage: { usedTokens: 9_000, maxTokens: 200_000 },
          updatedAt: 2,
        });
        const { s, land } = yield* openPage({
          chatSessions: [own, worker],
          workTasks: [workTask],
          tasks: [
            runOf(
              "task-worker",
              { _tag: "Bot", botId: claudeBot.id, chatSessionId: worker.id },
              running(),
            ),
          ],
        });
        // The header meters the bot's own conversation, where a typed message goes
        s.expect(role("status", { name: "Context 42k / 200k (21%)" })).toExist();
        s.expect(role("article")).toHaveText(/Delegated by .*worker/);
        s.click(button("Reset session"))
          .expectExact(ResetBotSession.make({ botId: claudeBot.id }))
          .resolve(ResetBotSession, ControlPlaneMessage.CommandSucceeded());

        const chat = chatOf("sess-oneoff-1", "Quick triage", { createdAt: 2, updatedAt: 2 });
        s.click(button("+ New in clankerscode")).childEmit(
          CreateDialog,
          CreateDialogEvents.SessionCreated({ session: chat }),
        );
        land()
          .expect(role("region", { name: "One-off" }))
          .toExist();
        s.childEmit(Composer, chat.id, ComposerEvents.Changed({ prompt: "Explain this" }))
          .childEmit(Composer, chat.id, ComposerEvents.Submitted())
          .expectExact(
            SendToChatSession.make({ chatSessionId: chat.id, prompt: text("Explain this") }),
          )
          .resolve(SendToChatSession, ControlPlaneMessage.CommandSucceeded());

        // Closing it falls back to the bot
        s.click(button("Close chat"))
          .expectExact(ArchiveChatSession)
          .resolve(
            ArchiveChatSession,
            ControlPlaneMessage.ChatSessionArchived({
              session: ChatSession.make({ ...chat, archived: true, updatedAt: 3 }),
            }),
          )
          .expect(button("Claude Bot (Claude)"))
          .toHaveAttribute("aria-pressed", "true");
      }).pipe(Effect.scoped),
    ));

  it("renames, re-models and deletes a bot or chat from its header", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const chat = chatOf("sess-1", "Scratch");
        const { s, visit } = yield* openPage({ chatSessions: [chat] });
        const form = role("form", { name: "Edit Claude Bot" });
        s.click(button("Edit Claude Bot"))
          .type(field("Name"), "@renamed")
          .change(role("combobox", { name: "Model" }), "Gemini/gemini-helium")
          .expect(form)
          .toHaveText(/Gemini starts a fresh context/);
        s.type(field("Notes"), "Be brief.").click(button("Save")).expectExact(UpdateBot);
        const target = { _tag: "Gemini", model: "gemini-helium" };
        expect(s.pending[0]?.command.args).toEqual({
          input: {
            botId: claudeBot.id,
            name: "@renamed",
            target,
            notes: { before: "", after: "Be brief." },
          },
        });
        const bot = botOf({ ...claudeBot, name: "@renamed", target });
        s.resolve(UpdateBot, ControlPlaneMessage.BotUpdated({ bot })).expect(form).toBeAbsent();

        // Deleting asks first, and leaves nothing selected
        s.click(button("Delete @renamed"))
          .expect(role("group", { name: "Delete @renamed?" }))
          .toExist();
        s.click(button("Delete"))
          .expectExact(RemoveBot.make({ botId: bot.id }))
          .resolve(RemoveBot, ControlPlaneMessage.BotRemoved({ botId: bot.id }))
          .expect(button("@renamed (Gemini)"))
          .toBeAbsent();

        visit(button("Scratch (one-off Claude)"));
        s.click(button("Edit Scratch"))
          .type(field("Name"), "Triage")
          .click(button("Save"))
          .expectExact(
            UpdateChatSession.make({
              input: { chatSessionId: chat.id, title: text("Triage"), target: chat.target },
            }),
          )
          .resolve(
            UpdateChatSession,
            ControlPlaneMessage.ChatSessionEdited({
              session: { ...chat, owner: OneOffSessionOwner.make({ title: text("Triage") }) },
            }),
          );
        s.click(button("Delete Triage"))
          .click(button("Delete"))
          .expectExact(DeleteChatSession.make({ chatSessionId: chat.id }))
          .resolve(
            DeleteChatSession,
            ControlPlaneMessage.ChatSessionDeleted({ chatSessionId: chat.id }),
          )
          .expect(button("Triage (one-off Claude)"))
          .toBeAbsent();
        s.expect(conversation).toHaveText(/Select a bot or start a one-off chat/);
      }).pipe(Effect.scoped),
    ));

  it("keeps the picked routine in the URL, and hands its errors to the shared banner", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const nightly = RoutineId.make("nightly");
        const { s, land, visit } = yield* openPage();
        visit(button("Routines"));
        // The page picks the first by itself: no step to go back through
        const route = AppRoute.Routines({ search: { routine: nightly } });
        s.childEmit(RoutinesPage, RoutinesPageEvents.Selected({ routineId: nightly }))
          .resolve(Router.Replace, "navigated")
          .subscription("effect/ui/Router", ControlPlaneMessage.ChangedRoute({ route }));
        s.childEmit(RoutinesPage, RoutinesPageEvents.Reported({ error: "exit 1" }));
        // Going elsewhere leaves it behind
        visit(button(/clankerscode/))
          .expect(alert)
          .toBeAbsent();
        s.click(button("Routines"));
        expect(s.pending[0]?.command.args).toEqual({ route });
        land();
      }).pipe(Effect.scoped),
    ));

  it("shows the task in the URL, takes its changes, and opens the runs behind it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const workTask = workTaskOf("wt-1", "Add trace drawer", { status: "in_review" });
        const params = { projectId: mainProject.id };
        const run = runOf("task-1", claudeBot.id, done());
        const { s, land } = yield* openPage(
          {
            bots: [geminiBot, claudeBot],
            workTasks: [workTask, workTaskOf("wt-2", "Busy work")],
            tasks: [run],
          },
          AppRoute.Project({ params, search: { tab: "tasks", task: workTask.id } }),
        );
        const details = button(/Add trace drawer/);
        s.expect(details).toHaveAttribute("aria-pressed", "true");
        s.childEmit(
          WorkTaskView,
          workTask.id,
          WorkTaskEvents.Saved({ workTask: { ...workTask, status: "done", updatedAt: 2 } }),
        )
          .expect(details)
          .toHaveText(/done/i);

        s.childEmit(WorkTaskView, workTask.id, WorkTaskEvents.OpenedRun({ taskId: run.id }));
        land().expect(button("Claude Bot (Claude)")).toHaveAttribute("aria-pressed", "true");
      }).pipe(Effect.scoped),
    ));

  it("loads a finished run's tool calls when opened, and shows what stopped runs got to", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = runOf("task-done", claudeBot.id, done(), { toolCount: 2 });
        const { s } = yield* openPage({
          tasks: [
            run,
            runOf(
              "task-failed",
              claudeBot.id,
              TaskFailed.make({
                prompt: text("Run tests"),
                output: "Partial before crash",
                error: "Process exited 1",
              }),
            ),
            runOf(
              "task-cancelled",
              claudeBot.id,
              TaskCancelled.make({ prompt: text("Long job"), output: "Partial before cancel" }),
            ),
          ],
        });
        expect(s.pending).toHaveLength(0);
        for (const part of ["Partial before crash", "exited 1", "Partial before cancel"]) {
          expect(textWithin(s.get(conversation))).toContain(part);
        }
        expect(textWithin(s.get(conversation))).toContain("Cancelled");

        s.click(button(/2 tool calls/))
          .expectExact(LoadTaskTrace.make({ taskId: run.id }))
          .resolve(
            LoadTaskTrace,
            ControlPlaneMessage.LoadedTaskTrace({
              taskId: run.id,
              traces: [
                ToolCallTrace.make({
                  toolCallId: ToolCallId.make("tc-1"),
                  name: text("Read"),
                  input: { text: "src/main.ts", clipped: false },
                  outcome: ToolCallSucceeded.make({
                    detail: { text: "const x = 1;", clipped: true },
                  }),
                }),
                ToolCallTrace.make({
                  toolCallId: ToolCallId.make("tc-2"),
                  name: text("Bash"),
                  input: { text: "false", clipped: false },
                  outcome: ToolCallFailed.make({
                    error: { text: "command failed", clipped: false },
                  }),
                }),
              ],
            }),
          );
        const read = button("✓ Read");
        const readDetails = role("region", { name: "Read details" });
        s.expect(read).toHaveAttribute("aria-expanded", "false");
        s.expect(readDetails).toBeAbsent();
        s.click(read).expect(read).toHaveAttribute("aria-expanded", "true");
        for (const part of [/src\/main\.ts/, /const x = 1;/, /clipped/]) {
          s.expect(readDetails).toHaveText(part);
        }
        s.click(button("✕ Bash"))
          .expect(role("region", { name: "Bash details" }))
          .toHaveText(/false.*command failed/);
        s.click(read).expect(readDetails).toBeAbsent();
      }).pipe(Effect.scoped),
    ));

  it("groups models by subscription, and flags missing models and clamped thinking", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const withModel = (id: string, name: string, model: string, thinkingLevel: string) =>
          botOf({ ...claudeBot, id, name, target: { _tag: "Claude", model, thinkingLevel } });
        const { s, visit } = yield* openPage({
          bots: [
            withModel("bot-old", "@old", "claude-retired-3", "max"),
            withModel("bot-clamped", "@clamped", "claude-opus-4-6", "xhigh"),
          ],
        });
        const model = (
          id: string,
          displayName: string,
          supportedThinkingLevels: ReadonlyArray<ThinkingLevel>,
        ) =>
          ModelOption.make({
            id: text(id),
            displayName: text(displayName),
            supportedThinkingLevels,
          });
        const catalog = HarnessCatalog.make({
          claude: HarnessModelsReady.make({
            models: [model("claude-opus-4-6", "Opus 4.6", ["low", "medium", "high", "max"])],
            fetchedAt: 1000,
          }),
          gemini: HarnessModelsFallback.make({
            models: [model("claude-opus-5-5", "Claude Opus 5.5", ["low", "medium", "high"])],
            reason: text("Sign in with Google in agy to load this data."),
            fetchedAt: 1000,
          }),
          opencode: HarnessModelsReady.make({ models: [], fetchedAt: 1000 }),
        });
        s.click(button("Edit @old"))
          .click(button("Refresh models"))
          .expectExact(LoadHarnessModels.make({ refresh: true }))
          .resolve(LoadHarnessModels, ControlPlaneMessage.LoadedHarnessModels({ catalog }))
          .expect(conversation)
          .toHaveText(/Model no longer offered/);

        visit(button("@clamped (Claude)"))
          .expect(conversation)
          .toHaveText(/high \(from xhigh\)/);
        s.click(button("Edit @clamped"));
        const groups = (s.get(role("combobox", { name: "Model" })).children ?? []).filter(
          (child) => child.tag === "optgroup",
        );
        expect(groups.map((group) => group.attrs?.["label"])).toEqual([
          "Claude subscription",
          "Google subscription (Antigravity)",
          "OpenCode",
        ]);
        expect(groups.map(textWithin)[1]).toContain("Claude Opus 5.5");
        const thinking = s.get(role("combobox", { name: "Thinking" })).children ?? [];
        expect(thinking.map((option) => option.attrs?.["value"])).toEqual([
          "low",
          "medium",
          "high",
          "max",
        ]);
      }).pipe(Effect.scoped),
    ));

  it("shows each subscription's usage, and warns elsewhere once a limit is near", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, visit } = yield* openPage();
        const checkedAt = Date.parse("2026-12-29T13:00:00Z");
        visit(button("Usage & limits"))
          .expectExact(LoadHarnessUsage.make({ refresh: true }))
          .resolve(
            LoadHarnessUsage,
            ControlPlaneMessage.LoadedHarnessUsage({
              usage: HarnessUsageSnapshot.make({
                claude: HarnessUsageAvailable.make({
                  windows: [
                    UsageWindow.make({
                      id: text("five_hour"),
                      label: text("5-hour session"),
                      usedPercent: 86,
                      resetsAt: Date.parse("2026-12-29T18:00:00Z"),
                      limitHit: false,
                    }),
                  ],
                  plan: text("Team"),
                  checkedAt,
                }),
                gemini: HarnessUsageUnavailable.make({
                  reason: text("Sign in with Google in agy to load this data."),
                  checkedAt,
                }),
              }),
            }),
          );
        const page = textWithin(s.get(role("region", { name: "Usage & limits" })));
        for (const part of [
          "Claude subscription",
          "Team",
          "86% used",
          "Google subscription (Antigravity)",
          "Unavailable",
          "Sign in with Google",
        ]) {
          expect(page).toContain(part);
        }
        const warning = role("status", { name: "Usage limit warning" });
        s.expect(warning).toBeAbsent();
        visit(button("clankerscode"))
          .expect(warning)
          .toHaveText(/Claude 5-hour session at 86%.*resets/);
      }).pipe(Effect.scoped),
    ));
});
