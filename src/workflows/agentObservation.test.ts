import { Option } from "effect";
import { describe, expect, it } from "vitest";
import { RunId } from "../domain/ticket.ts";
import { busyThread, idleThread, proof } from "../testing/world.ts";
import { observeThread, parseProof } from "./agentObservation.ts";

const block = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

describe("parseProof", () => {
  it("reads the last block that is a proof", () => {
    const text = [
      "Example:",
      block({ ...proof, summary: "old" }),
      "Final:",
      block(proof),
      "And some config:",
      block({ port: 3000 }),
    ].join("\n");
    expect(parseProof(text)).toEqual(Option.some(proof));
  });

  it.each([
    ["no block", "All done!"],
    ["broken JSON", "```json\n{ summary: \n```"],
    ["a missing field", block({ summary: "Done", changedFiles: [], checks: [] })],
    ["an unknown outcome", block({ ...proof, checks: [{ ...proof.checks[0], outcome: "maybe" }] })],
  ])("refuses %s", (_, text) => {
    expect(parseProof(text)).toEqual(Option.none());
  });
});

describe("observeThread", () => {
  const run1 = RunId.make("run-1");

  it("finishes with the proof of an idle thread", () => {
    expect(observeThread(idleThread("run-1", proof), null)).toEqual({
      _tag: "Finished",
      proof,
      runId: run1,
    });
  });

  it("keeps waiting while the only ended run is one whose proof was used", () => {
    expect(observeThread(idleThread("run-1", proof), run1)).toEqual({ _tag: "Working" });
  });

  it("never takes an older run's proof for a newer run", () => {
    const old = idleThread("run-1", proof);
    const view = {
      ...idleThread("run-2", "I could not fix it."),
      messages: [...old.messages, ...idleThread("run-2", "I could not fix it.").messages],
    };
    expect(observeThread(view, run1)).toEqual({ _tag: "NoProof" });
  });

  it("asks the user for questions and stopped runs", () => {
    expect(observeThread({ ...busyThread, activity: { _tag: "NeedsAnswer" } }, null)).toMatchObject(
      { _tag: "Waiting" },
    );
    const stopped = { _tag: "Stopped", reason: "Usage limit reached" } as const;
    expect(observeThread({ ...busyThread, activity: stopped }, null)).toEqual({
      _tag: "Waiting",
      reason: "Usage limit reached. Continue it in T3 Code.",
    });
  });
});
