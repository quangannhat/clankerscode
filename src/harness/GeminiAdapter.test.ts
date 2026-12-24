import { describe, expect, it } from "bun:test";
import { Effect, Exit, Predicate, Schema, Stream } from "effect";
import { makeGeminiAdapterLayer, type AcpProcess, type AcpSpawnFn } from "./GeminiAdapter.ts";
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

const makeFakeAcp = (
  lines: ReadonlyArray<string>,
  options?: {
    onSend?: (msg: Record<string, unknown>) => void;
    onClose?: () => void;
    throwAfter?: number;
    errorToThrow?: unknown;
  },
): AcpProcess => ({
  lines: {
    async *[Symbol.asyncIterator]() {
      let count = 0;
      for (const line of lines) {
        if (Predicate.isNotUndefined(options?.throwAfter) && count >= options.throwAfter) {
          throw options.errorToThrow ?? new Error("acp stdout error");
        }
        count += 1;
        yield line;
      }
      if (Predicate.isNotUndefined(options?.throwAfter) && count >= options.throwAfter) {
        throw options.errorToThrow ?? new Error("acp stdout error");
      }
    },
  },
  send: (msg) => {
    options?.onSend?.(msg);
  },
  close: () => {
    options?.onClose?.();
  },
});

const runWithAdapter = <A, E>(spawnFn: AcpSpawnFn, effect: Effect.Effect<A, E, HarnessAdapter>) =>
  Effect.runPromise(effect.pipe(Effect.provide(makeGeminiAdapterLayer(spawnFn))));

const baseRequest: TurnRequest = {
  target: { _tag: "Gemini", model: "gemini-4-neon" },
  prompt: "Hello Gemini",
  cwd: "/tmp/project",
  mode: "plan",
};

describe("GeminiAdapter", () => {
  it("runs initialize -> session/new -> session/prompt and maps streaming events", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let closed = false;

    const fakeLines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "gem-sess-1" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hello " },
          },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            title: "read_file",
            rawInput: { path: "README.md" },
          },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-1",
            status: "completed",
            detail: "read 10 lines",
          },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-2",
            kind: "shell",
          },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-2",
            status: "failed",
            error: "exit 1",
          },
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }),
    ];

    const events = await runWithAdapter(
      () =>
        makeFakeAcp(fakeLines, {
          onSend: (msg) => sent.push(msg),
          onClose: () => {
            closed = true;
          },
        }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, systemPrompt: "Be brief" }),
        );
      }),
    );

    expect(sent.map((m) => m.method)).toEqual(["initialize", "session/new", "session/prompt"]);
    expect(sent[2]).toEqual({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: "gem-sess-1",
        prompt: [
          {
            type: "text",
            text: "[Role & Instructions]\nBe brief\n\n[User Request]\nHello Gemini",
          },
        ],
      },
    });
    expect(sent.some((m) => m.method === "session/cancel")).toBe(false);
    expect(closed).toBe(true);

    const expectedSessionId = Schema.decodeUnknownSync(SessionId)("gem-sess-1");
    const tc1 = Schema.decodeUnknownSync(ToolCallId)("tc-1");
    const tc2 = Schema.decodeUnknownSync(ToolCallId)("tc-2");

    expect(events).toEqual([
      SessionReady.make({ sessionId: expectedSessionId }),
      TextDelta.make({ text: "Hello " }),
      ToolStarted.make({ toolCallId: tc1, name: "read_file", input: { path: "README.md" } }),
      ToolSucceeded.make({ toolCallId: tc1, detail: "read 10 lines" }),
      ToolStarted.make({ toolCallId: tc2, name: "shell", input: {} }),
      ToolFailed.make({ toolCallId: tc2, error: "exit 1" }),
      TurnCompleted.make({ sessionId: expectedSessionId }),
    ]);
  });

  it("handles session/request_permission per permission mode", async () => {
    const planSent: Array<Record<string, unknown>> = [];
    const defaultSent: Array<Record<string, unknown>> = [];

    const permissionLines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "gem-perm" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "session/request_permission",
        params: {
          options: [
            { optionId: "deny_once", kind: "reject_once" },
            { optionId: "allow_always", kind: "allow_always" },
          ],
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }),
    ];

    await runWithAdapter(
      () => makeFakeAcp(permissionLines, { onSend: (m) => planSent.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(adapter.runTurn({ ...baseRequest, mode: "plan" }));
      }),
    );

    await runWithAdapter(
      () => makeFakeAcp(permissionLines, { onSend: (m) => defaultSent.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(adapter.runTurn({ ...baseRequest, mode: "default" }));
      }),
    );

    expect(planSent.find((m) => m.id === 99)).toEqual({
      jsonrpc: "2.0",
      id: 99,
      result: { outcome: { outcome: "cancelled" } },
    });
    expect(defaultSent.find((m) => m.id === 99)).toEqual({
      jsonrpc: "2.0",
      id: 99,
      result: { outcome: { outcome: "selected", optionId: "allow_always" } },
    });
  });

  it("rejects non-Gemini target with InvalidConfig without spawning", async () => {
    let spawned = false;
    const exit = await runWithAdapter(
      () => {
        spawned = true;
        return makeFakeAcp([]);
      },
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.exit(
          Stream.runCollect(
            adapter.runTurn({
              ...baseRequest,
              target: { _tag: "Claude", model: "claude-sonnet-4-6" },
            }),
          ),
        );
      }),
    );

    expect(spawned).toBe(false);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = exit.cause.reasons[0];
      expect(err?._tag).toBe("Fail");
      if (err?._tag === "Fail") {
        expect(err.error.reason._tag).toBe("InvalidConfig");
      }
    }
  });

  it("maps spawn throw to StartupFailed", async () => {
    const exit = await runWithAdapter(
      () => {
        throw new Error("agy binary not found");
      },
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

  it("maps ACP error, cancelled stopReason, and malformed JSON to TurnFailed", async () => {
    const handshake = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "gem-err" } }),
    ];

    const exitRpcErr = await runWithAdapter(
      () =>
        makeFakeAcp([
          ...handshake,
          JSON.stringify({ jsonrpc: "2.0", id: 3, error: { code: -32000, message: "quota hit" } }),
        ]),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.exit(Stream.runCollect(adapter.runTurn(baseRequest)));
      }),
    );

    expect(Exit.isFailure(exitRpcErr)).toBe(true);
    if (Exit.isFailure(exitRpcErr)) {
      const err = exitRpcErr.cause.reasons[0];
      if (err?._tag === "Fail") {
        expect(err.error.reason._tag).toBe("TurnFailed");
        expect(err.error.reason.message).toContain("quota hit");
      }
    }

    const exitCancelled = await runWithAdapter(
      () =>
        makeFakeAcp([
          ...handshake,
          JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } }),
        ]),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.exit(Stream.runCollect(adapter.runTurn(baseRequest)));
      }),
    );

    expect(Exit.isFailure(exitCancelled)).toBe(true);
    if (Exit.isFailure(exitCancelled)) {
      const err = exitCancelled.cause.reasons[0];
      if (err?._tag === "Fail") {
        expect(err.error.reason._tag).toBe("TurnFailed");
        expect(err.error.reason.message).toContain("cancelled");
      }
    }

    const exitBadJson = await runWithAdapter(
      () => makeFakeAcp([...handshake, "{not-json"]),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.exit(Stream.runCollect(adapter.runTurn(baseRequest)));
      }),
    );

    expect(Exit.isFailure(exitBadJson)).toBe(true);
    if (Exit.isFailure(exitBadJson)) {
      const err = exitBadJson.cause.reasons[0];
      if (err?._tag === "Fail") {
        expect(err.error.reason._tag).toBe("TurnFailed");
      }
    }
  });

  it("sends session/cancel and closes process on early stream termination", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let closed = false;

    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "gem-early" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "one" } },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "two" } },
        },
      }),
    ];

    const events = await runWithAdapter(
      () =>
        makeFakeAcp(lines, {
          onSend: (msg) => sent.push(msg),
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
    expect(closed).toBe(true);
    expect(sent).toContainEqual({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "gem-early" },
    });
  });

  it("delegates session/request_permission to onApproval in default mode", async () => {
    const prompts: Array<{ readonly toolName: string; readonly input: unknown }> = [];
    const allowSent: Array<Record<string, unknown>> = [];
    const denySent: Array<Record<string, unknown>> = [];
    const planSent: Array<Record<string, unknown>> = [];

    const permissionLines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "gem-perm-cb" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "session/request_permission",
        params: {
          toolCall: { title: "write_file", rawInput: { path: "x.ts" } },
          options: [{ optionId: "allow_once", kind: "allow_once" }],
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }),
    ];

    await runWithAdapter(
      () => makeFakeAcp(permissionLines, { onSend: (m) => planSent.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "plan" }, (prompt) => {
            prompts.push(prompt);
            return Effect.succeed("allow");
          }),
        );
      }),
    );
    expect(prompts).toHaveLength(0);
    expect(planSent.find((m) => m.id === 77)).toEqual({
      jsonrpc: "2.0",
      id: 77,
      result: { outcome: { outcome: "cancelled" } },
    });

    await runWithAdapter(
      () => makeFakeAcp(permissionLines, { onSend: (m) => allowSent.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "default" }, (prompt) => {
            prompts.push(prompt);
            return Effect.succeed("allow");
          }),
        );
      }),
    );
    expect(prompts).toEqual([{ toolName: "write_file", input: { path: "x.ts" } }]);
    expect(allowSent.find((m) => m.id === 77)).toEqual({
      jsonrpc: "2.0",
      id: 77,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });

    await runWithAdapter(
      () => makeFakeAcp(permissionLines, { onSend: (m) => denySent.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "default" }, () => Effect.succeed("deny")),
        );
      }),
    );
    expect(denySent.find((m) => m.id === 77)).toEqual({
      jsonrpc: "2.0",
      id: 77,
      result: { outcome: { outcome: "cancelled" } },
    });
  });
});
