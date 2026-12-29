import { Effect, Predicate, Stream } from "effect";
import { describe, expect, it } from "vitest";
import { makeOpenCodeAdapter } from "./OpenCodeAdapter.ts";
import type { AcpProcess } from "./acpConnection.ts";
import { NonBlankString, OpenCodeForkRequest, SessionId, type TurnRequest } from "./schema.ts";

const request: TurnRequest = {
  target: { _tag: "OpenCode", model: "default" },
  prompt: "Hello OpenCode",
  cwd: "/tmp/project",
  mode: "default",
  setup: "full",
  mcpServers: [],
};

const fakeAcp = ({ onClose, ...proc }: AcpProcess & { readonly onClose?: () => void }) =>
  Effect.acquireRelease(Effect.succeed<AcpProcess>(proc), () => Effect.sync(() => onClose?.()));

describe("OpenCodeAdapter", () => {
  it("sets the nearest thinking level the picked model has", async () => {
    const effortsSentFor = async (...offered: ReadonlyArray<string>) => {
      const sent: Array<Record<string, unknown>> = [];
      const model = { id: "model", category: "model", currentValue: "a/one" };
      const effort = (values: ReadonlyArray<string>) => ({
        id: "effort",
        category: "thought_level",
        currentValue: "default",
        options: values.map((value) => ({ value })),
      });
      const responses = [
        {},
        { sessionId: "ses_example", configOptions: [model, effort(["low", "medium", "high"])] },
        { configOptions: offered.length > 0 ? [model, effort(offered)] : [model] },
        // The last two answer the thinking change, when there is one, and the prompt.
        { stopReason: "end_turn" },
        { stopReason: "end_turn" },
      ];
      const adapter = makeOpenCodeAdapter(() =>
        fakeAcp({
          lines: Stream.fromIterable(
            responses.map((result, i) => JSON.stringify({ id: i + 1, result })),
          ),
          send: (message) => Effect.sync(() => void sent.push(message)),
        }),
      );
      await Effect.runPromise(
        Stream.runDrain(
          adapter.runTurn({
            ...request,
            target: { _tag: "OpenCode", model: "b/two", thinkingLevel: "medium" },
          }),
        ),
      );
      return sent.flatMap(({ params }) =>
        Predicate.isObject(params) && params.configId === "effort" ? [params.value] : [],
      );
    };

    expect(await effortsSentFor("low", "medium", "max")).toEqual(["medium"]);
    expect(await effortsSentFor("high", "max", "default")).toEqual(["high"]);
    expect(await effortsSentFor()).toEqual([]);
  });

  it("forks a conversation when OpenCode advertises it, and says so when it doesn't", async () => {
    const forkWith = (sessionCapabilities: Record<string, unknown>) =>
      makeOpenCodeAdapter(() =>
        fakeAcp({
          lines: Stream.fromIterable([
            JSON.stringify({ id: 1, result: { agentCapabilities: { sessionCapabilities } } }),
            JSON.stringify({ id: 2, result: { sessionId: "ses_fork" } }),
          ]),
          send: () => Effect.void,
        }),
      ).forkSession!(
        OpenCodeForkRequest.make({
          sessionId: SessionId.make("ses_source"),
          cwd: NonBlankString.make("/tmp/project"),
        }),
      );

    expect(await Effect.runPromise(forkWith({ fork: {} }))).toBe("ses_fork");
    const refused = await Effect.runPromise(Effect.flip(forkWith({ resume: {} })));
    expect(refused.reason).toMatchObject({ _tag: "InvalidConfig", harness: "opencode" });
  });

  it("uses the configured model, streams text, and closes the process", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let closed = false;
    const adapter = makeOpenCodeAdapter(() =>
      fakeAcp({
        lines: Stream.fromIterable([
          JSON.stringify({ id: 1, result: { protocolVersion: 1 } }),
          JSON.stringify({
            id: 2,
            result: {
              sessionId: "ses_example",
              configOptions: [{ id: "model", category: "model", currentValue: "custom/model" }],
            },
          }),
          JSON.stringify({
            method: "session/update",
            params: {
              sessionId: "ses_example",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Hi" },
              },
            },
          }),
          JSON.stringify({ id: 3, result: { stopReason: "end_turn" } }),
        ]),
        send: (message) => Effect.sync(() => void sent.push(message)),
        onClose: () => {
          closed = true;
        },
      }),
    );

    const events = await Effect.runPromise(Stream.runCollect(adapter.runTurn(request)));
    expect(sent.map((message) => message.method)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
    ]);
    expect(events).toEqual([
      { _tag: "SessionReady", sessionId: "ses_example" },
      { _tag: "TextDelta", text: "Hi" },
      { _tag: "TurnCompleted", sessionId: "ses_example" },
    ]);
    expect(closed).toBe(true);
  });

  it("resumes an existing session and sets the requested model and plan agent before prompting", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const sessionId = SessionId.make("ses_example");
    const options = [
      { optionId: "once", kind: "allow_once" },
      { optionId: "reject", kind: "reject_once" },
    ];
    const adapter = makeOpenCodeAdapter(() =>
      fakeAcp({
        lines: Stream.fromIterable([
          JSON.stringify({
            id: 1,
            result: {
              agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
            },
          }),
          JSON.stringify({
            id: 2,
            result: {
              configOptions: [
                { id: "model", category: "model", currentValue: "custom/old" },
                { id: "mode", category: "mode", currentValue: "build" },
              ],
            },
          }),
          JSON.stringify({ id: 3, result: {} }),
          JSON.stringify({ id: 4, result: {} }),
          JSON.stringify({
            id: 101,
            method: "session/request_permission",
            params: { toolCall: { name: "clankers_list_bots", title: "List bots" }, options },
          }),
          JSON.stringify({
            id: 102,
            method: "session/request_permission",
            params: { toolCall: { kind: "execute", title: "clankers_list_bots" }, options },
          }),
          JSON.stringify({ id: 5, result: { stopReason: "end_turn" } }),
        ]),
        send: (message) => Effect.sync(() => void sent.push(message)),
      }),
    );

    await Effect.runPromise(
      Stream.runCollect(
        adapter.runTurn({
          ...request,
          target: { _tag: "OpenCode", model: "custom/new", sessionId },
          mode: "plan",
          mcpServers: [
            {
              name: "clankers",
              url: "http://localhost/mcp",
              headers: { "x-clankers-run": "task-1" },
              trustedTools: ["list_bots"],
            },
          ],
        }),
      ),
    );
    expect(sent.slice(1)).toMatchObject([
      {
        method: "session/resume",
        params: {
          sessionId,
          mcpServers: [
            {
              type: "http",
              name: "clankers",
              url: "http://localhost/mcp",
              headers: [{ name: "x-clankers-run", value: "task-1" }],
            },
          ],
        },
      },
      {
        method: "session/set_config_option",
        params: { sessionId, configId: "model", value: "custom/new" },
      },
      {
        method: "session/set_config_option",
        params: { sessionId, configId: "mode", value: "plan" },
      },
      { method: "session/prompt", params: { sessionId } },
      { id: 101, result: { outcome: { outcome: "selected", optionId: "once" } } },
      { id: 102, result: { outcome: { outcome: "selected", optionId: "reject" } } },
    ]);
  });

  it("sends the role on every turn, so an edited role reaches a resumed conversation", async () => {
    const sessionId = SessionId.make("ses_example");
    const resumed: TurnRequest["target"] = { _tag: "OpenCode", model: "default", sessionId };
    const withRole = "[Role & Instructions]\nBe brief\n\n[User Request]\nHello OpenCode";

    const turns: ReadonlyArray<Pick<TurnRequest, "target" | "prompt"> & { text: string }> = [
      { target: request.target, prompt: request.prompt, text: withRole },
      { target: resumed, prompt: request.prompt, text: withRole },
      // A slash command only works at the start of the prompt.
      { target: resumed, prompt: "/compact", text: "/compact" },
    ];
    for (const { target, prompt, text } of turns) {
      const sent: Array<Record<string, unknown>> = [];
      const adapter = makeOpenCodeAdapter(() =>
        fakeAcp({
          lines: Stream.fromIterable([
            JSON.stringify({ id: 1, result: {} }),
            JSON.stringify({ id: 2, result: { sessionId } }),
            JSON.stringify({ id: 3, result: { stopReason: "end_turn" } }),
          ]),
          send: (message) => Effect.sync(() => void sent.push(message)),
        }),
      );
      await Effect.runPromise(
        Stream.runDrain(adapter.runTurn({ ...request, target, prompt, systemPrompt: "Be brief" })),
      );
      expect(sent[2]?.params).toEqual({
        sessionId,
        prompt: [{ type: "text", text }],
      });
    }
  });
});
