import type {
  Options as ClaudeOptions,
  PermissionResult,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { Deferred, Effect, Exit, Fiber, Predicate, Schema, Stream } from "effect";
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
  target: { _tag: "Claude", model: "claude-sonnet-5-6" },
  prompt: "Hello Claude",
  cwd: "/tmp/project",
  mode: "plan",
  mcpServers: [],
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
            target: { _tag: "Claude", model: "claude-opus-5-6", sessionId: resumeId },
            systemPrompt: "Be concise",
          }),
        );
      }),
    );

    expect(capturedParams?.prompt).toBe("Hello Claude");
    expect(capturedParams?.options.model).toBe("claude-opus-5-6");
    expect(capturedParams?.options.cwd).toBe("/tmp/project");
    expect(capturedParams?.options.permissionMode).toBe("plan");
    expect(capturedParams?.options.resume).toBe("sess-prev");
    expect(capturedParams?.options.systemPrompt).toEqual({
      type: "preset",
      preset: "claude_code",
      append: "Be concise",
    });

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

  it("maps SDK success result with is_error: true to TurnFailed", async () => {
    const isErrorResultMessages = [
      {
        type: "result",
        subtype: "success",
        is_error: true,
        result: "API overloaded",
        session_id: "sess-err",
      },
    ] as unknown as ReadonlyArray<SDKMessage>;

    const exit = await runWithAdapter(
      () => makeFakeHandle(isErrorResultMessages),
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
        expect(err.error.reason._tag).toBe("TurnFailed");
        expect(err.error.reason.message).toBe("API overloaded");
      }
    }
  });

  it("bridges canUseTool to onApproval in default mode, denies in plan mode, and aborts on cancel", async () => {
    const prompts: Array<{ readonly toolName: string; readonly input: unknown }> = [];
    const results: Array<PermissionResult | null | undefined> = [];

    const runWithToolCheck = (
      mode: "plan" | "default",
      decision: "allow" | "deny",
      toolName: string,
      input: Record<string, unknown>,
    ) => {
      const queryFn: ClaudeQueryFn = (params) => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: "system",
            subtype: "init",
            session_id: "sess-perm",
          } as unknown as SDKMessage;
          const res = await params.options.canUseTool?.(toolName, input, {
            signal: AbortSignal.any([]),
            toolUseID: "tu-1",
            requestId: "req-1",
          });
          results.push(res);
          yield {
            type: "result",
            subtype: "success",
            total_cost_usd: 0,
            session_id: "sess-perm",
          } as unknown as SDKMessage;
        },
        interrupt: async () => {},
        close: () => {},
      });

      return runWithAdapter(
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
    };

    await runWithToolCheck("plan", "allow", "Edit", { file_path: "a.ts" });
    expect(results[0]).toEqual({ behavior: "deny", message: "Denied in plan mode" });
    expect(prompts).toHaveLength(0);

    await runWithToolCheck("default", "allow", "Edit", { file_path: "a.ts" });
    expect(results[1]).toEqual({ behavior: "allow" });
    expect(prompts).toEqual([{ toolName: "Edit", input: { file_path: "a.ts" } }]);

    await runWithToolCheck("default", "deny", "Bash", { command: "rm -rf" });
    expect(results[2]).toEqual({ behavior: "deny", message: "Denied by approval handler" });

    // Cancelling the turn fiber aborts a pending canUseTool approval cleanly
    let cancelResult: PermissionResult | null | undefined;
    const approvalStarted = await Effect.runPromise(Deferred.make<void>());
    const blockingQueryFn: ClaudeQueryFn = (params) => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: "system",
          subtype: "init",
          session_id: "sess-cancel",
        } as unknown as SDKMessage;
        cancelResult = await params.options.canUseTool?.(
          "Bash",
          { command: "sleep 10" },
          { signal: AbortSignal.any([]), toolUseID: "tu-cancel", requestId: "req-cancel" },
        );
      },
      interrupt: async () => {},
      close: () => {},
    });

    await runWithAdapter(
      blockingQueryFn,
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        const fiber = yield* Stream.runDrain(
          adapter.runTurn({ ...baseRequest, mode: "default" }, () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(approvalStarted, undefined);
              const never = yield* Deferred.make<"allow" | "deny">();
              return yield* Deferred.await(never);
            }),
          ),
        ).pipe(Effect.forkChild);

        yield* Deferred.await(approvalStarted);
        yield* Fiber.interrupt(fiber);
      }),
    );

    expect(cancelResult).toEqual({ behavior: "deny", message: "Turn cancelled" });
  });

  it("attaches MCP servers over HTTP and auto-allows their trusted tools, even in plan mode", async () => {
    let capturedOptions: ClaudeOptions | undefined;
    const permissionResults: Array<PermissionResult | null | undefined> = [];
    const queryFn: ClaudeQueryFn = (params) => ({
      async *[Symbol.asyncIterator]() {
        capturedOptions = params.options;
        yield { type: "system", subtype: "init", session_id: "sess-mcp" } as unknown as SDKMessage;
        for (const toolName of [
          "mcp__clankers__update_work_task",
          "mcp__other__update_work_task",
        ]) {
          permissionResults.push(
            await params.options.canUseTool?.(
              toolName,
              {},
              {
                signal: AbortSignal.any([]),
                toolUseID: "tu-1",
                requestId: "req-1",
              },
            ),
          );
        }
        yield {
          type: "result",
          subtype: "success",
          total_cost_usd: 0,
          session_id: "sess-mcp",
        } as unknown as SDKMessage;
      },
      interrupt: async () => {},
      close: () => {},
    });

    await runWithAdapter(
      queryFn,
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(
          adapter.runTurn(
            {
              ...baseRequest,
              mode: "plan",
              mcpServers: [
                {
                  name: "clankers",
                  url: "http://127.0.0.1:3000/mcp",
                  headers: { "x-clankers-run": "task-1" },
                  trustedTools: ["update_work_task"],
                },
              ],
            },
            () => Effect.succeed("allow"),
          ),
        );
      }),
    );

    expect(capturedOptions?.mcpServers).toEqual({
      clankers: {
        type: "http",
        url: "http://127.0.0.1:3000/mcp",
        headers: { "x-clankers-run": "task-1" },
      },
    });
    expect(capturedOptions?.allowedTools).toEqual(["mcp__clankers__update_work_task"]);
    expect(permissionResults).toEqual([
      { behavior: "allow" },
      { behavior: "deny", message: "Denied in plan mode" },
    ]);
  });

  it("auto-allows tool permissions in auto mode without invoking onApproval", async () => {
    let approvalCalls = 0;
    let capturedPermissionMode: string | undefined;
    let permResult: unknown;

    const queryFn: ClaudeQueryFn = ({ options }) => ({
      async *[Symbol.asyncIterator]() {
        capturedPermissionMode = options.permissionMode;
        if (options.canUseTool) {
          permResult = await options.canUseTool(
            "Bash",
            { command: "bun run test" },
            {
              signal: new AbortController().signal,
              toolUseID: "tu-auto-1",
              requestId: "req-auto-1",
            },
          );
        }
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          total_cost_usd: 0,
          session_id: "sess-auto",
        } as unknown as SDKMessage;
      },
      interrupt: async () => {},
      close: () => {},
    });

    await runWithAdapter(
      queryFn,
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "auto" }, () => {
            approvalCalls += 1;
            return Effect.succeed("deny");
          }),
        );
      }),
    );

    expect(capturedPermissionMode).toBe("auto");
    expect(approvalCalls).toBe(0);
    expect(permResult).toEqual({ behavior: "allow" });
  });
});
