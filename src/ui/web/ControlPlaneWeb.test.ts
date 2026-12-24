import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { ApprovalId, BotConfig, TaskId, TaskRecord } from "../../orchestrator/schema.ts";
import {
  ControlPlaneMessage,
  DelegateTask,
  LoadSnapshot,
  ResolveApproval,
} from "../ControlPlaneLogic.ts";
import { ControlPlaneWeb } from "./ControlPlaneWeb.ts";

const decodeBot = Schema.decodeUnknownSync(BotConfig);
const decodeTaskId = Schema.decodeUnknownSync(TaskId);
const decodeApprovalId = Schema.decodeUnknownSync(ApprovalId);

const claudeBot = decodeBot({
  id: "bot-claude",
  name: "Claude Bot",
  target: { _tag: "Claude", model: "claude-sonnet-4-6" },
  cwd: "/tmp/project",
  mode: "default",
});

const geminiBot = decodeBot({
  id: "bot-gemini",
  name: "Gemini Bot",
  target: { _tag: "Gemini", model: "gemini-4-neon" },
  cwd: "/tmp/project",
  mode: "plan",
});

describe("ControlPlaneWeb", () => {
  it("renders bots, switches active bot, and submits prompt via HtmlScene", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ControlPlaneWeb, {});

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({ bots: [claudeBot, geminiBot], tasks: [] }),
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
            approval: {
              id: approvalId,
              taskId,
              botId: claudeBot.id,
              toolName: "Edit",
              input: {},
            },
          },
        });

        s.resolve(
          LoadSnapshot,
          ControlPlaneMessage.LoadedSnapshot({ bots: [claudeBot], tasks: [waitingTask] }),
        );

        s.click(HtmlLocator.role("button", { name: "Allow" }))
          .expectExact(ResolveApproval)
          .resolve(ResolveApproval, ControlPlaneMessage.CommandSucceeded());
      }).pipe(Effect.scoped),
    );
  });
});
