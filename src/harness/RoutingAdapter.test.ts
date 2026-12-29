import { describe, expect, it } from "vitest";
import { Effect, Predicate, Schema, Stream } from "effect";
import { HarnessAdapter, type ApprovalHandler } from "./HarnessAdapter.ts";
import { makeRoutingAdapterLayer } from "./RoutingAdapter.ts";
import { SessionId, SessionReady, TurnCompleted, type TurnRequest } from "./schema.ts";

describe("RoutingAdapter", () => {
  it("routes all supported targets and forwards onApproval", async () => {
    const calls: Array<{ readonly adapter: string; readonly hasApproval: boolean }> = [];

    const makeStub = (name: string): HarnessAdapter["Service"] => ({
      runTurn: (_request, onApproval) => {
        calls.push({ adapter: name, hasApproval: Predicate.isNotUndefined(onApproval) });
        const sessionId = Schema.decodeUnknownSync(SessionId)(`${name}-sess`);
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
    });

    const layer = makeRoutingAdapterLayer({
      claude: makeStub("claude"),
      gemini: makeStub("gemini"),
      opencode: makeStub("opencode"),
    });

    const onApproval: ApprovalHandler = () => Effect.succeed("allow");

    const claudeReq: TurnRequest = {
      target: { _tag: "Claude", model: "claude-sonnet-5-6" },
      prompt: "hi",
      cwd: "/tmp/p",
      mode: "default",
      setup: "full",
      mcpServers: [],
    };

    const geminiReq: TurnRequest = {
      target: { _tag: "Gemini", model: "gemini-4-neon" },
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
        return { c, g, o };
      }).pipe(Effect.provide(layer)),
    );

    expect(calls).toEqual([
      { adapter: "claude", hasApproval: true },
      { adapter: "gemini", hasApproval: false },
      { adapter: "opencode", hasApproval: true },
    ]);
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
