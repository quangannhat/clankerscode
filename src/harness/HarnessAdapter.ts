import { Context, type Effect } from "effect";
import type * as Stream from "effect/Stream";
import type {
  ApprovalDecision,
  ApprovalPrompt,
  ForkRequest,
  HarnessError,
  HarnessEvent,
  SessionId,
  TurnRequest,
} from "./schema.ts";

export type ApprovalHandler = (prompt: ApprovalPrompt) => Effect.Effect<ApprovalDecision>;

/**
 * Deep seam for executing a single streaming turn against a CLI/SDK harness.
 * Interrupting the returned stream aborts and cleans up the underlying session turn.
 */
export class HarnessAdapter extends Context.Service<
  HarnessAdapter,
  {
    readonly runTurn: (
      request: TurnRequest,
      onApproval?: ApprovalHandler,
    ) => Stream.Stream<HarnessEvent, HarnessError>;
    readonly forkSession?: (request: ForkRequest) => Effect.Effect<SessionId, HarnessError>;
  }
>()("clankerscode/harness/HarnessAdapter") {}
