import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import type { TicketStage } from "../domain/ticket.ts";
import { ReadModel } from "../runtime/ReadModel.ts";
import { useTestApp, until } from "../testing/app.ts";
import { busyThread, check, idleThread, issueKey, proof } from "../testing/world.ts";
import { Tickets } from "./Tickets.ts";

const app = useTestApp();

const stage = Effect.gen(function* () {
  const readModel = yield* ReadModel;
  const run = yield* readModel.ticket(issueKey);
  return Option.map(run, (found) => found.stage);
});

const reach = <Tag extends TicketStage["_tag"]>(tag: Tag) =>
  until(
    Effect.map(stage, (current) => Option.exists(current, ({ _tag }) => _tag === tag)),
    tag,
  );
const start = Effect.flatMap(Tickets, (tickets) => tickets.start(issueKey));
const act = (
  action: (tickets: Tickets["Service"]) => Effect.Effect<unknown, { readonly message: string }>,
) => Effect.flatMap(Tickets, action);

const green = { state: "active", checks: [check("build", "passed")] } as const;
const red = { state: "active", checks: [check("build", "failed", "exit code 2")] } as const;

describe("JiraTicketWorkflow", () => {
  it("takes a ticket to a green PR with one notification for the PR and one for CI", async () => {
    app.world.thread = idleThread("run-1", proof);
    app.world.ci = green;
    await app.run(Effect.andThen(start, reach("CiPassed")));

    expect(app.world.pickedUp).toEqual(["EMS-7"]);
    expect(app.world.threadsStarted).toHaveLength(1);
    expect(app.world.threadsStarted[0]).toMatchObject({ branch: "fix/EMS-7-fix-the-export" });
    expect(app.world.pushes).toEqual(["fix/EMS-7-fix-the-export"]);
    expect(app.world.prsOpened).toHaveLength(1);
    expect(app.world.prsOpened[0]?.title).toBe("fix: Fix the export (EMS-7)");
    expect(app.world.notifications.map(({ title }) => title)).toEqual([
      "EMS-7: PR #42 is open",
      "EMS-7: CI passed on PR #42",
    ]);
    const opened = app.world.notifications[0]?.body ?? "";
    for (const part of [
      proof.summary,
      "https://jira.test/browse/EMS-7",
      "https://t3.test/thread-1",
      "https://dev.azure.com/acme/pr/42",
    ]) {
      expect(opened).toContain(part);
    }

    const stored = await app.run(Effect.flatMap(ReadModel, (readModel) => readModel.notifications));
    expect(stored.map(({ id, title, read }) => ({ id, title, read }))).toEqual([
      { id: "EMS-7/ci/1", title: "EMS-7: CI passed on PR #42", read: false },
      { id: "EMS-7/pr", title: "EMS-7: PR #42 is open", read: false },
    ]);

    const afterMutations = await app.run(
      Effect.gen(function* () {
        const readModel = yield* ReadModel;
        yield* readModel.markNotificationRead(stored[0]!.id);
        const afterOne = (yield* readModel.notifications).map(({ id, read }) => ({ id, read }));
        yield* readModel.markAllNotificationsRead;
        const afterAll = (yield* readModel.notifications).map(({ id, read }) => ({ id, read }));
        yield* readModel.clearNotifications;
        const afterClear = yield* readModel.notifications;
        return { afterOne, afterAll, afterClear };
      }),
    );
    expect(afterMutations.afterOne).toEqual([
      { id: "EMS-7/ci/1", read: true },
      { id: "EMS-7/pr", read: false },
    ]);
    expect(afterMutations.afterAll).toEqual([
      { id: "EMS-7/ci/1", read: true },
      { id: "EMS-7/pr", read: true },
    ]);
    expect(afterMutations.afterClear).toEqual([]);
  });

  it("stops at any point and carries on after a restart without repeating a step", async () => {
    await app.run(Effect.andThen(start, reach("AgentWorking")));

    app.world.thread = idleThread("run-1", proof);
    await app.run(reach("CiRunning"));

    app.world.ci = green;
    await app.run(reach("CiPassed"));
    await app.run(reach("CiPassed"));

    expect(app.world.pickedUp).toHaveLength(1);
    expect(app.world.threadsStarted).toHaveLength(1);
    expect(app.world.pushes).toHaveLength(1);
    expect(app.world.notifications).toHaveLength(2);
  });

  it("resumes waits that were stored as timers", async () => {
    await app.run(Effect.andThen(start, reach("AgentWorking")), { durableSleeps: true });
    app.world.thread = idleThread("run-1", proof);
    app.world.ci = green;
    await app.run(reach("CiPassed"), { durableSleeps: true });
    expect(app.world.threadsStarted).toHaveLength(1);
    expect(app.world.notifications).toHaveLength(2);
  });

  it("finds the thread again when the app dies before saving its id", async () => {
    let created = false;
    app.world.onThreadStarted = Effect.suspend(() => {
      created = true;
      return Effect.never;
    });
    await app.run(
      Effect.andThen(
        start,
        until(
          Effect.sync(() => created),
          "the thread",
        ),
      ),
    );
    expect(app.world.threadsStarted).toHaveLength(1);

    app.world.onThreadStarted = Effect.void;
    await app.run(reach("AgentWorking"));
    expect(app.world.threadsStarted).toHaveLength(1);
  });

  it("picks a ticket up once, whoever asks", async () => {
    await app.run(
      Effect.gen(function* () {
        yield* start;
        yield* act((tickets) => tickets.scan);
        yield* act((tickets) => tickets.scan);
        yield* reach("AgentWorking");
        const again = yield* Effect.flip(start);
        expect(again.message).toBe("EMS-7 was already picked up");
      }),
    );
    expect(app.world.pickedUp).toHaveLength(1);
    expect(app.world.threadsStarted).toHaveLength(1);
  });

  it("shows a blocked agent as waiting on the user, and carries on once answered", async () => {
    app.world.thread = { ...busyThread, activity: { _tag: "NeedsAnswer" } };
    await app.run(
      Effect.gen(function* () {
        yield* start;
        yield* reach("WaitingOnUser");
        app.world.thread = busyThread;
        yield* reach("AgentWorking");
        app.world.thread = idleThread("run-1", proof);
        yield* reach("CiRunning");
      }),
    );
    // T3 Code already tells the user about the question.
    expect(app.world.notifications.map(({ title }) => title)).toEqual(["EMS-7: PR #42 is open"]);
  });

  it("asks once for a missing proof, then leaves it to the user", async () => {
    app.world.thread = idleThread("run-1", "All done!");
    await app.run(
      Effect.gen(function* () {
        yield* start;
        yield* reach("WaitingOnUser");
        expect(app.world.sent).toHaveLength(1);
        expect(app.world.sent[0]).toContain("no proof block");
        app.world.thread = idleThread("run-2", proof);
        yield* reach("CiRunning");
      }),
    );
  });

  it("parks a failed step and runs it again on retry, across a restart", async () => {
    app.world.thread = idleThread("run-1", proof);
    app.world.prError = "TF401398: the branch has no commits";
    await app.run(Effect.andThen(start, reach("StepFailed")));
    await app.run(
      Effect.gen(function* () {
        const failed = yield* stage;
        expect(Option.getOrNull(failed)).toMatchObject({
          error: "TF401398: the branch has no commits",
          step: { _tag: "OpeningPr", proof },
        });
        app.world.prError = null;
        yield* act((tickets) => tickets.retry(issueKey));
        yield* reach("CiRunning");
      }),
    );
    expect(app.world.threadsStarted).toHaveLength(1);
    expect(app.world.prsOpened).toHaveLength(1);
    expect(app.world.notifications).toHaveLength(1);
  });

  it("sends a CI failure to the same thread and waits for a new proof before CI again", async () => {
    app.world.thread = idleThread("run-1", proof);
    app.world.ci = red;
    await app.run(
      Effect.gen(function* () {
        yield* start;
        yield* reach("CiFailed");
        expect(app.world.notifications.map(({ title }) => title)).toEqual([
          "EMS-7: PR #42 is open",
          "EMS-7: CI failed on PR #42",
        ]);

        yield* act((tickets) => tickets.forwardCiFailure(issueKey));
        yield* reach("AgentWorking");
        expect(app.world.sent).toHaveLength(1);
        expect(app.world.sent[0]).toContain("exit code 2");

        // The old proof is still the thread's last message: it must not count.
        const looks = app.world.looks;
        yield* until(
          Effect.sync(() => app.world.looks > looks + 3),
          "more looks",
        );
        expect(app.world.pushes).toHaveLength(1);

        app.world.commit = "commit-2";
        app.world.ci = green;
        app.world.thread = idleThread("run-2", proof);
        yield* reach("CiPassed");
      }),
    );
    expect(app.world.pushes).toHaveLength(2);
    expect(app.world.prsOpened).toHaveLength(1);
    expect(Option.isNone(app.world.ciSince[0] ?? Option.none())).toBe(true);
    // After the second push, only results newer than that push count.
    expect(Option.isSome(app.world.ciSince.at(-1) ?? Option.none())).toBe(true);
    expect(app.world.notifications.map(({ title }) => title).at(-1)).toBe(
      "EMS-7: CI passed on PR #42",
    );
    expect(app.world.notifications).toHaveLength(3);
  });

  it("never pushes the base branch, and carries on once the thread is on another", async () => {
    app.world.thread = { ...idleThread("run-1", proof), branch: "develop" };
    await app.run(
      Effect.gen(function* () {
        yield* start;
        yield* reach("StepFailed");
        expect(app.world.pushes).toEqual([]);
        app.world.thread = { ...app.world.thread, branch: "fix/export" };
        yield* act((tickets) => tickets.retry(issueKey));
        yield* reach("CiRunning");
      }),
    );
    expect(app.world.pushes).toEqual(["fix/export"]);
  });

  it("looks at CI again when a build was re-run by hand", async () => {
    app.world.thread = idleThread("run-1", proof);
    app.world.ci = red;
    await app.run(
      Effect.gen(function* () {
        yield* start;
        yield* reach("CiFailed");
        app.world.ci = green;
        yield* act((tickets) => tickets.retry(issueKey));
        yield* reach("CiPassed");
      }),
    );
    expect(app.world.sent).toEqual([]);
    expect(app.world.pushes).toHaveLength(1);
  });

  it("passes a PR that has no CI at all, and says so", async () => {
    app.world.thread = idleThread("run-1", proof);
    await app.run(Effect.andThen(start, reach("CiPassed")));
    expect(app.world.notifications.at(-1)?.body).toContain("No CI checks ran");
  });

  it("ends when the PR is merged before CI settles", async () => {
    app.world.thread = idleThread("run-1", proof);
    app.world.ci = { state: "completed", checks: [] };
    await app.run(Effect.andThen(start, reach("PrClosed")));
    expect(app.world.notifications).toHaveLength(1);
  });

  it("stays cancelled, and does nothing more after a restart", async () => {
    await app.run(
      Effect.gen(function* () {
        yield* start;
        yield* reach("AgentWorking");
        yield* act((tickets) => tickets.cancel(issueKey));
        yield* reach("Cancelled");
      }),
    );
    app.world.thread = idleThread("run-1", proof);
    const looks = app.world.looks;
    await app.run(
      Effect.gen(function* () {
        yield* Effect.sleep("300 millis");
        yield* reach("Cancelled");
        const again = yield* Effect.flip(act((tickets) => tickets.cancel(issueKey)));
        expect(again.message).toBe("EMS-7 is already finished");
      }),
    );
    expect(app.world.looks).toBe(looks);
    expect(app.world.pushes).toEqual([]);
  });
});
