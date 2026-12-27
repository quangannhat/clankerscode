import { Effect, Layer, Match } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { makeClaudeAdapter } from "./ClaudeAdapter.ts";
import { makeGeminiAdapter, spawnAcpProcess } from "./GeminiAdapter.ts";
import { HarnessAdapter } from "./HarnessAdapter.ts";
import { makeOpenCodeAdapter, spawnOpenCode } from "./OpenCodeAdapter.ts";
import type { HarnessTarget } from "./schema.ts";

export interface RoutingAdapters {
  readonly claude: HarnessAdapter["Service"];
  readonly gemini: HarnessAdapter["Service"];
  readonly opencode: HarnessAdapter["Service"];
}

/** Route `HarnessAdapter.runTurn` exhaustively by `request.target._tag`. */
export const makeRoutingAdapter = (adapters: RoutingAdapters): HarnessAdapter["Service"] => ({
  runTurn: (request, onApproval) =>
    Match.type<HarnessTarget>().pipe(
      Match.tagsExhaustive({
        Claude: () => adapters.claude.runTurn(request, onApproval),
        Gemini: () => adapters.gemini.runTurn(request, onApproval),
        OpenCode: () => adapters.opencode.runTurn(request, onApproval),
      }),
    )(request.target),
});

export const makeRoutingAdapterLayer = (adapters: RoutingAdapters): Layer.Layer<HarnessAdapter> =>
  Layer.succeed(HarnessAdapter, makeRoutingAdapter(adapters));

export const RoutingAdapterLayer: Layer.Layer<
  HarnessAdapter,
  never,
  ChildProcessSpawner.ChildProcessSpawner
> = Layer.effect(
  HarnessAdapter,
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    makeRoutingAdapter({
      claude: makeClaudeAdapter(),
      gemini: makeGeminiAdapter((cwd) => spawnAcpProcess(spawner, cwd)),
      opencode: makeOpenCodeAdapter((cwd) => spawnOpenCode(spawner, cwd)),
    }),
  ),
);
