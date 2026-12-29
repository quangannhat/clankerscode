import { fileURLToPath } from "node:url";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Config, Console, Effect, Path, Predicate, Runtime, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { DEFAULT_ROUTINES_DIR, loadRoutinesFromDir, type LoadedRoutine } from "./loader.ts";

export const CRONTAB_BEGIN = "# BEGIN clankerscode routines";
export const CRONTAB_END = "# END clankerscode routines";

class CrontabInstallError extends Schema.TaggedError<CrontabInstallError>()("CrontabInstallError", {
  message: Schema.String,
}) {
  // Already printed to stderr, so `runMain` only needs to set the exit code.
  readonly [Runtime.errorReported] = false;
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const collectStream = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);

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
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const repoDir = process.cwd();
  const routinesDir = yield* Config.String("ROUTINES_DIR").pipe(
    Config.withDefault(path.join(repoDir, DEFAULT_ROUTINES_DIR)),
  );
  const install = process.argv.includes("--install");

  const loaded = yield* loadRoutinesFromDir(routinesDir);
  if (loaded.loadErrors.length > 0) {
    for (const err of loaded.loadErrors) {
      yield* Console.error(`Error loading ${err.filePath}: ${err.message}`);
    }
    return yield* new CrontabInstallError({
      message: `Failed to load ${loaded.loadErrors.length} routine(s)`,
    });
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

  // `crontab -l` exits 1 when the user has no crontab yet; treat that as empty.
  const existing = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("crontab", ["-l"], { stdin: "ignore" }),
      );
      const [stdout, exitCode] = yield* Effect.all(
        [collectStream(handle.stdout), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return exitCode === 0 ? stdout : "";
    }),
  ).pipe(Effect.orElseSucceed(() => ""));

  const merged = mergeCrontab(existing, block);
  const [stderr, writeExitCode] = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make("crontab", ["-"], { stdin: "pipe" }));
      const [, errOut, code] = yield* Effect.all(
        [
          Stream.make(new TextEncoder().encode(merged)).pipe(Stream.run(handle.stdin)),
          collectStream(handle.stderr),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return [errOut, code] as const;
    }),
  );
  if (writeExitCode !== 0) {
    const detail = stderr.trim();
    yield* Console.error(`Failed to install crontab: ${detail}`);
    return yield* new CrontabInstallError({
      message: `Failed to install crontab: ${detail}`,
    });
  }
  yield* Console.log(`Installed ${loaded.routines.length} routine(s) into user crontab.`);
}).pipe(Effect.provide(NodeServices.layer));

const isMain =
  Predicate.isNotUndefined(process.argv[1]) && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  NodeRuntime.runMain(program);
}
