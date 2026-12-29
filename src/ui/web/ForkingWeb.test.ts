import { Effect } from "effect";
import { HtmlLocator } from "effect/ui/html/testing";
import { describe, expect, it } from "vitest";
import { SessionId, ToolCallId } from "../../harness/schema.ts";
import {
  BotSessionOwner,
  type ChatSession,
  ChatSessionId,
  ForkedFromBot,
  ForkedFromOneOff,
  InheritedTurnOrigin,
  OneOffSessionOwner,
  TaskOneOffOwner,
  ToolCallSucceeded,
  ToolCallTrace,
} from "../../orchestrator/schema.ts";
import {
  botOf,
  button,
  chatOf,
  claudeBot,
  done,
  geminiBot,
  openPage,
  openStory,
  runOf,
  running,
  text,
  textWithin,
} from "../../testing/controlPlane.ts";
import {
  ControlPlaneMessage,
  ForkChatSession,
  goTo,
  ItemEditClosed,
  ItemEditing,
  LoadTaskTrace,
  shownIn,
} from "../ControlPlaneLogic.ts";

const { role } = HtmlLocator;
const fork = button("Fork");

const botSession = chatOf("sess-bot-1", "unused", {
  owner: BotSessionOwner.make({ botId: claudeBot.id }),
});
const botOwner = { _tag: "Bot", botId: claudeBot.id, chatSessionId: botSession.id } as const;

describe("forking", () => {
  it("disables Fork before a session exists, on another harness and mid-turn, with the reason", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const reason = Effect.fnUntraced(function* (snapshot: Parameters<typeof openPage>[0]) {
          const { s } = yield* openPage(snapshot);
          s.expect(fork).toBeDisabled();
          return s.get(fork).attrs?.["title"];
        });
        expect(yield* reason({})).toContain("Send a message first");
        expect(
          yield* reason({
            chatSessions: [botSession],
            tasks: [runOf("task-1", botOwner, running())],
          }),
        ).toContain("Wait for the current turn");
        // Switched to another harness since its last session: nothing to fork until a turn runs.
        const switched = botOf({ ...claudeBot, target: geminiBot.target });
        expect(yield* reason({ bots: [switched], chatSessions: [botSession] })).toContain(
          "Send a message first",
        );
      }).pipe(Effect.scoped),
    ));

  it("forks a bot conversation into a one-off chat, marks inherited turns, and opens tool traces", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const turn = runOf("task-1", botOwner, done("Noted mango."), { toolCount: 1 });
        const { s, land } = yield* openPage({ chatSessions: [botSession], tasks: [turn] });
        s.click(fork).expectExact(ForkChatSession.make({ chatSessionId: botSession.id }));

        const session = chatOf("sess-fork-1", "Fork of Claude Bot", {
          forkedFrom: ForkedFromBot.make({
            sourceSessionId: botSession.id,
            sourceBotId: claudeBot.id,
            sourceName: claudeBot.name,
            forkedAt: 2,
          }),
        });
        const copied = runOf(
          "fork-sess-fork-1-1",
          TaskOneOffOwner.make({ chatSessionId: session.id }),
          turn.state,
          {
            toolCount: 1,
            inheritedFrom: InheritedTurnOrigin.make({
              sourceTaskId: turn.id,
              sourceSessionId: botSession.id,
              sourceName: claudeBot.name,
            }),
          },
        );
        s.resolve(
          ForkChatSession,
          ControlPlaneMessage.ChatSessionForked({ session, copiedTasks: [copied] }),
        );
        land();
        s.expect(button("Fork of Claude Bot (one-off Claude)")).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        expect(textWithin(s.get(role("note")))).toContain(
          "Both conversations share the same project files.",
        );
        s.expect(role("separator", { name: "Forked from Claude Bot" })).toExist();
        expect(textWithin(s.get(role("article")))).toContain("From Claude Bot");

        s.click(button("▸ 1 tool call"))
          .expectExact(LoadTaskTrace.make({ taskId: copied.id }))
          .resolve(
            LoadTaskTrace,
            ControlPlaneMessage.LoadedTaskTrace({
              taskId: copied.id,
              traces: [
                ToolCallTrace.make({
                  toolCallId: ToolCallId.make("tc-1"),
                  name: text("Read"),
                  input: { text: "README.md", clipped: false },
                  outcome: ToolCallSucceeded.make({
                    detail: { text: "# clankerscode", clipped: false },
                  }),
                }),
              ],
            }),
          )
          .expect(button("✓ Read"))
          .toExist();
      }).pipe(Effect.scoped),
    ));

  it("forks a one-off chat whose own source is gone", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const orphan = chatOf("sess-orphan", "Fork of Deleted chat", {
          target: { ...geminiBot.target, sessionId: SessionId.make("gem-1") },
          mode: "plan",
          forkedFrom: ForkedFromOneOff.make({
            sourceSessionId: ChatSessionId.make("sess-deleted"),
            sourceName: text("Deleted chat"),
            forkedAt: 5,
          }),
        });
        const { s, visit } = yield* openPage({ bots: [], chatSessions: [orphan] });
        visit(button("Fork of Deleted chat (one-off Gemini)"));
        expect(textWithin(s.get(role("note")))).toContain("Forked from Deleted chat.");
        s.click(fork)
          .expectExact(ForkChatSession.make({ chatSessionId: orphan.id }))
          .resolve(ForkChatSession, ControlPlaneMessage.CommandFailed({ message: "No luck" }))
          .expect(role("alert"))
          .toHaveText("No luck");
      }).pipe(Effect.scoped),
    ));

  it("opens the fork only if you're still on what it came from, and not editing it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const source = chatOf("sess-1", "Original");
        const session: ChatSession = {
          ...source,
          id: ChatSessionId.make("sess-2"),
          owner: OneOffSessionOwner.make({ title: text("Fork of Original") }),
          forkedFrom: ForkedFromOneOff.make({
            sourceSessionId: source.id,
            sourceName: text("Original"),
            forkedAt: 2,
          }),
        };
        const { s, land, visit } = yield* openStory({ chatSessions: [source] });
        const go = (change: Parameters<typeof goTo>[2]) =>
          visit(goTo(s.model, source.projectId, change));
        const forkArrives = () =>
          s
            .send(ControlPlaneMessage.RequestedForkSession({ chatSessionId: source.id }))
            .resolve(
              ForkChatSession,
              ControlPlaneMessage.ChatSessionForked({ session, copiedTasks: [] }),
            );
        const collapse = ControlPlaneMessage.ToggledSidebarGroup({ group: "one_off" });

        // On the bot, editing, or on another tab: it's listed, and nothing else moves.
        go({ bot: claudeBot.id });
        forkArrives();
        expect(s.pending).toHaveLength(0);
        expect(shownIn(s.model).chats.map((c) => c.id)).toContain(session.id);

        go({ bot: undefined, chat: source.id });
        const edit = ItemEditing.make({
          item: { _tag: "ChatSession", chatSessionId: source.id },
          name: "Half-typed",
          target: source.target,
          notes: null,
        });
        s.send(ControlPlaneMessage.ChangedItemEdit({ edit }));
        forkArrives();
        expect(s.pending).toHaveLength(0);
        expect(s.model.itemEdit).toEqual(edit);
        s.send(ControlPlaneMessage.ChangedItemEdit({ edit: ItemEditClosed.make({}) }));

        go({ tab: "tasks" });
        forkArrives();
        expect(s.pending).toHaveLength(0);

        go({ tab: "sessions" });
        s.send(collapse);
        forkArrives();
        land();
        expect(shownIn(s.model).chat?.id).toBe(session.id);
        expect(s.model.collapsedSidebarGroups).not.toContain("one_off");
      }).pipe(Effect.scoped),
    ));
});
