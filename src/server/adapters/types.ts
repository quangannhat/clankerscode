import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import type { ApprovalRequest, HarnessId, PermissionMode } from "../../shared/types.ts";

export class AdapterError extends Schema.TaggedError<AdapterError>()("AdapterError", {
  harness: Schema.String,
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export type ApprovalDecision = "allow" | "deny";

export type AdapterEvent =
  | { readonly type: "session.init"; readonly sessionId: string }
  | { readonly type: "text.delta"; readonly text: string }
  | {
      readonly type: "tool.started";
      readonly toolCallId: string;
      readonly name: string;
      readonly detail?: string;
    }
  | {
      readonly type: "tool.completed";
      readonly toolCallId: string;
      readonly name: string;
      readonly isError?: boolean;
    }
  | { readonly type: "approval.requested"; readonly approval: ApprovalRequest }
  | { readonly type: "turn.completed"; readonly summary: string; readonly costUsd?: number }
  | { readonly type: "turn.failed"; readonly error: string };

export interface RunTurnInput {
  readonly botId: string;
  readonly prompt: string;
  readonly systemPrompt: string;
  readonly model: string;
  readonly cwd: string;
  readonly mode: PermissionMode;
  readonly sessionId: string | null;
}

export interface ActiveTurnHandle {
  readonly events: Stream.Stream<AdapterEvent, AdapterError>;
  readonly interrupt: () => Effect.Effect<void>;
  readonly respondApproval: (approvalId: string, decision: ApprovalDecision) => Effect.Effect<void>;
}

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly label: string;
  readonly isAvailable: Effect.Effect<boolean>;
  readonly startTurn: (input: RunTurnInput) => Effect.Effect<ActiveTurnHandle, AdapterError>;
  readonly closeSession?: (botId: string) => Effect.Effect<void>;
}
