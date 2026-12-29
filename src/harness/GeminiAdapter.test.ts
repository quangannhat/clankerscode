import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "vitest";
import { Effect, Exit, Predicate, Schema, Stream, type Scope } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { spawnAcpCommand, type AcpProcess, type AcpSpawnFn } from "./acpConnection.ts";
import { isTrustedAcpToolTitle } from "./acpPermissions.ts";
import { makeGeminiAdapterLayer } from "./GeminiAdapter.ts";
import { HarnessAdapter } from "./HarnessAdapter.ts";
import {
  ClaudeForkRequest,
  GeminiForkRequest,
  NonBlankString,
  ClaudeModel,
  GeminiModel,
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
import {
  ApprovalAllow,
  ApprovalDeny,
  AcpAllowCallGrant,
  QuestionAnswer,
  QuestionAnswered,
  QuestionDismissed,
  type HarnessPrompt,
} from "./userRequests.ts";

const makeFakeAcp = (
  lines: ReadonlyArray<string>,
  options?: {
    onSend?: (msg: Record<string, unknown>) => void;
    onClose?: () => void;
    throwAfter?: number;
    errorToThrow?: unknown;
  },
): Effect.Effect<AcpProcess, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.succeed<AcpProcess>({
      lines: Stream.fromIterable(lines).pipe(
        Stream.zipWithIndex,
        Stream.mapEffect(([line, index]) =>
          Predicate.isNotUndefined(options?.throwAfter) && index >= options.throwAfter
            ? Effect.fail(options.errorToThrow ?? new Error("acp stdout error"))
            : Effect.succeed(line),
        ),
        Stream.concat(
          Predicate.isNotUndefined(options?.throwAfter) && options.throwAfter >= lines.length
            ? Stream.fail(options.errorToThrow ?? new Error("acp stdout error"))
            : Stream.empty,
        ),
      ),
      send: (msg) =>
        Effect.sync(() => {
          options?.onSend?.(msg);
        }),
    }),
    () =>
      Effect.sync(() => {
        options?.onClose?.();
      }),
  );

const runWithAdapter = <A, E>(spawnFn: AcpSpawnFn, effect: Effect.Effect<A, E, HarnessAdapter>) =>
  Effect.runPromise(effect.pipe(Effect.provide(makeGeminiAdapterLayer(spawnFn))));

const baseRequest: TurnRequest = {
  target: { _tag: "Gemini", model: GeminiModel.make("gemini-4-neon") },
  prompt: "Hello Gemini",
  cwd: "/tmp/project",
  mode: "plan",
  setup: "full",
  mcpServers: [],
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

  it("gives the role as a system prompt on every turn, or once in the prompt if unsupported", async () => {
    const append = {
      agentCapabilities: {
        sessionCapabilities: { resume: {} },
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
    };
    const resumeOnly = { agentCapabilities: { sessionCapabilities: { resume: {} } } };
    const sessionId = Schema.decodeUnknownSync(SessionId)("gem-role");
    const run = async (initialize: unknown, resumed: boolean) => {
      const sent: Array<Record<string, unknown>> = [];
      const lines = [
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: initialize }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId } }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }),
      ];
      await runWithAdapter(
        () => makeFakeAcp(lines, { onSend: (m) => sent.push(m) }),
        Effect.gen(function* () {
          const adapter = yield* HarnessAdapter;
          yield* Stream.runDrain(
            adapter.runTurn({
              ...baseRequest,
              target: resumed
                ? { _tag: "Gemini", model: GeminiModel.make("gemini-4-neon"), sessionId }
                : { _tag: "Gemini", model: GeminiModel.make("gemini-4-neon") },
              systemPrompt: "Be brief",
            }),
          );
        }),
      );
      return { session: sent[1]?.params, prompt: sent[2]?.params };
    };
    const plain = { sessionId, prompt: [{ type: "text", text: "Hello Gemini" }] };
    const _meta = { antigravity: { systemPrompt: { append: "Be brief" } } };

    for (const resumed of [false, true]) {
      const { session, prompt } = await run(append, resumed);
      expect(session).toMatchObject({ _meta });
      expect(prompt).toEqual(plain);
    }

    const fallback = await run(resumeOnly, true);
    expect(fallback.session).not.toHaveProperty("_meta");
    expect(fallback.prompt).toEqual(plain);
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
      result: { outcome: { outcome: "selected", optionId: "deny_once" } },
    });
    expect(defaultSent.find((m) => m.id === 99)).toEqual({
      jsonrpc: "2.0",
      id: 99,
      result: { outcome: { outcome: "selected", optionId: "allow_always" } },
    });
  });

  it("prefers exact allow_once over allow_always and uses reject_once on denial", async () => {
    const allowSent: Array<Record<string, unknown>> = [];
    const denySent: Array<Record<string, unknown>> = [];

    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "gem-exact-perm" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 55,
        method: "session/request_permission",
        params: {
          toolCall: { title: "Bash", rawInput: { cmd: "ls" } },
          options: [
            { optionId: "allow_always", kind: "allow_always" },
            { optionId: "once_ok", kind: "allow_once" },
            { optionId: "reject_always", kind: "reject_always" },
            { optionId: "once_no", kind: "reject_once" },
          ],
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }),
    ];

    await runWithAdapter(
      () => makeFakeAcp(lines, { onSend: (m) => allowSent.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "default" }, () =>
            Effect.succeed(ApprovalAllow.make({})),
          ),
        );
      }),
    );

    await runWithAdapter(
      () => makeFakeAcp(lines, { onSend: (m) => denySent.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "default" }, () =>
            Effect.succeed(ApprovalDeny.make({})),
          ),
        );
      }),
    );

    expect(allowSent.find((m) => m.id === 55)).toEqual({
      jsonrpc: "2.0",
      id: 55,
      result: { outcome: { outcome: "selected", optionId: "once_ok" } },
    });
    expect(denySent.find((m) => m.id === 55)).toEqual({
      jsonrpc: "2.0",
      id: 55,
      result: { outcome: { outcome: "selected", optionId: "once_no" } },
    });
  });

  it("wires requested model, plan/read_only mode, and session/resume vs session/load", async () => {
    const resumeSent: Array<Record<string, unknown>> = [];
    const loadSent: Array<Record<string, unknown>> = [];
    const prevSession = Schema.decodeUnknownSync(SessionId)("gem-prev-1");

    const resumeLines = [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { agentCapabilities: { sessionCapabilities: { resume: {} } } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: {
          sessionId: "gem-prev-1",
          configOptions: [
            { id: "model", category: "model", currentValue: "gemini-helium" },
            {
              id: "mode",
              category: "mode",
              currentValue: "default",
              options: [{ value: "default" }, { value: "plan" }],
            },
          ],
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 5, result: { stopReason: "end_turn" } }),
    ];

    await runWithAdapter(
      () => makeFakeAcp(resumeLines, { onSend: (m) => resumeSent.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(
          adapter.runTurn({
            ...baseRequest,
            target: {
              _tag: "Gemini",
              model: GeminiModel.make("gemini-4-neon"),
              sessionId: prevSession,
            },
            mode: "plan",
          }),
        );
      }),
    );

    expect(resumeSent.map((m) => m.method)).toEqual([
      "initialize",
      "session/resume",
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
    ]);
    expect(resumeSent[2]?.params).toEqual({
      sessionId: "gem-prev-1",
      configId: "model",
      value: "gemini-4-neon",
    });
    expect(resumeSent[3]?.params).toEqual({
      sessionId: "gem-prev-1",
      configId: "mode",
      value: "plan",
    });

    const loadLines = [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { agentCapabilities: { loadSession: true } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: {
          sessionId: "gem-prev-1",
          models: { currentModelId: "gemini-helium" },
          modes: { currentModeId: "default", availableModes: [{ id: "read_only" }] },
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 5, result: { stopReason: "end_turn" } }),
    ];

    await runWithAdapter(
      () => makeFakeAcp(loadLines, { onSend: (m) => loadSent.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Stream.runCollect(
          adapter.runTurn({
            ...baseRequest,
            target: {
              _tag: "Gemini",
              model: GeminiModel.make("gemini-4-neon"),
              sessionId: prevSession,
            },
            mode: "plan",
          }),
        );
      }),
    );

    expect(loadSent.map((m) => m.method)).toEqual([
      "initialize",
      "session/load",
      "session/set_model",
      "session/set_mode",
      "session/prompt",
    ]);
    expect(loadSent[2]?.params).toEqual({ sessionId: "gem-prev-1", modelId: "gemini-4-neon" });
    expect(loadSent[3]?.params).toEqual({ sessionId: "gem-prev-1", modeId: "read_only" });
  });

  it("extracts tool errors from ACP content, replies -32601 to unknown requests, and maps refusal stopReason", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "gem-m4" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 88, method: "fs/read_text_file", params: {} }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-err",
            status: "failed",
            content: [{ type: "content", content: { type: "text", text: "permission denied" } }],
          },
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "refusal" } }),
    ];

    const collected: Array<unknown> = [];
    const exit = await runWithAdapter(
      () => makeFakeAcp(lines, { onSend: (m) => sent.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.exit(
          adapter.runTurn(baseRequest).pipe(
            Stream.runForEach((e) =>
              Effect.sync(() => {
                collected.push(e);
              }),
            ),
          ),
        );
      }),
    );

    expect(sent.find((m) => m.id === 88)).toEqual({
      jsonrpc: "2.0",
      id: 88,
      error: { code: -32601, message: "Method not found: fs/read_text_file" },
    });
    expect(collected).toContainEqual(
      ToolFailed.make({
        toolCallId: Schema.decodeUnknownSync(ToolCallId)("tc-err"),
        error: "permission denied",
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = exit.cause.reasons[0];
      if (err?._tag === "Fail") {
        expect(err.error.reason._tag).toBe("TurnFailed");
        expect(err.error.reason.message).toContain("refused");
      }
    }
  });

  it("maps ChildProcess spawn error to StartupFailed and drains >1MB stderr without deadlock", async () => {
    const missingExit = await Effect.runPromise(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        return yield* Effect.gen(function* () {
          const adapter = yield* HarnessAdapter;
          return yield* Effect.exit(
            Stream.runCollect(adapter.runTurn({ ...baseRequest, cwd: process.cwd() })),
          );
        }).pipe(
          Effect.provide(
            makeGeminiAdapterLayer((cwd) =>
              spawnAcpCommand(spawner, "definitely-nonexistent-acp-binary-xyz", [], cwd),
            ),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    expect(Exit.isFailure(missingExit)).toBe(true);
    if (Exit.isFailure(missingExit)) {
      const err = missingExit.cause.reasons[0];
      expect(err?._tag).toBe("Fail");
      if (err?._tag === "Fail") {
        expect(err.error.reason._tag).toBe("StartupFailed");
      }
    }

    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      process.stderr.write("E".repeat(1024 * 1024 + 4096));
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
        } else if (msg.method === "session/new") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "real-sess" } }) + "\\n");
        } else if (msg.method === "session/prompt") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
          process.exit(0);
        }
      });
    `;

    const { events, stderr } = await Effect.runPromise(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        let lastStderr = "";
        const resultEvents = yield* Effect.gen(function* () {
          const adapter = yield* HarnessAdapter;
          return yield* Stream.runCollect(adapter.runTurn({ ...baseRequest, cwd: process.cwd() }));
        }).pipe(
          Effect.provide(
            makeGeminiAdapterLayer((cwd) =>
              spawnAcpCommand(spawner, "bun", ["-e", script], cwd).pipe(
                Effect.tap((proc) =>
                  Effect.addFinalizer(() =>
                    Predicate.isNotUndefined(proc.getStderr)
                      ? proc.getStderr.pipe(
                          Effect.tap((s) =>
                            Effect.sync(() => {
                              lastStderr = s;
                            }),
                          ),
                          Effect.asVoid,
                        )
                      : Effect.void,
                  ),
                ),
              ),
            ),
          ),
        );
        return { events: resultEvents, stderr: lastStderr };
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    const realSessionId = Schema.decodeUnknownSync(SessionId)("real-sess");
    expect(events).toEqual([
      SessionReady.make({ sessionId: realSessionId }),
      TurnCompleted.make({ sessionId: realSessionId }),
    ]);
    expect(stderr.length).toBeLessThanOrEqual(8192);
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
              target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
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

  it("sets default and clamped thought_level via session/set_config_option", async () => {
    const sentDefault: Array<Record<string, unknown>> = [];
    const defaultLines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: {
          sessionId: "gem-t1",
          configOptions: [
            {
              id: "model",
              category: "model",
              currentValue: "gemini-4-neon",
              options: [{ value: "gemini-4-neon" }],
            },
            {
              id: "thought_level",
              category: "thought_level",
              currentValue: "high",
              options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
            },
          ],
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } }),
    ];

    await runWithAdapter(
      () => makeFakeAcp(defaultLines, { onSend: (m) => sentDefault.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runDrain(adapter.runTurn(baseRequest));
      }),
    );

    expect(sentDefault[2]?.method).toBe("session/set_config_option");
    expect(sentDefault[2]?.params).toEqual({
      sessionId: "gem-t1",
      configId: "thought_level",
      value: "medium",
    });

    // Switching model returns narrower thought_level options; xhigh clamps to high.
    const sentClamped: Array<Record<string, unknown>> = [];
    const clampedLines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: {
          sessionId: "gem-t2",
          configOptions: [
            {
              id: "model",
              category: "model",
              currentValue: "gemini-helium",
              options: [{ value: "gemini-4-neon" }, { value: "gemini-helium" }],
            },
            {
              id: "thought_level",
              category: "thought_level",
              currentValue: "low",
              options: [
                { value: "low" },
                { value: "medium" },
                { value: "high" },
                { value: "xhigh" },
              ],
            },
          ],
        },
      }),
      // Response to setting model returns updated configOptions where xhigh is unsupported.
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        result: {
          configOptions: [
            { id: "model", category: "model", currentValue: "gemini-4-neon" },
            {
              id: "thought_level",
              category: "thought_level",
              currentValue: "low",
              options: [{ value: "low" }, { value: "high" }],
            },
          ],
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 5, result: { stopReason: "end_turn" } }),
    ];

    await runWithAdapter(
      () => makeFakeAcp(clampedLines, { onSend: (m) => sentClamped.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runDrain(
          adapter.runTurn({
            ...baseRequest,
            target: {
              _tag: "Gemini",
              model: GeminiModel.make("gemini-4-neon"),
              thinkingLevel: "xhigh",
            },
          }),
        );
      }),
    );

    expect(sentClamped[3]?.method).toBe("session/set_config_option");
    expect(sentClamped[3]?.params).toEqual({
      sessionId: "gem-t2",
      configId: "thought_level",
      value: "high",
    });
  });

  it("formats Gemini quota/usage-limit prompt errors in plain words with reset time", async () => {
    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "gem-rl" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        error: {
          code: 429,
          message: "RESOURCE_EXHAUSTED: quota exceeded, resets at 2026-12-29T20:00:00Z",
        },
      }),
    ];

    const exit = await runWithAdapter(
      () => makeFakeAcp(lines),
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
        expect(err.error.reason.message).toContain("Google Antigravity usage limit reached");
        expect(err.error.reason.message).toContain("Resets");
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

  it("delegates session/request_permission to onRequest in default mode", async () => {
    const prompts: Array<HarnessPrompt> = [];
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
            return Effect.succeed(ApprovalAllow.make({}));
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
            return Effect.succeed(ApprovalAllow.make({}));
          }),
        );
      }),
    );
    expect(prompts).toMatchObject([
      { _tag: "Approval", toolName: "write_file", input: { path: "x.ts" }, takesDenyReason: false },
    ]);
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
          adapter.runTurn({ ...baseRequest, mode: "default" }, () =>
            Effect.succeed(ApprovalDeny.make({})),
          ),
        );
      }),
    );
    expect(denySent.find((m) => m.id === 77)).toEqual({
      jsonrpc: "2.0",
      id: 77,
      result: { outcome: { outcome: "cancelled" } },
    });
  });

  it("auto-allows ACP permission requests in auto mode without invoking onRequest", async () => {
    let approvalCalls = 0;
    const sent: Array<Record<string, unknown>> = [];
    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "gem-auto-1" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 91,
        method: "session/request_permission",
        params: {
          toolCall: { title: "Run shell command", rawInput: { cmd: "bun run test" } },
          options: [{ optionId: "allow_once", kind: "allow_once" }],
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }),
    ];

    await runWithAdapter(
      () => makeFakeAcp(lines, { onSend: (m) => sent.push(m) }),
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

    expect(approvalCalls).toBe(0);
    expect(sent.find((m) => m.id === 91)).toEqual({
      jsonrpc: "2.0",
      id: 91,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
  });

  it("forks a Gemini session via ACP initialize -> session/fork and closes the process", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let closed = false;

    const fakeLines = [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            sessionCapabilities: { resume: {}, fork: {} },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: { sessionId: "gem-fork-1" },
      }),
    ];

    const forkedId = await runWithAdapter(
      () =>
        makeFakeAcp(fakeLines, {
          onSend: (msg) => sent.push(msg),
          onClose: () => {
            closed = true;
          },
        }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* adapter.forkSession!(
          GeminiForkRequest.make({
            sessionId: SessionId.make("gem-src-1"),
            cwd: NonBlankString.make("/tmp/project"),
            systemPrompt: NonBlankString.make("Be brief."),
          }),
        );
      }),
    );

    expect(forkedId).toBe("gem-fork-1");
    expect(closed).toBe(true);
    expect(sent).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "session/fork",
        params: {
          sessionId: "gem-src-1",
          cwd: "/tmp/project",
          mcpServers: [],
          _meta: { antigravity: { systemPrompt: { append: "Be brief." } } },
        },
      },
    ]);
  });

  it("refuses Gemini fork when ACP does not advertise fork, returns the same id, or errors", async () => {
    const noForkCap = await runWithAdapter(
      () =>
        makeFakeAcp([
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { resume: {} } },
            },
          }),
        ]),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.flip(
          adapter.forkSession!(
            GeminiForkRequest.make({
              sessionId: SessionId.make("gem-src-1"),
              cwd: NonBlankString.make("/tmp/project"),
            }),
          ),
        );
      }),
    );
    expect(noForkCap.reason._tag).toBe("InvalidConfig");

    const sameIdErr = await runWithAdapter(
      () =>
        makeFakeAcp([
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { fork: {} } },
            },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId: "gem-src-1" },
          }),
        ]),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.flip(
          adapter.forkSession!(
            GeminiForkRequest.make({
              sessionId: SessionId.make("gem-src-1"),
              cwd: NonBlankString.make("/tmp/project"),
            }),
          ),
        );
      }),
    );
    expect(sameIdErr.reason._tag).toBe("TurnFailed");

    const rpcErr = await runWithAdapter(
      () =>
        makeFakeAcp([
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { fork: {} } },
            },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            error: { code: -32603, message: "session not found" },
          }),
        ]),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.flip(
          adapter.forkSession!(
            GeminiForkRequest.make({
              sessionId: SessionId.make("gem-src-1"),
              cwd: NonBlankString.make("/tmp/project"),
            }),
          ),
        );
      }),
    );
    expect(rpcErr.reason._tag).toBe("TurnFailed");
    expect(rpcErr.reason.message).toContain("session not found");

    const wrongHarness = await runWithAdapter(
      () => makeFakeAcp([]),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        return yield* Effect.flip(
          adapter.forkSession!(
            ClaudeForkRequest.make({
              sessionId: SessionId.make("gem-src-1"),
              cwd: NonBlankString.make("/tmp/project"),
            }),
          ),
        );
      }),
    );
    expect(wrongHarness.reason._tag).toBe("InvalidConfig");
  });
});

describe("isTrustedAcpToolTitle", () => {
  const servers = [
    {
      name: "clankers",
      url: "http://127.0.0.1:3000/mcp",
      headers: {},
      trustedTools: ["update_work_task", "delegate_work_task"],
    },
  ];

  it("trusts the orchestrator's own MCP tools however the agent titles them", () => {
    for (const title of [
      "update_work_task",
      "clankers__update_work_task",
      "mcp__clankers__update_work_task",
      "clankers/delegate_work_task",
      "clankers.update_work_task",
      "clankers: update_work_task",
      "update_work_task (clankers MCP Server)",
      "  Update_Work_Task  ",
    ]) {
      expect(isTrustedAcpToolTitle(title, servers)).toBe(true);
    }
  });

  it("never trusts other tools, other servers, or commands that merely mention a tool", () => {
    for (const title of [
      "Run shell command",
      "grep update_work_task src",
      "other__update_work_task",
      "update_work_tasks",
      "list_bots",
    ]) {
      expect(isTrustedAcpToolTitle(title, servers)).toBe(false);
    }
    expect(isTrustedAcpToolTitle("update_work_task", [])).toBe(false);
  });

  it("routes interaction_ permission questions to the user in auto and plan modes and handles dismiss", async () => {
    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "gem-q-perm" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 41,
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "interaction_choice_1", title: "Pick a color?" },
          options: [
            { optionId: "opt_red", name: "Red", kind: "allow_once" },
            { optionId: "opt_blue", name: "Blue", kind: "allow_once" },
          ],
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }),
    ];

    for (const mode of ["plan", "default", "auto"] as const) {
      const sent: Array<Record<string, unknown>> = [];
      let seenPrompt: HarnessPrompt | undefined;
      await runWithAdapter(
        () => makeFakeAcp(lines, { onSend: (m) => sent.push(m) }),
        Effect.gen(function* () {
          const adapter = yield* HarnessAdapter;
          yield* Stream.runCollect(
            adapter.runTurn({ ...baseRequest, mode }, (prompt) => {
              seenPrompt = prompt;
              return Effect.succeed(
                QuestionAnswered.make({
                  answers: [
                    QuestionAnswer.make({
                      questionId: NonBlankString.make("interaction_choice_1"),
                      selectedLabels: [NonBlankString.make("Blue")],
                    }),
                  ],
                }),
              );
            }),
          );
        }),
      );

      expect(seenPrompt).toEqual({
        _tag: "Question",
        questions: [
          {
            id: "interaction_choice_1",
            header: "Question",
            question: "Pick a color?",
            options: [{ label: "Red" }, { label: "Blue" }],
            multiSelect: false,
            allowFreeText: false,
            required: true,
          },
        ],
      });
      expect(sent.find((m) => m.id === 41)).toEqual({
        jsonrpc: "2.0",
        id: 41,
        result: { outcome: { outcome: "selected", optionId: "opt_blue" } },
      });
    }

    const dismissedSent: Array<Record<string, unknown>> = [];
    await runWithAdapter(
      () => makeFakeAcp(lines, { onSend: (m) => dismissedSent.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "auto" }, () =>
            Effect.succeed(QuestionDismissed.make({})),
          ),
        );
      }),
    );
    expect(dismissedSent.find((m) => m.id === 41)).toEqual({
      jsonrpc: "2.0",
      id: 41,
      result: { outcome: { outcome: "cancelled" } },
    });
  });

  it("advertises form elicitation and handles Antigravity elicitation/create forms in all modes", async () => {
    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "gem-elicit" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 88,
        method: "elicitation/create",
        params: {
          mode: "form",
          message: "The agent has 2 questions.",
          requestedSchema: {
            properties: {
              q10: {
                type: "array",
                title: "Which languages?",
                items: {
                  anyOf: [
                    { const: "1", title: "TypeScript", description: "Typed JS" },
                    { const: "2", title: "Rust" },
                  ],
                },
              },
              q10_other: { type: "string", title: "Other" },
              q2: {
                type: "string",
                title: "Which pet?",
                oneOf: [
                  { const: "1", title: "Cat" },
                  { const: "2", title: "Dog" },
                ],
              },
              q2_other: { type: "string", title: "Other" },
            },
          },
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }),
    ];

    const sent: Array<Record<string, unknown>> = [];
    let seenPrompt: HarnessPrompt | undefined;
    await runWithAdapter(
      () => makeFakeAcp(lines, { onSend: (m) => sent.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "auto" }, (prompt) => {
            seenPrompt = prompt;
            return Effect.succeed(
              QuestionAnswered.make({
                answers: [
                  QuestionAnswer.make({
                    questionId: NonBlankString.make("q2"),
                    selectedLabels: [NonBlankString.make("Dog")],
                  }),
                  QuestionAnswer.make({
                    questionId: NonBlankString.make("q10"),
                    selectedLabels: [NonBlankString.make("TypeScript")],
                    freeText: "Go",
                  }),
                ],
              }),
            );
          }),
        );
      }),
    );

    expect(sent[0]).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } },
    });
    expect(seenPrompt?._tag).toBe("Question");
    if (seenPrompt?._tag === "Question") {
      expect(seenPrompt.questions.map((q) => q.id)).toEqual(["q2", "q10"]);
      expect(seenPrompt.questions[0]?.allowFreeText).toBe(true);
      expect(seenPrompt.questions[1]?.multiSelect).toBe(true);
      expect(seenPrompt.questions[1]?.allowFreeText).toBe(true);
    }
    expect(sent.find((m) => m.id === 88)).toEqual({
      jsonrpc: "2.0",
      id: 88,
      result: {
        action: "accept",
        content: {
          q2: "2",
          q10: ["1"],
          q10_other: "Go",
        },
      },
    });

    const dismissedSent: Array<Record<string, unknown>> = [];
    await runWithAdapter(
      () => makeFakeAcp(lines, { onSend: (m) => dismissedSent.push(m) }),
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        yield* Stream.runCollect(
          adapter.runTurn({ ...baseRequest, mode: "plan" }, () =>
            Effect.succeed(QuestionDismissed.make({})),
          ),
        );
      }),
    );
    expect(dismissedSent.find((m) => m.id === 88)).toEqual({
      jsonrpc: "2.0",
      id: 88,
      result: { action: "decline" },
    });
  });

  it("skips the prompt for an already allowed call in default mode, but still denies it in plan mode", async () => {
    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "gem-always" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 61,
        method: "session/request_permission",
        params: {
          toolCall: { title: "ls", kind: "execute", rawInput: { CommandLine: "ls" } },
          options: [
            { optionId: "allow", kind: "allow_once", name: "Allow" },
            { optionId: "deny", kind: "reject_once", name: "Deny" },
          ],
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }),
    ];
    const grants = [
      AcpAllowCallGrant.make({
        kind: NonBlankString.make("execute"),
        subject: NonBlankString.make(JSON.stringify(["ls", ""])),
      }),
    ];
    const replyIn = async (mode: "default" | "plan") => {
      const sent: Array<Record<string, unknown>> = [];
      let prompted = false;
      await runWithAdapter(
        () => makeFakeAcp(lines, { onSend: (m) => sent.push(m) }),
        Effect.gen(function* () {
          const adapter = yield* HarnessAdapter;
          yield* Stream.runDrain(
            adapter.runTurn({ ...baseRequest, mode, grants }, () => {
              prompted = true;
              return Effect.succeed(ApprovalAllow.make({}));
            }),
          );
        }),
      );
      return { prompted, result: sent.find((m) => m.id === 61)?.result };
    };

    expect(await replyIn("default")).toEqual({
      prompted: false,
      result: { outcome: { outcome: "selected", optionId: "allow" } },
    });
    expect(await replyIn("plan")).toEqual({
      prompted: false,
      result: { outcome: { outcome: "selected", optionId: "deny" } },
    });
  });
});
