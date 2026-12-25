import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { SessionId } from "../../harness/schema.ts";
import {
  ApprovalId,
  BotConfig,
  ProjectConfig,
  TaskId,
  TaskRecord,
} from "../../orchestrator/schema.ts";
import {
  ControlPlaneMessage,
  DelegateTask,
  LoadSnapshot,
  RegisterBot,
  ResolveApproval,
} from "../ControlPlaneLogic.ts";
import { ControlPlaneWeb } from "./ControlPlaneWeb.ts";

const decodeProject = Schema.decodeUnknownSync(ProjectConfig);
const decodeBot = Schema.decodeUnknownSync(BotConfig);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeApprovalId = Schema.decodeUnknownSync(ApprovalId);
const decodeSessionId = Schema.decodeUnknownSync(SessionId);
const decodeRegisterBotArgs = Schema.decodeUnknownEffect(Schema.Struct({ bot: BotConfig }));

const mainProject = decodeProject({
  id: "proj-main",
  name: "clankerscode",
  cwd: "/tmp/project",
});

const claudeBot = decodeBot({
  id: "bot-claude",
  projectId: mainProject.id,
  name: "Claude Bot",
  target: { _tag: "Claude", model: "claude-sonnet-4-6" },
  mode: "default",
});

const geminiBot = decodeBot({
  id: "bot-gemini",
  projectId: mainProject.id,
  name: "Gemini Bot",
  target: { _tag: "Gemini", model: "gemini-4-neon" },
  mode: "plan",
});

describe("ControlPlaneWeb", () => {
  it("renders bots, switches active bot, and submits prompt via HtmlScene", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            projects: [mainProject],
            bots: [claudeBot, geminiBot],
            workTasks: [],
            tasks: [],
          }),
        );

        const promptInput = HtmlLocator.role("textbox", { name: "Prompt" });
        const sendButton = HtmlLocator.role("button", { name: "Send" });
        const geminiBtn = HtmlLocator.role("button", { name: "Gemini Bot (Gemini)" });

        s.click(geminiBtn)
          .type(promptInput, "Audit module")
          .click(sendButton)
          .expectExact(DelegateTask);

        expect(s.pending[0]?.command.args).toEqual({
          botId: geminiBot.id,
          prompt: "Audit module",
        });
        s.resolve(DelegateTask, ControlPlaneMessage.CommandFailed({ message: "Offline" }));
        s.expect(HtmlLocator.role("alert")).toHaveText("Offline");
      }).pipe(Effect.scoped),
    );
  });

  it("renders WaitingApproval actions and dispatches ResolveApproval", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        const taskId = decodeTaskId("task-1");
        const approvalId = decodeApprovalId("approval-1");

        const waitingTask = TaskRecord.make({
          id: taskId,
          state: {
            _tag: "WaitingApproval",
            assignedBotId: claudeBot.id,
            prompt: "Edit file",
            approvals: [
              {
                id: approvalId,
                taskId,
                botId: claudeBot.id,
                toolName: "Edit",
                input: {},
              },
            ],
          },
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            projects: [mainProject],
            bots: [claudeBot],
            workTasks: [],
            tasks: [waitingTask],
          }),
        );

        s.click(HtmlLocator.role("button", { name: "Allow" }))
          .expectExact(ResolveApproval)
          .resolve(ResolveApproval, ControlPlaneMessage.CommandSucceeded());
      }).pipe(Effect.scoped),
    );
  });

  it("switches to Tasks tab, opens and closes Task Details drawer, and creates a bot", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});
        const taskId = decodeTaskId("task-99");
        const doneTask = TaskRecord.make({
          id: taskId,
          state: {
            _tag: "Done",
            assignedBotId: claudeBot.id,
            prompt: "Build MCP server",
            output: "Implemented MCP server successfully.",
            sessionId: decodeSessionId("sess-99"),
          },
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({
            projects: [mainProject],
            bots: [claudeBot],
            workTasks: [],
            tasks: [doneTask],
          }),
        );

        s.click(HtmlLocator.role("button", { name: "View details →" }));
        s.expect(HtmlLocator.role("complementary", { name: "Task Details" })).toExist();
        s.click(HtmlLocator.role("button", { name: "Close task details" }));

        s.click(HtmlLocator.role("button", { name: "Tasks (0)" }));
        s.expect(HtmlLocator.role("textbox", { name: "Prompt" })).toBeAbsent();

        s.click(HtmlLocator.role("button", { name: "Sessions (1)" }))
          .click(HtmlLocator.role("button", { name: "+ Bot in clankerscode" }))
          .type(HtmlLocator.role("textbox", { name: "Bot name" }), "@reviewer")
          .type(
            HtmlLocator.role("textbox", { name: "Role instructions" }),
            "Enforce discriminated unions.",
          )
          .click(HtmlLocator.role("button", { name: "Create Bot" }))
          .expectExact(RegisterBot);

        const createdBot = (yield* decodeRegisterBotArgs(s.pending[0]?.command.args)).bot;
        expect(String(createdBot.id)).toBe("proj-main-reviewer");
        expect(createdBot.projectId).toBe(mainProject.id);
        expect(createdBot.systemPrompt).toBe("Enforce discriminated unions.");
        s.resolve(RegisterBot, ControlPlaneMessage.BotRegistered({ bot: createdBot }));
        s.expect(HtmlLocator.role("button", { name: "@reviewer (Claude)" })).toExist();
      }).pipe(Effect.scoped),
    );
  });
});
