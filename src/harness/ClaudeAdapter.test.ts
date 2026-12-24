import type { Options as ClaudeOptions, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "bun:test";
import { Effect, Exit, Predicate, Schema, Stream } from "effect";
import {
  makeClaudeAdapterLayer,
  type ClaudeQueryFn,
  type ClaudeQueryHandle,
} from "./ClaudeAdapter.ts";
import { HarnessAdapter } from "./HarnessAdapter.ts";
import {
  SessionId,
  SessionReady,
  TextDelta,
  ToolCallId,
  ToolFailed,
  ToolStarted,
  ToolSucceeded,
  TurnCompleted,
  type TurnRequest,
} from "./schema.ts";

const makeFakeHandle = (
  messages: ReadonlyArray<SDKMessage>,
  options?: {
    onInterrupt?: () => void;
    onClose?: () => void;
    throwAfter?: number;
    errorToThrow?: unknown;
  },
): ClaudeQueryHandle => ({
  async *[Symbol.asyncIterator]() {
    let count = 0;
    for (const msg of messages) {
      if (Predicate.isNotUndefined(options?.throwAfter) && count >= options.throwAfter) {
        throw options.errorToThrow ?? new Error("stream boom");
      }
      count += 1;
      yield msg;
    }
    if (Predicate.isNotUndefined(options?.throwAfter) && count >= options.throwAfter) {
      throw options.errorToThrow ?? new Error("stream boom");
    }
  },
  interrupt: async () => {
    options?.onInterrupt?.();
  },
  close: () => {
    options?.onClose?.();
  },
});

const runWithAdapter = <A, E>(
  queryFn: ClaudeQueryFn,
  effect: Effect.Effect<A, E, HarnessAdapter>,
) => Effect.runPromise(effect.pipe(Effect.provide(makeClaudeAdapterLayer(queryFn))));

const baseRequest: TurnRequest = {
  target: { _tag: "Claude", model: "claude-sonnet-4-6" },
  prompt: "Hello Claude",
  cwd: "/tmp/project",
  mode: "plan",
};

describe("ClaudeAdapter", () => {
  it("streams SessionReady, TextDelta, tool lifecycle, and TurnCompleted", async () => {
    let capturedParams: { prompt: string; options: ClaudeOptions } | undefined;
    const resumeId = Schema.decodeUnknownSync(SessionId)("sess-prev");

    const fakeMessages = [
      { type: "system", subtype: "init", session_id: "sess-123" },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hi " },
        },
        parent_tool_use_id: null,
        uuid: "00000000-0000-0000-0000-000000000001",
        session_id: "sess-123",
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "there!" },
        },
        parent_tool_use_id: null,
        uuid: "00000000-0000-0000-0000-000000000002",
        session_id: "sess-123",
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "README.md" } },
            { type: "tool_use", id: "tool-2", name: "Bash", input: { command: "false" } },
          ],
        },
        parent_tool_use_id: null,
        uuid: "00000000-0000-0000-0000-000000000003",
        session_id: "sess-123",
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tool-1", content: "ok" },
            { type: "tool_result", tool_use_id: "tool-2", content: "exit 1", is_error: true },
          ],
        },
        parent_tool_use_id: null,
      },
      {
        type: "result",
        subtype: "success",
        total_cost_usd: 0.0123,
        session_id: "sess-123",
      },
    ] as unknown as ReadonlyArray<SDKMessage>;

    const queryFn: ClaudeQueryFn = (params) => {
      capturedParams = params;
      return makeFakeHandle(fakeMessages);
    };

    const events = await runWithAdapter(
      queryFn,
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(
          adapter.runTurn({
            ...baseRequest,
            target: { _tag: "Claude", model: "claude-opus-4-6", sessionId: resumeId },
            systemPrompt: "Be concise",
          }),
        );
      }),
    );

    expect(capturedParams?.prompt).toBe("Hello Claude");
    expect(capturedParams?.options.model).toBe("claude-opus-4-6");
    expect(capturedParams?.options.cwd).toBe("/tmp/project");
    expect(capturedParams?.options.permissionMode).toBe("plan");
    expect(capturedParams?.options.resume).toBe("sess-prev");
    expect(capturedParams?.options.systemPrompt).toBe("Be concise");

    const expectedSessionId = Schema.decodeUnknownSync(SessionId)("sess-123");
    const tool1Id = Schema.decodeUnknownSync(ToolCallId)("tool-1");
    const tool2Id = Schema.decodeUnknownSync(ToolCallId)("tool-2");

    expect(events).toEqual([
      SessionReady.make({ sessionId: expectedSessionId }),
      TextDelta.make({ text: "Hi " }),
      TextDelta.make({ text: "there!" }),
      ToolStarted.make({
        toolCallId: tool1Id,
        name: "Read",
        input: { file_path: "README.md" },
      }),
      ToolStarted.make({ toolCallId: tool2Id, name: "Bash", input: { command: "false" } }),
      ToolSucceeded.make({ toolCallId: tool1Id, detail: "ok" }),
      ToolFailed.make({ toolCallId: tool2Id, error: "exit 1" }),
      TurnCompleted.make({ sessionId: expectedSessionId, costUsd: 0.0123 }),
    ]);
  });

  it("rejects non-Claude target with InvalidConfig without calling queryFn", async () => {
    let called = false;
    const queryFn: ClaudeQueryFn = () => {
      called = true;
      return makeFakeHandle([]);
    };

    const exit = await runWithAdapter(
      queryFn,
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.exit(
          Stream.runCollect(
            adapter.runTurn({
              ...baseRequest,
              target: { _tag: "Gemini", model: "gemini-4-neon" },
            }),
          ),
        );
      }),
    );

    expect(called).toBe(false);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = exit.cause.reasons[0];
      expect(err?._tag).toBe("Fail");
      if (err?._tag === "Fail") {
        expect(err.error.reason._tag).toBe("InvalidConfig");
      }
    }
  });

  it("maps synchronous queryFn throw to StartupFailed", async () => {
    const queryFn: ClaudeQueryFn = () => {
      throw new Error("claude binary missing");
    };

    const exit = await runWithAdapter(
      queryFn,
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.exit(Stream.runCollect(adapter.runTurn(baseRequest)));
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = exit.cause.reasons[0];
      expect(err?._tag).toBe("Fail");
      if (err?._tag === "Fail") {
        expect(err.error.reason._tag).toBe("StartupFailed");
      }
    }
  });

  it("maps SDK error result and iterable throw to TurnFailed", async () => {
    const errorResultMessages = [
      { type: "result", subtype: "error_during_execution", errors: ["rate limited"] },
    ] as unknown as ReadonlyArray<SDKMessage>;

    const exit1 = await runWithAdapter(
      () => makeFakeHandle(errorResultMessages),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.exit(Stream.runCollect(adapter.runTurn(baseRequest)));
      }),
    );

    expect(Exit.isFailure(exit1)).toBe(true);
    if (Exit.isFailure(exit1)) {
      const err = exit1.cause.reasons[0];
      expect(err?._tag).toBe("Fail");
      if (err?._tag === "Fail") {
        expect(err.error.reason._tag).toBe("TurnFailed");
        expect(err.error.reason.message).toContain("rate limited");
      }
    }

    const exit2 = await runWithAdapter(
      () => makeFakeHandle([], { throwAfter: 0, errorToThrow: new Error("socket closed") }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.exit(Stream.runCollect(adapter.runTurn(baseRequest)));
      }),
    );

    expect(Exit.isFailure(exit2)).toBe(true);
    if (Exit.isFailure(exit2)) {
      const err = exit2.cause.reasons[0];
      expect(err?._tag).toBe("Fail");
      if (err?._tag === "Fail") {
        expect(err.error.reason._tag).toBe("TurnFailed");
        expect(err.error.reason.message).toContain("socket closed");
      }
    }
  });

  it("interrupts and closes query handle when stream terminates early", async () => {
    let interrupted = false;
    let closed = false;

    const manyMessages = [
      { type: "system", subtype: "init", session_id: "sess-early" },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "one" },
        },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "two" },
        },
      },
    ] as unknown as ReadonlyArray<SDKMessage>;

    const events = await runWithAdapter(
      () =>
        makeFakeHandle(manyMessages, {
          onInterrupt: () => {
            interrupted = true;
          },
          onClose: () => {
            closed = true;
          },
        }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(adapter.runTurn(baseRequest).pipe(Stream.take(2)));
      }),
    );

    expect(events).toHaveLength(2);
    expect(interrupted).toBe(true);
    expect(closed).toBe(true);
  });

  it("bridges canUseTool to onApproval in default mode and denies in plan mode", async () => {
    const prompts: Array<{ readonly toolName: string; readonly input: unknown }> = [];
    let capturedOptions: ClaudeOptions | undefined;

    const queryFn: ClaudeQueryFn = (params) => {
      capturedOptions = params.options;
      return makeFakeHandle([
        { type: "system", subtype: "init", session_id: "sess-perm" },
        { type: "result", subtype: "success", total_cost_usd: 0, session_id: "sess-perm" },
      ] as unknown as ReadonlyArray<SDKMessage>);
    };

    const run = (mode: "plan" | "default", decision: "allow" | "deny") =>
      runWithAdapter(
        queryFn,
        Effect.gen(function* () {
          const adapter = yield* HarnessAdapter;
          return yield* Stream.runCollect(
            adapter.runTurn({ ...baseRequest, mode }, (prompt) => {
              prompts.push(prompt);
              return Effect.succeed(decision);
            }),
          );
        }),
      );

    const signal = AbortSignal.any([]);
    await run("plan", "allow");
    const planRes = await capturedOptions?.canUseTool?.(
      "Edit",
      { file_path: "a.ts" },
      { signal, toolUseID: "tu-1", requestId: "req-1" },
    );
    expect(planRes).toEqual({ behavior: "deny", message: "Denied in plan mode" });
    expect(prompts).toHaveLength(0);

    await run("default", "allow");
    const allowRes = await capturedOptions?.canUseTool?.(
      "Edit",
      { file_path: "a.ts" },
      { signal, toolUseID: "tu-2", requestId: "req-2" },
    );
    expect(allowRes).toEqual({ behavior: "allow" });
    expect(prompts).toEqual([{ toolName: "Edit", input: { file_path: "a.ts" } }]);

    await run("default", "deny");
    const denyRes = await capturedOptions?.canUseTool?.(
      "Bash",
      { command: "rm -rf" },
      { signal, toolUseID: "tu-3", requestId: "req-3" },
    );
    expect(denyRes).toEqual({ behavior: "deny", message: "Denied by approval handler" });
  });
});
