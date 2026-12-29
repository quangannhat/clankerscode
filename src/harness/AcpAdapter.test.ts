import { NodeServices } from "@effect/platform-node";
import { Effect, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { describe, expect, it } from "vitest";
import type { UserRequestHandler } from "./HarnessAdapter.ts";
import { makeAcpAdapter, spawnAcpCommand, type AcpSpawnFn } from "./AcpAdapter.ts";
import { NonBlankString, type TurnRequest } from "./schema.ts";
import {
  AcpAllowCallGrant,
  ApprovalAllow,
  ApprovalAllowAlways,
  QuestionAnswer,
  QuestionAnswered,
  QuestionDismissed,
  type UserResponse,
} from "./userRequests.ts";

const request: TurnRequest = {
  target: { _tag: "OpenCode", model: "default" },
  prompt: "Hello",
  cwd: process.cwd(),
  mode: "default",
  setup: "full",
  mcpServers: [],
};

const makeAdapter = (spawnFn: AcpSpawnFn) =>
  makeAcpAdapter({ tag: "OpenCode", id: "opencode", command: "opencode acp" }, spawnFn);

const handshake = [
  { id: 1, result: {} },
  { id: 2, result: { sessionId: "ses_example" } },
];

const fakeSpawn =
  (
    frames: ReadonlyArray<unknown>,
    onSend: (message: Record<string, unknown>) => void = () => {},
  ): AcpSpawnFn =>
  () =>
    Effect.succeed({
      lines: Stream.fromIterable(frames.map((frame) => JSON.stringify(frame))),
      send: (message) => Effect.sync(() => onSend(message)),
    });

describe("AcpAdapter", () => {
  it("still shows the tool and its input for approval when the title is null", async () => {
    const toolCall = {
      toolCallId: "call-1",
      title: null,
      kind: "execute",
      rawInput: { command: "rm x" },
    };
    const prompts: Array<Parameters<UserRequestHandler>[0]> = [];
    const adapter = makeAdapter(
      fakeSpawn([
        ...handshake,
        {
          method: "session/update",
          params: { update: { sessionUpdate: "tool_call", ...toolCall } },
        },
        { id: 90, method: "session/request_permission", params: { toolCall, options: [] } },
        {
          method: "session/update",
          params: {
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "call-1",
              status: "completed",
              detail: null,
              error: null,
            },
          },
        },
        { id: 3, result: { stopReason: "end_turn" } },
      ]),
    );

    const events = await Effect.runPromise(
      Stream.runCollect(
        adapter.runTurn(request, (prompt) =>
          Effect.sync(() => {
            prompts.push(prompt);
            return ApprovalAllow.make({});
          }),
        ),
      ),
    );

    expect(prompts).toMatchObject([
      { _tag: "Approval", toolName: "execute", input: { command: "rm x" } },
    ]);
    expect(events).toMatchObject([
      { _tag: "SessionReady" },
      { _tag: "ToolStarted", name: "execute" },
      { _tag: "ToolSucceeded", toolCallId: "call-1" },
      { _tag: "TurnCompleted" },
    ]);
  });

  const permission = (id: number, toolCall: Record<string, unknown>) => ({
    id,
    method: "session/request_permission",
    params: {
      toolCall,
      options: [
        { optionId: "once", kind: "allow_once", name: "Allow once" },
        { optionId: "always", kind: "allow_always", name: "Always allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    },
  });

  const runCapturing = async (
    frames: ReadonlyArray<Record<string, unknown>>,
    respond: () => UserResponse,
    overrides: Partial<TurnRequest> = {},
  ) => {
    const sent: Array<Record<string, unknown>> = [];
    const prompts: Array<Parameters<UserRequestHandler>[0]> = [];
    await Effect.runPromise(
      Stream.runDrain(
        makeAdapter(
          fakeSpawn(
            [...handshake, ...frames, { id: 3, result: { stopReason: "end_turn" } }],
            (message) => sent.push(message),
          ),
        ).runTurn({ ...request, ...overrides }, (prompt) =>
          Effect.sync(() => {
            prompts.push(prompt);
            return respond();
          }),
        ),
      ),
    );
    return { prompts, resultOf: (id: number) => sent.find((message) => message.id === id)?.result };
  };

  it("remembers an always-allowed command itself, matches it exactly, and only ever tells the agent once", async () => {
    const shell = (command: string) => ({
      toolCallId: "call-1",
      kind: "execute",
      title: "Run a command",
      rawInput: { command },
    });
    const { prompts, resultOf } = await runCapturing(
      [permission(90, shell("ls")), permission(91, shell("ls")), permission(92, shell("ls -a"))],
      () => ApprovalAllowAlways.make({}),
    );
    const once = { outcome: { outcome: "selected", optionId: "once" } };
    expect(prompts.map((prompt) => prompt._tag === "Approval" && prompt.input)).toEqual([
      { command: "ls" },
      { command: "ls -a" },
    ]);
    expect([resultOf(90), resultOf(91), resultOf(92)]).toEqual([once, once, once]);

    const saved = await runCapturing(
      [permission(90, shell("ls"))],
      () => ApprovalAllowAlways.make({}),
      {
        grants: [
          AcpAllowCallGrant.make({
            kind: NonBlankString.make("execute"),
            subject: NonBlankString.make("ls"),
          }),
        ],
      },
    );
    expect(saved.prompts).toEqual([]);
    expect(saved.resultOf(90)).toEqual(once);
  });

  it("does not offer always allow when the request doesn't say what would run", async () => {
    const { prompts } = await runCapturing(
      [
        permission(90, { toolCallId: "call-1", kind: "execute", title: "Tidy up" }),
        permission(91, { toolCallId: "call-2", kind: "edit" }),
      ],
      () => ApprovalAllow.make({}),
    );
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) expect(prompt).not.toHaveProperty("alwaysAllow");
  });

  it("answers OpenCode's question form, and dismissing it keeps the turn going", async () => {
    const form = {
      id: 90,
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Questions",
        requestedSchema: {
          type: "object",
          properties: {
            q0: {
              type: "string",
              title: "Color",
              description: "Pick red or blue.",
              oneOf: [
                { const: "Red", title: "Red" },
                { const: "Blue", title: "Blue" },
              ],
            },
            q0_custom: { type: "string", title: "Color (other)", description: "Type your own" },
          },
          required: [],
        },
      },
    };
    const answered = await runCapturing([form], () =>
      QuestionAnswered.make({
        answers: [
          QuestionAnswer.make({
            questionId: NonBlankString.make("q0"),
            selectedLabels: [],
            freeText: "Green",
          }),
        ],
      }),
    );
    expect(answered.prompts).toMatchObject([
      { _tag: "Question", questions: [{ id: "q0", allowFreeText: true }] },
    ]);
    expect(answered.resultOf(90)).toEqual({ action: "accept", content: { q0_custom: "Green" } });

    const dismissed = await runCapturing([form], () => QuestionDismissed.make({}));
    expect(dismissed.resultOf(90)).toEqual({ action: "accept", content: {} });
  });

  it("fails the turn when the agent exits before completing it", async () => {
    const error = await Effect.runPromise(
      Effect.flip(Stream.runCollect(makeAdapter(fakeSpawn(handshake)).runTurn(request))),
    );
    expect(error.reason).toMatchObject({
      _tag: "TurnFailed",
      harness: "opencode",
      message: "ACP stream ended before the turn completed",
    });
  });

  it("force-kills an agent that ignores SIGTERM", { timeout: 10_000 }, async () => {
    const script = `
      process.on("SIGTERM", () => {});
      setTimeout(() => process.exit(0), 7000);
      const reply = (id, result) => console.log(JSON.stringify({ id, result }));
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (method === "initialize") reply(id, {});
        if (method === "session/new") reply(id, { sessionId: "ses_example" });
        if (method === "session/prompt") reply(id, { stopReason: "end_turn" });
      });
    `;
    const startedAt = performance.now();
    await Effect.runPromise(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const adapter = makeAdapter((cwd) =>
          spawnAcpCommand(spawner, process.execPath, ["-e", script], cwd),
        );
        yield* Stream.runDrain(adapter.runTurn(request));
      }).pipe(Effect.provide(NodeServices.layer)),
    );
    expect(performance.now() - startedAt).toBeLessThan(5500);
  });
});
