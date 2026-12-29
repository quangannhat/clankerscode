import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Story, type Locator } from "effect/ui/testing";
import {
  ClaudeModel,
  GeminiModel,
  NonBlankString,
  SessionId,
  ToolCallId,
} from "../../harness/schema.ts";
import { STARTER_ROLES } from "../../orchestrator/roles.ts";
import {
  BotConfig,
  BotId,
  BotOwnRole,
  BotSessionOwner,
  ChatSession,
  ChatSessionId,
  ForkedFromBot,
  ForkedFromOneOff,
  InheritedTurnOrigin,
  OneOffSessionOwner,
  ProjectConfig,
  ProjectId,
  TaskDone,
  TaskId,
  TaskOneOffOwner,
  TaskRecord,
  TaskRunning,
  ToolCallSucceeded,
  ToolCallTrace,
} from "../../orchestrator/schema.ts";
import {
  ControlPlaneLogic,
  ControlPlaneMessage,
  ForkChatSession,
  LoadSnapshot,
  LoadTaskTrace,
} from "../ControlPlaneLogic.ts";
import { ControlPlaneWeb } from "./ControlPlaneWeb.ts";

const project = ProjectConfig.make({
  id: ProjectId.make("proj-ui-fork"),
  name: NonBlankString.make("clankerscode"),
  cwd: NonBlankString.make("/tmp/project"),
});

const bot = BotConfig.make({
  id: BotId.make("bot-builder"),
  projectId: project.id,
  name: NonBlankString.make("@builder"),
  target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
  role: BotOwnRole.make({ mode: "default", workerSetup: "slim" }),
  notes: "",
});

const textWithin = (node: Locator.Node): string =>
  (node.text ?? "") + (node.children ?? []).map(textWithin).join("");

describe("ControlPlaneWeb forking", () => {
  it("disables Fork before a session exists and while a turn is running, with the reason", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        // 1. Bot with no harness session yet.
        const noSession = yield* HtmlScene.make(ControlPlaneWeb, {});
        noSession.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [project],
            bots: [bot],
            chatSessions: [],
            workTasks: [],
            tasks: [],
          }),
        );
        const forkBtn = HtmlLocator.role("button", { name: "Fork" });
        noSession.expect(forkBtn).toBeDisabled();
        expect(noSession.get(forkBtn).attrs?.["title"]).toContain("Send a message first");

        // 2. Bot with an open session that is currently running a turn.
        const botSession = ChatSession.make({
          id: ChatSessionId.make("sess-bot-1"),
          projectId: project.id,
          owner: BotSessionOwner.make({ botId: bot.id }),
          target: {
            _tag: "Claude",
            model: ClaudeModel.make("claude-sonnet-5-6"),
            sessionId: SessionId.make("claude-s1"),
          },
          cwd: project.cwd,
          mode: "default",
          setup: "full",
          archived: false,
          createdAt: 1,
          updatedAt: 1,
        });
        const runningTask = TaskRecord.make({
          id: TaskId.make("task-1"),
          owner: { _tag: "Bot", botId: bot.id, chatSessionId: botSession.id },
          state: TaskRunning.make({
            prompt: NonBlankString.make("Working"),
            sessionId: SessionId.make("claude-s1"),
          }),
        });
        const busyScene = yield* HtmlScene.make(ControlPlaneWeb, {});
        busyScene.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [project],
            bots: [bot],
            chatSessions: [botSession],
            workTasks: [],
            tasks: [runningTask],
          }),
        );
        busyScene.expect(forkBtn).toBeDisabled();
        expect(busyScene.get(forkBtn).attrs?.["title"]).toContain("Wait for the current turn");

        // 3. Bot switched to a different harness since its last session -> Fork disabled until a turn runs.
        const switchedBot = BotConfig.make({
          ...bot,
          target: { _tag: "Gemini", model: GeminiModel.make("gemini-4-neon") },
        });
        const switchedScene = yield* HtmlScene.make(ControlPlaneWeb, {});
        switchedScene.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [project],
            bots: [switchedBot],
            chatSessions: [botSession],
            workTasks: [],
            tasks: [],
          }),
        );
        switchedScene.expect(forkBtn).toBeDisabled();
        expect(switchedScene.get(forkBtn).attrs?.["title"]).toContain("Send a message first");
      }).pipe(Effect.scoped),
    );
  });

  it("forks a bot conversation into a selected one-off chat, marks inherited turns, and opens tool traces", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const botSession = ChatSession.make({
          id: ChatSessionId.make("sess-bot-1"),
          projectId: project.id,
          owner: BotSessionOwner.make({ botId: bot.id }),
          target: {
            _tag: "Claude",
            model: ClaudeModel.make("claude-sonnet-5-6"),
            sessionId: SessionId.make("claude-s1"),
          },
          cwd: project.cwd,
          mode: "default",
          setup: "full",
          archived: false,
          createdAt: 1,
          updatedAt: 1,
        });
        const doneTask = TaskRecord.make({
          id: TaskId.make("task-1"),
          owner: { _tag: "Bot", botId: bot.id, chatSessionId: botSession.id },
          state: TaskDone.make({
            prompt: NonBlankString.make("Remember mango"),
            output: "Noted mango.",
            answerStart: 0,
            sessionId: SessionId.make("claude-s1"),
          }),
          toolCount: 1,
        });

        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [project],
            bots: [bot],
            chatSessions: [botSession],
            workTasks: [],
            tasks: [doneTask],
          }),
        );

        const forkBtn = HtmlLocator.role("button", { name: "Fork" });
        expect(s.get(forkBtn).attrs?.["disabled"]).toBeUndefined();
        s.click(forkBtn).expectExact(ForkChatSession);
        expect(s.pending[0]?.command.args).toEqual({ chatSessionId: botSession.id });

        const forkedSession = ChatSession.make({
          id: ChatSessionId.make("sess-fork-1"),
          projectId: project.id,
          owner: OneOffSessionOwner.make({ title: NonBlankString.make("Fork of @builder") }),
          target: {
            _tag: "Claude",
            model: ClaudeModel.make("claude-sonnet-5-6"),
            sessionId: SessionId.make("claude-fork-1"),
          },
          cwd: project.cwd,
          mode: "default",
          setup: "full",
          forkedFrom: ForkedFromBot.make({
            sourceSessionId: botSession.id,
            sourceBotId: bot.id,
            sourceName: bot.name,
            forkedAt: 2,
          }),
          archived: false,
          createdAt: 2,
          updatedAt: 2,
        });
        const copiedTask = TaskRecord.make({
          id: TaskId.make("fork-sess-fork-1-1"),
          owner: TaskOneOffOwner.make({ chatSessionId: forkedSession.id }),
          state: TaskDone.make({
            prompt: NonBlankString.make("Remember mango"),
            output: "Noted mango.",
            answerStart: 0,
            sessionId: SessionId.make("claude-s1"),
          }),
          toolCount: 1,
          inheritedFrom: InheritedTurnOrigin.make({
            sourceTaskId: doneTask.id,
            sourceSessionId: botSession.id,
            sourceName: bot.name,
          }),
        });
        s.resolve(
          ForkChatSession,
          ControlPlaneMessage.ChatSessionForked({
            session: forkedSession,
            copiedTasks: [copiedTask],
          }),
        );

        const forkCard = HtmlLocator.role("button", {
          name: "Fork of @builder (one-off Claude)",
        });
        expect(s.get(forkCard).attrs?.["aria-pressed"]).toBe("true");
        expect(textWithin(s.get(HtmlLocator.role("note")))).toContain(
          "Both conversations share the same project files.",
        );
        s.expect(HtmlLocator.role("separator", { name: "Forked from @builder" })).toExist();
        expect(textWithin(s.get(HtmlLocator.role("article")))).toContain("From @builder");

        // Tool trace on the inherited turn still opens via LoadTaskTrace.
        const traceBtn = HtmlLocator.role("button", { name: "▸ 1 tool call" });
        s.click(traceBtn).expectExact(LoadTaskTrace);
        expect(s.pending[0]?.command.args).toEqual({ taskId: copiedTask.id });
        s.resolve(
          LoadTaskTrace,
          ControlPlaneMessage.LoadedTaskTrace({
            taskId: copiedTask.id,
            traces: [
              ToolCallTrace.make({
                toolCallId: ToolCallId.make("tc-1"),
                name: NonBlankString.make("Read"),
                input: { text: "README.md", clipped: false },
                outcome: ToolCallSucceeded.make({
                  detail: { text: "# clankerscode", clipped: false },
                }),
              }),
            ],
          }),
        );
        s.expect(HtmlLocator.role("button", { name: "✓ Read" })).toExist();
      }).pipe(Effect.scoped),
    );
  });

  it("supports forking a one-off chat and degrades cleanly when the original session is gone", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});

        const forkOfDeleted = ChatSession.make({
          id: ChatSessionId.make("sess-fork-orphan"),
          projectId: project.id,
          owner: OneOffSessionOwner.make({ title: NonBlankString.make("Fork of Deleted chat") }),
          target: {
            _tag: "Gemini",
            model: GeminiModel.make("gemini-4-neon"),
            sessionId: SessionId.make("gem-fork-1"),
          },
          cwd: project.cwd,
          mode: "plan",
          setup: "full",
          forkedFrom: ForkedFromOneOff.make({
            sourceSessionId: ChatSessionId.make("sess-deleted"),
            sourceName: NonBlankString.make("Deleted chat"),
            forkedAt: 5,
          }),
          archived: false,
          createdAt: 5,
          updatedAt: 5,
        });
        const ownTurn = TaskRecord.make({
          id: TaskId.make("task-2"),
          owner: TaskOneOffOwner.make({ chatSessionId: forkOfDeleted.id }),
          state: TaskDone.make({
            prompt: NonBlankString.make("Continue here"),
            output: "Continuing.",
            answerStart: 0,
            sessionId: SessionId.make("gem-fork-1"),
          }),
          toolCount: 0,
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [project],
            bots: [],
            chatSessions: [forkOfDeleted],
            workTasks: [],
            tasks: [ownTurn],
          }),
        );

        s.click(HtmlLocator.role("button", { name: "Fork of Deleted chat (one-off Gemini)" }));
        const noteText = textWithin(s.get(HtmlLocator.role("note")));
        expect(noteText).toContain("Forked from Deleted chat.");
        expect(noteText).toContain("Both conversations share the same project files.");
        const forkBtn = HtmlLocator.role("button", { name: "Fork" });
        expect(s.get(forkBtn).attrs?.["disabled"]).toBeUndefined();
        s.click(forkBtn).expectExact(ForkChatSession);
        expect(s.pending[0]?.command.args).toEqual({ chatSessionId: forkOfDeleted.id });
        s.resolve(
          ForkChatSession,
          ControlPlaneMessage.CommandFailed({ message: "Harness fork failed" }),
        );
        s.expect(HtmlLocator.role("alert")).toHaveText("Harness fork failed");
      }).pipe(Effect.scoped),
    );
  });

  it("selects the forked session and expands the one-off sidebar group in ControlPlaneLogic", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* Story.make(ControlPlaneLogic, {});
        const src = ChatSession.make({
          id: ChatSessionId.make("sess-1"),
          projectId: project.id,
          owner: OneOffSessionOwner.make({ title: NonBlankString.make("Original") }),
          target: {
            _tag: "Claude",
            model: ClaudeModel.make("claude-sonnet-5-6"),
            sessionId: SessionId.make("c-1"),
          },
          cwd: project.cwd,
          mode: "default",
          setup: "full",
          archived: false,
          createdAt: 1,
          updatedAt: 1,
        });
        const forked = ChatSession.make({
          id: ChatSessionId.make("sess-2"),
          projectId: project.id,
          owner: OneOffSessionOwner.make({ title: NonBlankString.make("Fork of Original") }),
          target: {
            _tag: "Claude",
            model: ClaudeModel.make("claude-sonnet-5-6"),
            sessionId: SessionId.make("c-2"),
          },
          cwd: project.cwd,
          mode: "default",
          setup: "full",
          forkedFrom: ForkedFromOneOff.make({
            sourceSessionId: src.id,
            sourceName: NonBlankString.make("Original"),
            forkedAt: 2,
          }),
          archived: false,
          createdAt: 2,
          updatedAt: 2,
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            roles: STARTER_ROLES,
            projects: [project],
            bots: [bot],
            chatSessions: [src],
            workTasks: [],
            tasks: [],
          }),
        );
        s.send(ControlPlaneMessage.ToggledSidebarGroup({ group: "one_off" }));
        expect(s.model.collapsedSidebarGroups).toContain("one_off");

        // Editing or looking elsewhere when the fork arrives: it is listed, and nothing else moves.
        const forkArrives = () =>
          s
            .send(ControlPlaneMessage.RequestedForkSession({ chatSessionId: src.id }))
            .resolve(
              ForkChatSession,
              ControlPlaneMessage.ChatSessionForked({ session: forked, copiedTasks: [] }),
            );
        s.send(ControlPlaneMessage.SelectedBot({ botId: bot.id }));
        forkArrives();
        expect(s.model.selection).toEqual({ _tag: "Bot", botId: bot.id });
        expect(s.model.chatSessions.map((c) => c.id)).toContain(forked.id);
        s.send(ControlPlaneMessage.SelectedChatSession({ chatSessionId: src.id }))
          .send(
            ControlPlaneMessage.StartedEditing({
              item: { _tag: "ChatSession", chatSessionId: src.id },
            }),
          )
          .send(ControlPlaneMessage.ChangedEditName({ value: "Half-typed" }));
        forkArrives();
        expect(s.model.itemEdit).toMatchObject({ _tag: "Editing", name: "Half-typed" });
        expect(s.model.selection).toEqual({ _tag: "ChatSession", chatSessionId: src.id });

        s.send(ControlPlaneMessage.CancelledEdit()).send(
          ControlPlaneMessage.SelectedTab({ tab: "tasks" }),
        );
        forkArrives();
        expect(s.model.sidebarTab).toBe("tasks");
        expect(s.model.selection).toEqual({ _tag: "ChatSession", chatSessionId: src.id });

        // Still on the source: open the fork.
        s.send(ControlPlaneMessage.SelectedTab({ tab: "sessions" })).send(
          ControlPlaneMessage.ToggledSidebarGroup({ group: "one_off" }),
        );
        s.send(ControlPlaneMessage.RequestedForkSession({ chatSessionId: src.id }))
          .expectExact(ForkChatSession)
          .resolve(
            ForkChatSession,
            ControlPlaneMessage.ChatSessionForked({ session: forked, copiedTasks: [] }),
          );

        expect(s.model.selection).toEqual({ _tag: "ChatSession", chatSessionId: forked.id });
        expect(s.model.collapsedSidebarGroups).not.toContain("one_off");
      }).pipe(Effect.scoped),
    );
  });
});
