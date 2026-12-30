import { describe, expect, it } from "vitest";
import { NonBlankString } from "../domain/common.ts";
import { IssueKey } from "../domain/ticket.ts";
import { proof } from "../testing/world.ts";
import { branchName, prTitle } from "./ticketMessages.ts";

const ticket = (overrides: {
  readonly issueKey?: string;
  readonly summary?: string;
  readonly issueType?: string;
}) => ({
  issueKey: IssueKey.make(overrides.issueKey ?? "PROJ-123"),
  summary: overrides.summary ?? "Give each worker its own database role",
  issueUrl: NonBlankString.make("https://jira.test/browse/PROJ-123"),
  issueType: overrides.issueType,
});

describe("branchName", () => {
  it("uses fix/<key>-<slug> for bugs", () => {
    expect(branchName(ticket({ issueType: "Bug" }), "chore/")).toBe(
      "fix/PROJ-123-give-each-worker-its-own-database",
    );
  });

  it("uses feat/<key>-<slug> for stories and features", () => {
    expect(
      branchName(
        ticket({
          issueKey: "PROJ-456",
          summary: "Expose sync history retention setting",
          issueType: "Story",
        }),
        "fix/",
      ),
    ).toBe("feat/PROJ-456-expose-sync-history-retention");
  });

  it("falls back to the configured prefix for tasks and strips punctuation", () => {
    expect(
      branchName(
        ticket({
          issueKey: "APP-42",
          summary: "Cap worker pools @ 4/pod on node-1!",
          issueType: "Task",
        }),
        "fix/",
      ),
    ).toBe("fix/APP-42-cap-worker-pools-4-pod-on-node-1");
  });

  it("omits the trailing hyphen when the summary has no ASCII slug", () => {
    expect(branchName(ticket({ summary: "!!!", issueType: "Bug" }), "fix/")).toBe("fix/PROJ-123");
  });
});

describe("prTitle", () => {
  it("uses conventional commit format with the Jira key in parentheses by default", () => {
    expect(prTitle(ticket({ issueType: "Bug" }), proof)).toBe(
      "fix: Give each worker its own database role (PROJ-123)",
    );
    expect(
      prTitle(
        ticket({
          issueKey: "PROJ-456",
          summary: "Expose sync history retention setting",
          issueType: "Story",
        }),
        proof,
      ),
    ).toBe("feat: Expose sync history retention setting (PROJ-456)");
  });

  it("uses the agent-supplied prTitle and preserves the Jira key suffix even when long", () => {
    expect(
      prTitle(ticket({ issueType: "Bug" }), {
        ...proof,
        prTitle: "fix(db): give each worker its own database role (PROJ-123)",
      }),
    ).toBe("fix(db): give each worker its own database role (PROJ-123)");

    expect(
      prTitle(ticket({ issueKey: "APP-7", issueType: "Bug" }), {
        ...proof,
        prTitle: "fix(db): follow up on APP-70 migration",
      }),
    ).toBe("fix(db): follow up on APP-70 migration (APP-7)");

    const longTitle = `fix(db): ${"a".repeat(130)}`;
    const result = prTitle(ticket({ issueKey: "PROJ-123", issueType: "Bug" }), {
      ...proof,
      prTitle: longTitle,
    });
    expect(result.length).toBeLessThanOrEqual(120);
    expect(result.endsWith(" (PROJ-123)")).toBe(true);
  });

  it("handles null prTitle and blank summaries cleanly", () => {
    expect(prTitle(ticket({ issueType: "Bug" }), { ...proof, prTitle: null })).toBe(
      "fix: Give each worker its own database role (PROJ-123)",
    );
    expect(prTitle(ticket({ summary: "   ", issueType: "Bug" }), proof)).toBe("fix: PROJ-123");
  });
});
