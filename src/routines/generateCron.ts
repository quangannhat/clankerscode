import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, Path, Predicate } from "effect";
import { DEFAULT_ROUTINES_DIR, loadRoutinesFromDir, type LoadedRoutine } from "./loader.ts";

export const CRONTAB_BEGIN = "# BEGIN clankerscode routines";
export const CRONTAB_END = "# END clankerscode routines";

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** Render the managed crontab block for all loaded routines. */
export const renderCrontabBlock = (
  routines: ReadonlyArray<Pick<LoadedRoutine, "id" | "name" | "cronExpression">>,
  repoDir: string,
  nodeBin: string = process.execPath,
): string => {
  const lines = [CRONTAB_BEGIN];
  for (const routine of routines) {
    lines.push(`# ${routine.name}`);
    lines.push(
      `${routine.cronExpression} cd ${shellQuote(repoDir)} && ${shellQuote(nodeBin)} src/routines/run.ts ${routine.id}`,
    );
  }
  lines.push(CRONTAB_END);
  return `${lines.join("\n")}\n`;
};

/**
 * Replace an existing `# BEGIN clankerscode routines` ... `# END clankerscode routines`
 * section in `existing`, or append `block` if none exists.
 */
export const mergeCrontab = (existing: string, block: string): string => {
  const normalizedBlock = block.trimEnd();
  const beginIdx = existing.indexOf(CRONTAB_BEGIN);
  const endIdx = existing.indexOf(CRONTAB_END);

  if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
    const before = existing.slice(0, beginIdx).trimEnd();
    const after = existing.slice(endIdx + CRONTAB_END.length).trimStart();
    const parts = [before, normalizedBlock, after].filter((part) => part.length > 0);
    return `${parts.join("\n\n")}\n`;
  }

  const trimmed = existing.trimEnd();
  return trimmed.length === 0 ? `${normalizedBlock}\n` : `${trimmed}\n\n${normalizedBlock}\n`;
};

const program = Effect.gen(function* () {
  const path = yield* Path.Path;
  const repoDir = process.cwd();
  const routinesDir = process.env.ROUTINES_DIR ?? path.join(repoDir, DEFAULT_ROUTINES_DIR);
  const install = process.argv.includes("--install");

  const loaded = yield* loadRoutinesFromDir(routinesDir);
  if (loaded.loadErrors.length > 0) {
    for (const err of loaded.loadErrors) {
      yield* Console.error(`Error loading ${err.filePath}: ${err.message}`);
    }
    process.exitCode = 1;
    return;
  }

  if (loaded.routines.length === 0) {
    yield* Console.log(`No routines found in ${loaded.routinesDir}.`);
    yield* Console.log(
      `Add a *.ts file exporting \`defineRoutine({ id, name, cron, run })\` there first.`,
    );
    return;
  }

  const block = renderCrontabBlock(loaded.routines, repoDir);

  if (!install) {
    yield* Console.log(block.trimEnd());
    yield* Console.log("\n# To install into your user crontab, run:");
    yield* Console.log("#   bun run generate-cron -- --install");
    return;
  }

  const read = yield* Effect.sync(() => spawnSync("crontab", ["-l"], { encoding: "utf8" }));
  // `crontab -l` exits 1 when the user has no crontab yet; treat that as empty.
  const existing = read.status === 0 ? (read.stdout ?? "") : "";
  const merged = mergeCrontab(existing, block);
  const write = yield* Effect.sync(() =>
    spawnSync("crontab", ["-"], { input: merged, encoding: "utf8" }),
  );
  if (write.status !== 0) {
    yield* Console.error(`Failed to install crontab: ${(write.stderr ?? "").trim()}`);
    process.exitCode = 1;
    return;
  }
  yield* Console.log(`Installed ${loaded.routines.length} routine(s) into user crontab.`);
}).pipe(Effect.provide(NodeServices.layer));

const isMain =
  Predicate.isNotUndefined(process.argv[1]) && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  NodeRuntime.runMain(program);
}
