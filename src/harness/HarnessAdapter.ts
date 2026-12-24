import { Context } from "effect";
import type * as Stream from "effect/Stream";
import type { HarnessError, HarnessEvent, TurnRequest } from "./schema.ts";

/**
 * Deep seam for executing a single streaming turn against a CLI/SDK harness.
 * Interrupting the returned stream aborts and cleans up the underlying session turn.
 */
export class HarnessAdapter extends Context.Service<
  HarnessAdapter,
  {
    readonly runTurn: (request: TurnRequest) => Stream.Stream<HarnessEvent, HarnessError>;
  }
>()("clankerscode/harness/HarnessAdapter") {}
