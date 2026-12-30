import { Option, Predicate, Schema } from "effect";
import { Proof, RunId } from "../domain/ticket.ts";
import type { ThreadView } from "../integrations/T3ThreadClient.ts";

/** One look at the agent's thread. */
export const AgentObservation = Schema.Union([
  Schema.TaggedStruct("Working", {}),
  Schema.TaggedStruct("Waiting", { reason: Schema.String }),
  /** The agent stopped without the proof we need to go on. */
  Schema.TaggedStruct("NoProof", {}),
  Schema.TaggedStruct("Finished", {
    proof: Proof,
    runId: RunId,
  }),
  Schema.TaggedStruct("Unreachable", { error: Schema.String }),
]).pipe(Schema.toTaggedUnion("_tag"));
export type AgentObservation = typeof AgentObservation.Type;

const decodeProof = Schema.decodeUnknownOption(Schema.fromJsonString(Proof));

/** The proof in the last fenced JSON block of a message that holds one. */
export const parseProof = (text: string): Option.Option<Proof> => {
  const blocks = [...text.matchAll(/^```json[^\n]*\n([\s\S]*?)^```/gm)];
  return Option.firstSomeOf(blocks.reverse().map((block) => decodeProof(block[1])));
};

/**
 * `seenRunId` is the run whose proof was already used, or null. Until a newer run ends, the
 * thread counts as working, so a stale proof never passes for the answer to a CI failure.
 */
export const observeThread = (view: ThreadView, seenRunId: RunId | null): AgentObservation => {
  switch (view.activity._tag) {
    case "Busy":
      return { _tag: "Working" };
    case "NeedsAnswer":
      return { _tag: "Waiting", reason: "The agent asked a question. Answer it in T3 Code." };
    case "Stopped":
      return { _tag: "Waiting", reason: `${view.activity.reason}. Continue it in T3 Code.` };
    case "Idle": {
      const { runId } = view.activity;
      if (runId === seenRunId) return { _tag: "Working" };
      const seenAt = Predicate.isNull(seenRunId)
        ? -1
        : view.messages.findLastIndex((message) => message.runId === seenRunId);
      const proof = Option.firstSomeOf(
        view.messages
          .slice(seenAt + 1)
          .filter((message) => message.role === "assistant")
          .reverse()
          .map((message) => parseProof(message.text)),
      );
      return Option.match(proof, {
        onNone: () => ({ _tag: "NoProof" }),
        onSome: (value) => ({ _tag: "Finished", proof: value, runId }),
      });
    }
  }
};
