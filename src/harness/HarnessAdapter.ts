import { Context, type Effect } from "effect";
import type * as Stream from "effect/Stream";
import type { ForkRequest, HarnessError, HarnessEvent, SessionId, TurnRequest } from "./schema.ts";
import type { HarnessPrompt, UserResponse } from "./userRequests.ts";

export type UserRequestHandler = (prompt: HarnessPrompt) => Effect.Effect<UserResponse>;

/**
 * Deep seam for executing a single streaming turn against a CLI/SDK harness.
 * Interrupting the returned stream aborts and cleans up the underlying session turn.
 */
export class HarnessAdapter extends Context.Service<
  HarnessAdapter,
  {
    readonly runTurn: (
      request: TurnRequest,
      onRequest?: UserRequestHandler,
    ) => Stream.Stream<HarnessEvent, HarnessError>;
    readonly forkSession?: (request: ForkRequest) => Effect.Effect<SessionId, HarnessError>;
  }
>()("clankerscode/harness/HarnessAdapter") {}
