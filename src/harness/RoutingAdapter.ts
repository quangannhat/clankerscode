import { Effect, Layer, Match, Option, Predicate } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { makeClaudeAdapter } from "./ClaudeAdapter.ts";
import { makeGeminiAdapter, spawnAcpProcess } from "./GeminiAdapter.ts";
import { HarnessAdapter } from "./HarnessAdapter.ts";
import { HarnessInfo } from "./HarnessInfo.ts";
import { makeOpenCodeAdapter, spawnOpenCode } from "./OpenCodeAdapter.ts";
import {
  HarnessError,
  InvalidConfig,
  type ForkRequest,
  type HarnessId,
  type HarnessTarget,
} from "./schema.ts";

export interface RoutingAdapters {
  readonly claude: HarnessAdapter["Service"];
  readonly gemini: HarnessAdapter["Service"];
  readonly opencode: HarnessAdapter["Service"];
}

const delegateFork = (
  harness: HarnessId,
  adapter: HarnessAdapter["Service"],
  request: ForkRequest,
) =>
  Predicate.isNotUndefined(adapter.forkSession)
    ? adapter.forkSession(request)
    : Effect.fail(
        new HarnessError({
          reason: new InvalidConfig({
            harness,
            message: `${harness} adapter does not support forking`,
          }),
        }),
      );

/** Route `HarnessAdapter` operations exhaustively by harness/target. */
export const makeRoutingAdapter = (adapters: RoutingAdapters): HarnessAdapter["Service"] => ({
  runTurn: (request, onApproval) =>
    Match.type<HarnessTarget>().pipe(
      Match.tagsExhaustive({
        Claude: () => adapters.claude.runTurn(request, onApproval),
        Gemini: () => adapters.gemini.runTurn(request, onApproval),
        OpenCode: () => adapters.opencode.runTurn(request, onApproval),
      }),
    )(request.target),
  forkSession: (request) =>
    Match.type<ForkRequest>().pipe(
      Match.tagsExhaustive({
        Claude: (req) => delegateFork("claude", adapters.claude, req),
        Gemini: (req) => delegateFork("gemini", adapters.gemini, req),
        OpenCode: (req) => delegateFork("opencode", adapters.opencode, req),
      }),
    )(request),
});

export const makeRoutingAdapterLayer = (adapters: RoutingAdapters): Layer.Layer<HarnessAdapter> =>
  Layer.succeed(HarnessAdapter, makeRoutingAdapter(adapters));

export const RoutingAdapterLayer: Layer.Layer<
  HarnessAdapter,
  never,
  ChildProcessSpawner.ChildProcessSpawner
> = Layer.effect(
  HarnessAdapter,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const info = yield* Effect.serviceOption(HarnessInfo);
    return makeRoutingAdapter({
      claude: Option.match(info, {
        onNone: () => makeClaudeAdapter(),
        onSome: ({ supportedThinkingLevels }) =>
          makeClaudeAdapter(undefined, {
            resolveSupportedThinking: (model) => supportedThinkingLevels("claude", model),
          }),
      }),
      gemini: makeGeminiAdapter((cwd) => spawnAcpProcess(spawner, cwd)),
      opencode: makeOpenCodeAdapter((cwd) => spawnOpenCode(spawner, cwd)),
    });
  }),
);
