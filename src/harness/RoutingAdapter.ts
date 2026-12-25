import { Layer, Match } from "effect";
import { makeClaudeAdapter } from "./ClaudeAdapter.ts";
import { makeGeminiAdapter } from "./GeminiAdapter.ts";
import { HarnessAdapter } from "./HarnessAdapter.ts";
import { makeOpenCodeAdapter } from "./OpenCodeAdapter.ts";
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

export const RoutingAdapterLayer: Layer.Layer<HarnessAdapter> = makeRoutingAdapterLayer({
  claude: makeClaudeAdapter(),
  gemini: makeGeminiAdapter(),
  opencode: makeOpenCodeAdapter(),
});
