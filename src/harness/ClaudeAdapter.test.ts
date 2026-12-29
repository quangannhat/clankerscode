import type {
  ForkSessionOptions,
  Options as ClaudeOptions,
  PermissionResult,
  PermissionUpdate,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { Deferred, Effect, Exit, Fiber, Predicate, Schema, Stream } from "effect";
import {
  makeClaudeAdapterLayer,
  type ClaudeForkSessionFn,
  type ClaudeQueryFn,
  type ClaudeQueryHandle,
} from "./ClaudeAdapter.ts";
import { HarnessAdapter } from "./HarnessAdapter.ts";
import {
  ClaudeForkRequest,
  GeminiForkRequest,
  ClaudeModel,
  ContextCompacted,
  GeminiModel,
  NonBlankString,
  SessionId,
  SessionReady,
  SubagentUpdated,
  TextDelta,
  ToolCallId,
  ToolFailed,
  ToolStarted,
  ToolSucceeded,
  TurnCompleted,
  type TurnRequest,
} from "./schema.ts";
import {
  ApprovalAllow,
  ApprovalAllowAlways,
  ApprovalDeny,
  ClaudeAcceptEditsGrant,
  ClaudeAddDirectoriesGrant,
  ClaudeAllowRulesGrant,
  ClaudePermissionRule,
  PlanApprove,
  PlanFinishReadOnly,
  PlanKeepPlanning,
  QuestionAnswer,
  QuestionAnswered,
  QuestionDismissed,
  type HarnessPrompt,
  type UserResponse,
} from "./userRequests.ts";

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
  target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
  prompt: "Hello Claude",
  cwd: "/tmp/project",
  mode: "plan",
  setup: "full",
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
            target: {
              _tag: "Claude",
              model: ClaudeModel.make("claude-opus-5-6"),
              sessionId: resumeId,
            },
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

  it("completes once, after background subagents report back, and keeps their work out of the reply", async () => {
    const text = (value: string, parent: string | null = null) => ({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: value },
      },
      parent_tool_use_id: parent,
    });
    const init = { type: "system", subtype: "init", session_id: "sess-bg" };
    const usage = (total_tokens: number) => ({ total_tokens, tool_uses: 1, duration_ms: 1 });
    const messages = [
      init,
      {
        type: "system",
        subtype: "task_started",
        task_id: "sub-1",
        task_type: "local_agent",
        description: "Read the code",
      },
      { type: "system", subtype: "task_started", task_id: "sh-1", task_type: "local_bash" },
      { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto" } },
      text("Started a reader."),
      { type: "result", subtype: "success", total_cost_usd: 0.1, session_id: "sess-bg" },
      text("subagent chatter", "tool-1"),
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "tool-2", name: "Read", input: {} }] },
        parent_tool_use_id: "tool-1",
      },
      { type: "system", subtype: "task_progress", task_id: "sub-1", usage: usage(900) },
      { type: "system", subtype: "task_notification", task_id: "sh-1", status: "completed" },
      {
        type: "system",
        subtype: "task_updated",
        task_id: "sub-1",
        patch: { status: "completed" },
      },
      {
        type: "system",
        subtype: "task_notification",
        task_id: "sub-1",
        status: "completed",
        usage: usage(1200),
      },
      init,
      text("PELICAN-42"),
      { type: "result", subtype: "success", total_cost_usd: 0.2, session_id: "sess-bg" },
      init,
      { type: "result", subtype: "success", total_cost_usd: 0.2, session_id: "sess-bg" },
    ] as unknown as ReadonlyArray<SDKMessage>;

    const events = await runWithAdapter(
      () => makeFakeHandle(messages),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(adapter.runTurn(baseRequest));
      }),
    );

    const sessionId = Schema.decodeUnknownSync(SessionId)("sess-bg");
    const subagent = (status: "running" | "completed", totalTokens: number) =>
      Schema.decodeUnknownSync(SubagentUpdated)({
        _tag: "SubagentUpdated",
        subagent: { id: "sub-1", description: "Read the code", status, totalTokens },
      });
    expect(events).toEqual([
      SessionReady.make({ sessionId }),
      subagent("running", 0),
      ContextCompacted.make({}),
      TextDelta.make({ text: "Started a reader." }),
      subagent("running", 900),
      subagent("completed", 900),
      subagent("completed", 1200),
      TextDelta.make({ text: "\n\n" }),
      TextDelta.make({ text: "PELICAN-42" }),
      TurnCompleted.make({ sessionId, costUsd: 0.2 }),
    ]);
  });

  it("does not complete a turn whose continued reply was cut off or failed", async () => {
    const init = { type: "system", subtype: "init", session_id: "sess-cut" };
    const success = { type: "result", subtype: "success", session_id: "sess-cut" };
    const more = {
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half" } },
      parent_tool_use_id: null,
    };
    const failure = { type: "result", subtype: "error_during_execution", errors: ["overloaded"] };
    const run = async (raw: ReadonlyArray<unknown>) => {
      const tags: Array<string> = [];
      const exit = await runWithAdapter(
        () => makeFakeHandle(raw as unknown as ReadonlyArray<SDKMessage>),
        Effect.gen(function* () {
          const adapter = yield* HarnessAdapter;
          return yield* Effect.exit(
            Stream.runForEach(adapter.runTurn(baseRequest), (e) =>
              Effect.sync(() => tags.push(e._tag)),
            ),
          );
        }),
      );
      return { tags, ok: Exit.isSuccess(exit) };
    };

    const cut = await run([init, success, init, more]);
    expect(cut.tags).not.toContain("TurnCompleted");
    const failed = await run([init, success, init, failure]);
    expect(failed.tags).not.toContain("TurnCompleted");
    expect(failed.ok).toBe(false);
  });

  it("launches slim sessions with core tools only, keeping the user's settings", async () => {
    const seen: Array<ClaudeOptions> = [];
    const launch = (request: TurnRequest) =>
      runWithAdapter(
        ({ options }) => {
          seen.push(options);
          return makeFakeHandle([]);
        },
        Effect.gen(function* () {
          const adapter = yield* HarnessAdapter;
          yield* Stream.runDrain(adapter.runTurn(request));
        }),
      );
    await launch({ ...baseRequest, setup: "slim", mode: "plan" });
    await launch({ ...baseRequest, setup: "slim", mode: "auto" });
    await launch({ ...baseRequest, setup: "full" });

    const [readOnly, writer, full] = seen;
    // Omitted means every source loads, so the user's deny rules bind workers too.
    expect(readOnly).not.toHaveProperty("settingSources");
    expect(readOnly?.strictMcpConfig).toBe(true);
    expect(readOnly?.tools).not.toContain("Edit");
    expect(writer?.tools).toEqual(expect.arrayContaining(["Read", "Bash", "Edit", "Write"]));
    expect(full).not.toHaveProperty("tools");
    expect(full).not.toHaveProperty("strictMcpConfig");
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
              target: { _tag: "Gemini", model: GeminiModel.make("gemini-4-neon") },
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

  it("passes default, explicit, clamped, and omitted effort levels to the Claude SDK", async () => {
    const seenEfforts: Array<unknown> = [];
    const queryFn: ClaudeQueryFn = ({ options }) => {
      seenEfforts.push(options.effort);
      return makeFakeHandle([
        { type: "system", subtype: "init", session_id: "sess-effort" },
        {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "ok",
          session_id: "sess-effort",
          total_cost_usd: 0,
        },
      ] as unknown as ReadonlyArray<SDKMessage>);
    };

    // Default thinkingLevel is medium.
    await runWithAdapter(
      queryFn,
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runDrain(adapter.runTurn(baseRequest));
        yield* Stream.runDrain(
          adapter.runTurn({
            ...baseRequest,
            target: {
              _tag: "Claude",
              model: ClaudeModel.make("claude-opus-5-6"),
              thinkingLevel: "xhigh",
            },
          }),
        );
      }),
    );

    // Clamped to nearest supported level (max -> high), and omitted when model supports none ([]).
    await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runDrain(
          adapter.runTurn({
            ...baseRequest,
            target: {
              _tag: "Claude",
              model: ClaudeModel.make("claude-limited"),
              thinkingLevel: "max",
            },
          }),
        );
        yield* Stream.runDrain(
          adapter.runTurn({
            ...baseRequest,
            target: {
              _tag: "Claude",
              model: ClaudeModel.make("claude-haiku-4-5-20251001"),
              thinkingLevel: "high",
            },
          }),
        );
      }).pipe(
        Effect.provide(
          makeClaudeAdapterLayer(queryFn, {
            resolveSupportedThinking: (model) =>
              Effect.succeed(
                model === "claude-limited"
                  ? (["low", "medium", "high"] as const)
                  : model === "claude-haiku-4-5-20251001"
                    ? ([] as const)
                    : undefined,
              ),
          }),
        ),
      ),
    );

    expect(seenEfforts).toEqual(["medium", "xhigh", "high", undefined]);
  });

  it("emits RateLimitUpdated and formats rejected usage-limit errors in plain words with reset time", async () => {
    const resetsAtSec = Math.floor(Date.parse("2026-12-29T18:00:00Z") / 1000);
    const messages = [
      {
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          rateLimitType: "five_hour",
          utilization: 1,
          resetsAt: resetsAtSec,
        },
        uuid: "00000000-0000-0000-0000-000000000010",
        session_id: "sess-rl",
      },
      { type: "result", subtype: "error_during_execution", errors: ["429 rate_limit_error"] },
    ] as unknown as ReadonlyArray<SDKMessage>;

    const seen: Array<string> = [];
    const exit = await runWithAdapter(
      () => makeFakeHandle(messages),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.exit(
          Stream.runForEach(adapter.runTurn(baseRequest), (event) =>
            Effect.sync(() => {
              if (event._tag === "RateLimitUpdated") {
                seen.push(`${event.harness}:${event.window.id}:${event.window.usedPercent}`);
              }
            }),
          ),
        );
      }),
    );

    expect(seen).toEqual(["claude:five_hour:100"]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = exit.cause.reasons[0];
      expect(err?._tag).toBe("Fail");
      if (err?._tag === "Fail") {
        expect(err.error.reason.message).toContain("Claude usage limit reached");
        expect(err.error.reason.message).toContain("5-hour session");
        expect(err.error.reason.message).toContain("Resets");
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
      { type: "result", subtype: "error_during_execution", errors: ["context overflow"] },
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
        expect(err.error.reason.message).toContain("context overflow");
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

  it("bridges canUseTool to onRequest in default mode, denies in plan mode, and aborts on cancel", async () => {
    const prompts: Array<HarnessPrompt> = [];
    const results: Array<PermissionResult | null | undefined> = [];

    const runWithToolCheck = (
      mode: "plan" | "default",
      response: UserResponse,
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
              return Effect.succeed(response);
            }),
          );
        }),
      );
    };

    await runWithToolCheck("plan", ApprovalAllow.make({}), "Edit", { file_path: "a.ts" });
    expect(results[0]).toEqual({
      behavior: "deny",
      message: "Denied in plan mode",
      toolUseID: "tu-1",
    });
    expect(prompts).toHaveLength(0);

    await runWithToolCheck("default", ApprovalAllow.make({}), "Edit", { file_path: "a.ts" });
    expect(results[1]).toEqual({ behavior: "allow", toolUseID: "tu-1" });
    expect(prompts).toEqual([
      { _tag: "Approval", toolName: "Edit", input: { file_path: "a.ts" }, takesDenyReason: true },
    ]);

    await runWithToolCheck(
      "default",
      ApprovalDeny.make({ reason: NonBlankString.make("Too risky") }),
      "Bash",
      { command: "rm -rf" },
    );
    expect(results[2]).toEqual({
      behavior: "deny",
      message: "Too risky",
      toolUseID: "tu-1",
    });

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
              const never = yield* Deferred.make<UserResponse>();
              return yield* Deferred.await(never);
            }),
          ),
        ).pipe(Effect.forkChild);

        yield* Deferred.await(approvalStarted);
        yield* Fiber.interrupt(fiber);
      }),
    );

    expect(cancelResult).toEqual({
      behavior: "deny",
      message: "Turn cancelled",
      toolUseID: "tu-cancel",
    });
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
              setup: "full",
              mcpServers: [
                {
                  name: "clankers",
                  url: "http://127.0.0.1:3000/mcp",
                  headers: { "x-clankers-run": "task-1" },
                  trustedTools: ["update_work_task"],
                },
              ],
            },
            () => Effect.succeed(ApprovalAllow.make({})),
          ),
        );
      }),
    );

    expect(capturedOptions?.mcpServers).toEqual({
      clankers: {
        type: "http",
        url: "http://127.0.0.1:3000/mcp",
        headers: { "x-clankers-run": "task-1" },
        timeout: 3_600_000,
      },
    });
    expect(capturedOptions?.allowedTools).toEqual(["mcp__clankers__update_work_task"]);
    expect(permissionResults).toEqual([
      { behavior: "allow", toolUseID: "tu-1" },
      { behavior: "deny", message: "Denied in plan mode", toolUseID: "tu-1" },
    ]);
  });

  it("auto-allows tool permissions in auto mode without invoking onRequest", async () => {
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
              signal: AbortSignal.any([]),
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
            return Effect.succeed(ApprovalDeny.make({}));
          }),
        );
      }),
    );

    expect(capturedPermissionMode).toBe("auto");
    expect(approvalCalls).toBe(0);
    expect(permResult).toEqual({ behavior: "allow", toolUseID: "tu-auto-1" });
  });

  it("routes AskUserQuestion to the user in plan, default, and auto modes and handles answers and dismiss", async () => {
    const askInput = {
      questions: [
        {
          question: "Which pet?",
          header: "Pet",
          options: [
            { label: "Cat", description: "Feline" },
            { label: "Dog", description: "Canine" },
          ],
          multiSelect: false,
        },
        {
          question: "Which traits?",
          header: "Traits",
          options: [
            { label: "Fast", description: "Quick" },
            { label: "Quiet", description: "Calm" },
          ],
          multiSelect: true,
        },
      ],
    };

    for (const mode of ["plan", "default", "auto"] as const) {
      let seenPrompt: HarnessPrompt | undefined;
      let permResult: PermissionResult | null | undefined;
      const queryFn: ClaudeQueryFn = ({ options }) => ({
        async *[Symbol.asyncIterator]() {
          permResult = await options.canUseTool?.("AskUserQuestion", askInput, {
            signal: AbortSignal.any([]),
            toolUseID: "tu-ask",
            requestId: "req-ask",
          });
          yield {
            type: "result",
            subtype: "success",
            total_cost_usd: 0,
            session_id: "sess-ask",
          } as unknown as SDKMessage;
        },
        interrupt: async () => {},
        close: () => {},
      });

      await runWithAdapter(
        queryFn,
        Effect.gen(function* () {
          const adapter = yield* HarnessAdapter;
          yield* Stream.runCollect(
            adapter.runTurn({ ...baseRequest, mode }, (prompt) => {
              seenPrompt = prompt;
              return Effect.succeed(
                QuestionAnswered.make({
                  answers: [
                    QuestionAnswer.make({
                      questionId: NonBlankString.make("q1"),
                      selectedLabels: [NonBlankString.make("Dog")],
                    }),
                    QuestionAnswer.make({
                      questionId: NonBlankString.make("q2"),
                      selectedLabels: [NonBlankString.make("Fast"), NonBlankString.make("Quiet")],
                      freeText: "Friendly",
                    }),
                  ],
                }),
              );
            }),
          );
        }),
      );

      expect(seenPrompt?._tag).toBe("Question");
      expect(permResult).toEqual({
        behavior: "allow",
        toolUseID: "tu-ask",
        updatedInput: {
          ...askInput,
          answers: {
            "Which pet?": "Dog",
            "Which traits?": "Fast, Quiet, Friendly",
          },
        },
      });
    }

    // Dismissing declines cleanly so Claude can continue
    let dismissedResult: PermissionResult | null | undefined;
    await runWithAdapter(
      ({ options }) => ({
        async *[Symbol.asyncIterator]() {
          dismissedResult = await options.canUseTool?.("AskUserQuestion", askInput, {
            signal: AbortSignal.any([]),
            toolUseID: "tu-dismiss",
            requestId: "req-dismiss",
          });
          yield {
            type: "result",
            subtype: "success",
            total_cost_usd: 0,
            session_id: "sess-dismiss",
          } as unknown as SDKMessage;
        },
        interrupt: async () => {},
        close: () => {},
      }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "auto" }, () =>
            Effect.succeed(QuestionDismissed.make({})),
          ),
        );
      }),
    );

    expect(dismissedResult).toEqual({
      behavior: "deny",
      message: "The user declined to answer.",
      toolUseID: "tu-dismiss",
    });
  });

  it("offers Always allow from suggestions with session destination and re-applies grants in default mode only", async () => {
    const suggestions: Array<PermissionUpdate> = [
      {
        type: "addRules",
        rules: [{ toolName: "Bash", ruleContent: "git status" }],
        behavior: "allow",
        destination: "localSettings",
      },
      {
        type: "addDirectories",
        directories: ["/tmp/extra"],
        destination: "userSettings",
      },
      {
        type: "setMode",
        mode: "acceptEdits",
        destination: "projectSettings",
      },
    ];

    let capturedPrompt: HarnessPrompt | undefined;
    let allowAlwaysRes: PermissionResult | null | undefined;
    await runWithAdapter(
      ({ options }) => ({
        async *[Symbol.asyncIterator]() {
          allowAlwaysRes = await options.canUseTool?.(
            "Bash",
            { command: "git status" },
            {
              signal: AbortSignal.any([]),
              suggestions,
              toolUseID: "tu-grant",
              requestId: "req-grant",
            },
          );
          yield {
            type: "result",
            subtype: "success",
            total_cost_usd: 0,
            session_id: "sess-grant",
          } as unknown as SDKMessage;
        },
        interrupt: async () => {},
        close: () => {},
      }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "default" }, (prompt) => {
            capturedPrompt = prompt;
            return Effect.succeed(ApprovalAllowAlways.make({}));
          }),
        );
      }),
    );

    expect(capturedPrompt?._tag).toBe("Approval");
    if (capturedPrompt?._tag === "Approval") {
      expect(capturedPrompt.alwaysAllow?.label).toContain("Bash(git status)");
      expect(capturedPrompt.alwaysAllow?.label).toContain("/tmp/extra");
      expect(capturedPrompt.alwaysAllow?.label).toContain("auto-accept file edits");
    }
    expect(allowAlwaysRes).toEqual({
      behavior: "allow",
      toolUseID: "tu-grant",
      updatedPermissions: [
        {
          type: "addRules",
          rules: [{ toolName: "Bash", ruleContent: "git status" }],
          behavior: "allow",
          destination: "session",
        },
        {
          type: "addDirectories",
          directories: ["/tmp/extra"],
          destination: "session",
        },
        {
          type: "setMode",
          mode: "acceptEdits",
          destination: "session",
        },
      ],
    });

    const grants = [
      ClaudeAllowRulesGrant.make({
        rules: [
          ClaudePermissionRule.make({
            toolName: NonBlankString.make("Bash"),
            ruleContent: "git status",
          }),
          ClaudePermissionRule.make({
            toolName: NonBlankString.make("Bash"),
            ruleContent: "echo (a, b)",
          }),
        ],
      }),
      ClaudeAddDirectoriesGrant.make({ directories: [NonBlankString.make("/tmp/extra")] }),
      ClaudeAcceptEditsGrant.make({}),
    ];

    let defaultOptions: ClaudeOptions | undefined;
    let planOptions: ClaudeOptions | undefined;

    await runWithAdapter(
      ({ options }) => {
        defaultOptions = options;
        return makeFakeHandle([
          { type: "result", subtype: "success", total_cost_usd: 0, session_id: "s1" },
        ] as unknown as ReadonlyArray<SDKMessage>);
      },
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runCollect(adapter.runTurn({ ...baseRequest, mode: "default", grants }));
      }),
    );

    await runWithAdapter(
      ({ options }) => {
        planOptions = options;
        return makeFakeHandle([
          { type: "result", subtype: "success", total_cost_usd: 0, session_id: "s2" },
        ] as unknown as ReadonlyArray<SDKMessage>);
      },
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runCollect(adapter.runTurn({ ...baseRequest, mode: "plan", grants }));
      }),
    );

    expect(defaultOptions?.settings).toEqual({
      permissions: { allow: ["Bash(git status)", String.raw`Bash(echo \(a, b\))`] },
    });
    expect(defaultOptions?.additionalDirectories).toEqual(["/tmp/extra"]);
    expect(defaultOptions?.permissionMode).toBe("acceptEdits");
    expect(planOptions?.settings).toBeUndefined();
    expect(planOptions?.additionalDirectories).toBeUndefined();
    expect(planOptions?.permissionMode).toBe("plan");
  });

  it("handles ExitPlanMode approval, keep planning feedback, and read-only role finish", async () => {
    // Claude reads the plan from a file, so it ends with a newline.
    const planInput = { plan: "1. Edit a.ts\n2. Run tests\n" };
    const seenPrompts: Array<HarnessPrompt> = [];
    const results: Array<PermissionResult | null | undefined> = [];

    await runWithAdapter(
      ({ options }) => ({
        async *[Symbol.asyncIterator]() {
          results.push(
            await options.canUseTool?.("ExitPlanMode", planInput, {
              signal: AbortSignal.any([]),
              toolUseID: "tu-plan",
              requestId: "req-plan",
            }),
          );
          results.push(
            await options.canUseTool?.(
              "Write",
              { file_path: "a.ts" },
              {
                signal: AbortSignal.any([]),
                toolUseID: "tu-write",
                requestId: "req-write",
              },
            ),
          );
          yield {
            type: "result",
            subtype: "success",
            total_cost_usd: 0,
            session_id: "sess-plan",
          } as unknown as SDKMessage;
        },
        interrupt: async () => {},
        close: () => {},
      }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "plan", allowPlanApproval: true }, (prompt) => {
            seenPrompts.push(prompt);
            return Effect.succeed(
              prompt._tag === "Plan" ? PlanApprove.make({}) : ApprovalAllow.make({}),
            );
          }),
        );
      }),
    );

    expect(seenPrompts[0]).toEqual({
      _tag: "Plan",
      plan: "1. Edit a.ts\n2. Run tests",
      canApprove: true,
    });
    expect(seenPrompts[1]?._tag).toBe("Approval");
    expect(results[0]).toEqual({
      behavior: "allow",
      updatedInput: planInput,
      updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }],
      toolUseID: "tu-plan",
    });
    expect(results[1]).toEqual({ behavior: "allow", toolUseID: "tu-write" });

    let keepPlanningRes: PermissionResult | null | undefined;
    let readOnlyRes: PermissionResult | null | undefined;

    await runWithAdapter(
      ({ options }) => ({
        async *[Symbol.asyncIterator]() {
          keepPlanningRes = await options.canUseTool?.("ExitPlanMode", planInput, {
            signal: AbortSignal.any([]),
            toolUseID: "tu-keep",
            requestId: "req-keep",
          });
          yield {
            type: "result",
            subtype: "success",
            total_cost_usd: 0,
            session_id: "sess-keep",
          } as unknown as SDKMessage;
        },
        interrupt: async () => {},
        close: () => {},
      }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "plan", allowPlanApproval: true }, () =>
            Effect.succeed(
              PlanKeepPlanning.make({ feedback: NonBlankString.make("Add error handling") }),
            ),
          ),
        );
      }),
    );

    await runWithAdapter(
      ({ options }) => ({
        async *[Symbol.asyncIterator]() {
          readOnlyRes = await options.canUseTool?.("ExitPlanMode", planInput, {
            signal: AbortSignal.any([]),
            toolUseID: "tu-ro",
            requestId: "req-ro",
          });
          yield {
            type: "result",
            subtype: "success",
            total_cost_usd: 0,
            session_id: "sess-ro",
          } as unknown as SDKMessage;
        },
        interrupt: async () => {},
        close: () => {},
      }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "plan", allowPlanApproval: false }, (prompt) => {
            expect(prompt._tag).toBe("Plan");
            if (prompt._tag === "Plan") expect(prompt.canApprove).toBe(false);
            return Effect.succeed(PlanFinishReadOnly.make({}));
          }),
        );
      }),
    );

    expect(keepPlanningRes).toEqual({
      behavior: "deny",
      message: "Keep planning. User feedback: Add error handling",
      toolUseID: "tu-keep",
    });
    expect(readOnlyRes?.behavior).toBe("deny");
    if (readOnlyRes?.behavior === "deny") {
      expect(readOnlyRes.message).toContain("read-only");
    }
  });

  it("forks a Claude session via the SDK forkSession helper and validates the returned id", async () => {
    const captured: Array<{ readonly sessionId: string; readonly options?: ForkSessionOptions }> =
      [];
    const forkFn: ClaudeForkSessionFn = async (sessionId, options) => {
      captured.push(Predicate.isNotUndefined(options) ? { sessionId, options } : { sessionId });
      return { sessionId: "claude-fork-1" };
    };
    const noopQuery: ClaudeQueryFn = () => makeFakeHandle([]);

    const forkedId = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* adapter.forkSession!(
          ClaudeForkRequest.make({
            sessionId: SessionId.make("claude-src-1"),
            cwd: NonBlankString.make("/tmp/project"),
            title: NonBlankString.make("Fork of Chat"),
          }),
        );
      }).pipe(Effect.provide(makeClaudeAdapterLayer(noopQuery, { forkSession: forkFn }))),
    );

    expect(forkedId).toBe("claude-fork-1");
    expect(captured).toEqual([
      { sessionId: "claude-src-1", options: { dir: "/tmp/project", title: "Fork of Chat" } },
    ]);

    const wrongHarness = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.flip(
          adapter.forkSession!(
            GeminiForkRequest.make({
              sessionId: SessionId.make("claude-src-1"),
              cwd: NonBlankString.make("/tmp/project"),
            }),
          ),
        );
      }).pipe(Effect.provide(makeClaudeAdapterLayer(noopQuery, { forkSession: forkFn }))),
    );
    expect(wrongHarness.reason._tag).toBe("InvalidConfig");

    const sameIdFork: ClaudeForkSessionFn = async (sessionId) => ({ sessionId });
    const unchangedErr = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.flip(
          adapter.forkSession!(
            ClaudeForkRequest.make({
              sessionId: SessionId.make("claude-src-1"),
              cwd: NonBlankString.make("/tmp/project"),
            }),
          ),
        );
      }).pipe(Effect.provide(makeClaudeAdapterLayer(noopQuery, { forkSession: sameIdFork }))),
    );
    expect(unchangedErr.reason._tag).toBe("TurnFailed");
    expect(unchangedErr.reason.message).toContain("source sessionId");

    const failingFork: ClaudeForkSessionFn = async () => {
      throw new Error("transcript missing");
    };
    const boomErr = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.flip(
          adapter.forkSession!(
            ClaudeForkRequest.make({
              sessionId: SessionId.make("claude-src-1"),
              cwd: NonBlankString.make("/tmp/project"),
            }),
          ),
        );
      }).pipe(Effect.provide(makeClaudeAdapterLayer(noopQuery, { forkSession: failingFork }))),
    );
    expect(boomErr.reason._tag).toBe("TurnFailed");
    expect(boomErr.reason.message).toContain("transcript missing");
  });
});
