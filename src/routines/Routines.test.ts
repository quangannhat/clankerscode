import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, it } from "vitest";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import {
  NonBlankString,
  SessionId,
  SessionReady,
  TextDelta,
  TurnCompleted,
} from "../harness/schema.ts";
import {
  ApprovalPrompt,
  PlanPrompt,
  QuestionItem,
  QuestionOption,
  QuestionPrompt,
} from "../harness/userRequests.ts";
import { sqliteDatabase } from "../orchestrator/Store.ts";
import { CRONTAB_BEGIN, CRONTAB_END, mergeCrontab, renderCrontabBlock } from "./generateCron.ts";
import { loadRoutinesFromDir } from "./loader.ts";
import { Routines } from "./Routines.ts";
import { RoutineId, RoutineRun, RoutineRunId, RoutineRunRunning } from "./schema.ts";

const tempDirs: Array<string> = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "clankerscode-routines-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const sdkImportPath = path.resolve(process.cwd(), "src/routines/sdk.ts");

describe("Routines", () => {
  it("loads valid routines, isolates invalid files in loadErrors, and runs shell + LLM steps into SQLite", async () => {
    const dir = makeTempDir();

    writeFileSync(
      path.join(dir, "friday-recap.ts"),
      `import { Effect } from "effect";
import { defineRoutine, RoutineLlm, RoutineShell } from ${JSON.stringify(sdkImportPath)};

export default defineRoutine({
  id: "friday-recap",
  name: "Friday weekly recap",
  description: "Summarize shipped work",
  cron: "0 17 * * 5",
  run: Effect.gen(function* () {
    const shell = yield* RoutineShell;
    const llm = yield* RoutineLlm;
    const raw = yield* shell.run("printf 'PROJ-1 shipped\\nPROJ-2 shipped'");
    const formatted = yield* llm.complete({
      target: { _tag: "Claude", model: "claude-sonnet-5-6" },
      prompt: "Format as bullets",
      input: raw,
    });
    return { output: formatted, rawInput: raw };
  }),
});
`,
    );

    writeFileSync(
      path.join(dir, "broken-cron.ts"),
      `import { Effect } from "effect";
import { defineRoutine } from ${JSON.stringify(sdkImportPath)};

export default defineRoutine({
  id: "broken-cron",
  name: "Broken",
  cron: "not a cron",
  run: Effect.succeed("nope"),
});
`,
    );

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (req) => {
        const sessionId = SessionId.make("routine-llm-1");
        expect(req.mode).toBe("plan");
        expect(req.mcpServers).toEqual([]);
        return Stream.fromIterable([
          SessionReady.make({ sessionId }),
          TextDelta.make({ text: `## Shipped\n${req.prompt.split("---")[1]?.trim() ?? ""}` }),
          TurnCompleted.make({ sessionId }),
        ]);
      },
    });

    const Database = sqliteDatabase(":memory:");
    const RoutinesLive = Routines.layer({
      routinesDir: dir,
      enableScheduler: false,
    }).pipe(Layer.provide(Database), Layer.provide(fakeAdapter), Layer.provide(NodeServices.layer));

    await Effect.runPromise(
      Effect.gen(function* () {
        const routines = yield* Routines;

        const initial = yield* routines.list();
        expect(initial.routines).toHaveLength(1);
        expect(initial.routines[0]?.id).toBe("friday-recap");
        expect(initial.routines[0]?.paused).toBe(false);
        expect(initial.routines[0]?.nextRunAt).not.toBeNull();
        expect(initial.loadErrors).toHaveLength(1);
        expect(initial.loadErrors[0]?.filePath).toContain("broken-cron.ts");

        const id = RoutineId.make("friday-recap");
        const run = yield* routines.runNow(id, "manual");
        expect(run.state._tag).toBe("Done");
        if (run.state._tag === "Done") {
          expect(run.state.output).toContain("## Shipped");
          expect(run.state.output).toContain("PROJ-1 shipped");
          expect(run.state.rawInput).toBe("PROJ-1 shipped\nPROJ-2 shipped");
        }

        const history = yield* routines.listRuns(id);
        expect(history).toHaveLength(1);
        expect(history[0]?.id).toBe(run.id);

        yield* routines.setPaused(id, true);
        const afterPause = yield* routines.list();
        expect(afterPause.routines[0]?.paused).toBe(true);
        expect(afterPause.routines[0]?.nextRunAt).toBeNull();
      }).pipe(Effect.provide(RoutinesLive)),
    );
  });

  it("returns an empty list cleanly when routines directory does not exist", async () => {
    const missingDir = path.join(tmpdir(), `clankerscode-missing-${Date.now()}`);
    const loaded = await Effect.runPromise(
      loadRoutinesFromDir(missingDir).pipe(Effect.provide(NodeServices.layer)),
    );
    expect(loaded.routines).toEqual([]);
    expect(loaded.loadErrors).toEqual([]);
  });

  it("records failed runs in SQLite when a routine fails", async () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, "failing.ts"),
      `import { Effect } from "effect";
import { defineRoutine, RoutineShell } from ${JSON.stringify(sdkImportPath)};

export default defineRoutine({
  id: "failing",
  name: "Failing job",
  cron: "0 9 * * 1",
  run: Effect.gen(function* () {
    const shell = yield* RoutineShell;
    return yield* shell.run("echo 'boom' >&2; exit 2");
  }),
});
`,
    );

    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: () => Stream.empty,
    });
    const RoutinesLive = Routines.layer({
      routinesDir: dir,
      enableScheduler: false,
    }).pipe(
      Layer.provide(sqliteDatabase(":memory:")),
      Layer.provide(fakeAdapter),
      Layer.provide(NodeServices.layer),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const routines = yield* Routines;
        const id = RoutineId.make("failing");
        const exit = yield* routines.runNow(id, "manual").pipe(Effect.exit);
        expect(exit._tag).toBe("Failure");

        const history = yield* routines.listRuns(id);
        expect(history).toHaveLength(1);
        expect(history[0]?.state._tag).toBe("Failed");
        if (history[0]?.state._tag === "Failed") {
          expect(history[0].state.error).toContain("boom");
        }
      }).pipe(Effect.provide(RoutinesLive)),
    );
  });

  it("marks orphaned server-owned Running runs as Failed on startup", async () => {
    const dir = makeTempDir();
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: () => Stream.empty,
    });
    const dbLayer = sqliteDatabase(":memory:");
    const routineId = RoutineId.make("friday-recap");
    const orphanedRun = RoutineRun.make({
      id: RoutineRunId.make("run-orphan-1"),
      routineId,
      trigger: "manual",
      state: RoutineRunRunning.make({ startedAt: 1_700_000_000_000 }),
    });
    const encodeRun = Schema.encodeEffect(Schema.fromJsonString(RoutineRun));

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const encoded = yield* encodeRun(orphanedRun);
        yield* sql`INSERT INTO routine_runs (id, routine_id, data, started_at)
          VALUES (${orphanedRun.id}, ${routineId}, ${encoded}, ${orphanedRun.state.startedAt})`;

        const history = yield* Effect.gen(function* () {
          const routines = yield* Routines;
          return yield* routines.listRuns(routineId);
        }).pipe(
          Effect.provide(
            Routines.layer({ routinesDir: dir, enableScheduler: true }).pipe(
              Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
              Layer.provide(fakeAdapter),
              Layer.provide(NodeServices.layer),
            ),
          ),
        );

        expect(history).toHaveLength(1);
        expect(history[0]?.state._tag).toBe("Failed");
        if (history[0]?.state._tag === "Failed") {
          expect(history[0].state.error).toBe("Interrupted by server restart");
        }
      }).pipe(Effect.provide(dbLayer.pipe(Layer.provide(NodeServices.layer)))),
    );
  });

  it("declines questions, approvals, and plans during unattended routine LLM runs without hanging", async () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, "unattended.ts"),
      `import { Effect } from "effect";
import { defineRoutine, RoutineLlm } from ${JSON.stringify(sdkImportPath)};

export default defineRoutine({
  id: "unattended",
  name: "Unattended",
  cron: "0 9 * * 1",
  run: Effect.gen(function* () {
    const llm = yield* RoutineLlm;
    return yield* llm.complete({
      target: { _tag: "Claude", model: "claude-sonnet-5-6" },
      prompt: "Summarize",
    });
  }),
});
`,
    );

    const seenResponses: Array<string> = [];
    const fakeAdapter = Layer.succeed(HarnessAdapter, {
      runTurn: (_req, onRequest) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const sessionId = SessionId.make("routine-q-1");
            if (onRequest) {
              const qRes = yield* onRequest(
                QuestionPrompt.make({
                  questions: [
                    QuestionItem.make({
                      id: NonBlankString.make("q1"),
                      question: NonBlankString.make("Need help?"),
                      options: [QuestionOption.make({ label: NonBlankString.make("Yes") })],
                      multiSelect: false,
                      allowFreeText: false,
                    }),
                  ],
                }),
              );
              const aRes = yield* onRequest(
                ApprovalPrompt.make({ toolName: NonBlankString.make("Bash"), input: {} }),
              );
              const pRes = yield* onRequest(
                PlanPrompt.make({ plan: NonBlankString.make("Plan"), canApprove: false }),
              );
              seenResponses.push(qRes._tag, aRes._tag, pRes._tag);
            }
            return Stream.fromIterable([
              SessionReady.make({ sessionId }),
              TextDelta.make({ text: "Finished without user" }),
              TurnCompleted.make({ sessionId }),
            ]);
          }),
        ),
    });

    const RoutinesLive = Routines.layer({
      routinesDir: dir,
      enableScheduler: false,
    }).pipe(
      Layer.provide(sqliteDatabase(":memory:")),
      Layer.provide(fakeAdapter),
      Layer.provide(NodeServices.layer),
    );

    const run = await Effect.runPromise(
      Effect.gen(function* () {
        const routines = yield* Routines;
        return yield* routines.runNow(RoutineId.make("unattended"), "manual");
      }).pipe(Effect.provide(RoutinesLive)),
    );

    expect(run.state._tag).toBe("Done");
    expect(seenResponses).toEqual(["Dismissed", "Deny", "FinishReadOnly"]);
  });
});

describe("generateCron", () => {
  it("renders a managed crontab block and merges cleanly with existing entries", () => {
    const block = renderCrontabBlock(
      [
        {
          id: RoutineId.make("friday-recap"),
          name: NonBlankString.make("Friday weekly recap"),
          cronExpression: NonBlankString.make("0 17 * * 5"),
        },
      ],
      "/home/me/clankerscode",
      "/usr/bin/node",
    );

    expect(block).toContain(CRONTAB_BEGIN);
    expect(block).toContain(
      "0 17 * * 5 cd '/home/me/clankerscode' && '/usr/bin/node' src/routines/run.ts friday-recap",
    );
    expect(block).toContain(CRONTAB_END);

    const existing = `0 8 * * * /usr/local/bin/backup.sh\n`;
    const installed = mergeCrontab(existing, block);
    expect(installed).toContain("/usr/local/bin/backup.sh");
    expect(installed).toContain("friday-recap");

    const updatedBlock = renderCrontabBlock(
      [
        {
          id: RoutineId.make("daily-digest"),
          name: NonBlankString.make("Daily digest"),
          cronExpression: NonBlankString.make("0 9 * * 1-5"),
        },
      ],
      "/home/me/clankerscode",
      "/usr/bin/node",
    );
    const replaced = mergeCrontab(installed, updatedBlock);
    expect(replaced).toContain("/usr/local/bin/backup.sh");
    expect(replaced).not.toContain("friday-recap");
    expect(replaced).toContain("daily-digest");
  });
});
