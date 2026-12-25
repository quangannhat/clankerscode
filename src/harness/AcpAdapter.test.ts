import { NodeServices } from "@effect/platform-node";
import { Effect, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { describe, expect, it } from "vitest";
import type { ApprovalHandler } from "./HarnessAdapter.ts";
import { makeAcpAdapter, spawnAcpCommand, type AcpSpawnFn } from "./AcpAdapter.ts";
import type { TurnRequest } from "./schema.ts";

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
  (frames: ReadonlyArray<unknown>): AcpSpawnFn =>
  () =>
    Effect.succeed({
      lines: Stream.fromIterable(frames.map((frame) => JSON.stringify(frame))),
      send: () => Effect.void,
    });

describe("AcpAdapter", () => {
  it("still shows the tool and its input for approval when the title is null", async () => {
    const toolCall = {
      toolCallId: "call-1",
      title: null,
      kind: "execute",
      rawInput: { command: "rm x" },
    };
    const prompts: Array<Parameters<ApprovalHandler>[0]> = [];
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
            return "allow";
          }),
        ),
      ),
    );

    expect(prompts).toEqual([{ toolName: "execute", input: { command: "rm x" } }]);
    expect(events).toMatchObject([
      { _tag: "SessionReady" },
      { _tag: "ToolStarted", name: "execute" },
      { _tag: "ToolSucceeded", toolCallId: "call-1" },
      { _tag: "TurnCompleted" },
    ]);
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
