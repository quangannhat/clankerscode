import { describe, expect, it } from "vitest";
import { Effect, Predicate, Schema, Stream } from "effect";
import { HarnessAdapter, type UserRequestHandler } from "./HarnessAdapter.ts";
import { makeRoutingAdapterLayer } from "./RoutingAdapter.ts";
import {
  ClaudeForkRequest,
  GeminiForkRequest,
  NonBlankString,
  OpenCodeForkRequest,
  ClaudeModel,
  GeminiModel,
  SessionId,
  SessionReady,
  TurnCompleted,
  type TurnRequest,
} from "./schema.ts";
import { ApprovalAllow } from "./userRequests.ts";

describe("RoutingAdapter", () => {
  it("routes all supported targets and forwards onApproval", async () => {
    const calls: Array<{ readonly adapter: string; readonly hasApproval: boolean }> = [];
    const forkCalls: Array<string> = [];

    const makeStub = (name: string): HarnessAdapter["Service"] => ({
      runTurn: (_request, onApproval) => {
        calls.push({ adapter: name, hasApproval: Predicate.isNotUndefined(onApproval) });
        const sessionId = Schema.decodeUnknownSync(SessionId)(`${name}-sess`);
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
      forkSession: (request) => {
        forkCalls.push(`${name}:${request.sessionId}`);
        return Effect.succeed(SessionId.make(`${name}-fork`));
      },
    });

    const layer = makeRoutingAdapterLayer({
      claude: makeStub("claude"),
      gemini: makeStub("gemini"),
      opencode: makeStub("opencode"),
    });

    const onApproval: UserRequestHandler = () => Effect.succeed(ApprovalAllow.make({}));

    const claudeReq: TurnRequest = {
      target: { _tag: "Claude", model: ClaudeModel.make("claude-sonnet-5-6") },
      prompt: "hi",
      cwd: "/tmp/p",
      mode: "default",
      setup: "full",
      mcpServers: [],
    };

    const geminiReq: TurnRequest = {
      target: { _tag: "Gemini", model: GeminiModel.make("gemini-4-neon") },
      prompt: "hi",
      cwd: "/tmp/p",
      mode: "plan",
      setup: "full",
      mcpServers: [],
    };

    const openCodeReq: TurnRequest = {
      ...claudeReq,
      target: { _tag: "OpenCode", model: "default" },
    };

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* HarnessAdapter;
        const c = yield* Stream.runCollect(adapter.runTurn(claudeReq, onApproval));
        const g = yield* Stream.runCollect(adapter.runTurn(geminiReq));
        const o = yield* Stream.runCollect(adapter.runTurn(openCodeReq, onApproval));
        const cf = yield* adapter.forkSession!(
          ClaudeForkRequest.make({
            sessionId: SessionId.make("c-1"),
            cwd: NonBlankString.make("/tmp/p"),
          }),
        );
        const gf = yield* adapter.forkSession!(
          GeminiForkRequest.make({
            sessionId: SessionId.make("g-1"),
            cwd: NonBlankString.make("/tmp/p"),
          }),
        );
        const of = yield* adapter.forkSession!(
          OpenCodeForkRequest.make({
            sessionId: SessionId.make("o-1"),
            cwd: NonBlankString.make("/tmp/p"),
          }),
        );
        return { c, g, o, cf, gf, of };
      }).pipe(Effect.provide(layer)),
    );

    expect(calls).toEqual([
      { adapter: "claude", hasApproval: true },
      { adapter: "gemini", hasApproval: false },
      { adapter: "opencode", hasApproval: true },
    ]);
    expect(forkCalls).toEqual(["claude:c-1", "gemini:g-1", "opencode:o-1"]);
    expect(results.cf).toBe("claude-fork");
    expect(results.gf).toBe("gemini-fork");
    expect(results.of).toBe("opencode-fork");
    expect(results.c.at(-1)).toEqual(
      TurnCompleted.make({ sessionId: Schema.decodeUnknownSync(SessionId)("claude-sess") }),
    );
    expect(results.o.at(-1)).toEqual(
      TurnCompleted.make({ sessionId: SessionId.make("opencode-sess") }),
    );
    expect(results.g.at(-1)).toEqual(
      TurnCompleted.make({ sessionId: Schema.decodeUnknownSync(SessionId)("gemini-sess") }),
    );
  });
});
