import { Clock, Cron, Effect, FileSystem, Option, Path, Predicate, Result, Schema } from "effect";
import { NonBlankString } from "../harness/schema.ts";
import { RoutineId, type RoutineLoadError } from "./schema.ts";
import { lookupRoutineDefinition, type RoutineDefinition } from "./sdk.ts";

export const DEFAULT_ROUTINES_DIR = "local/routines";

class RoutineValidationError extends Schema.TaggedError<RoutineValidationError>()(
  "RoutineValidationError",
  {
    message: Schema.String,
  },
) {}

export interface LoadedRoutine {
  readonly id: RoutineId;
  readonly name: NonBlankString;
  readonly description?: string;
  readonly cronExpression: NonBlankString;
  readonly cron: Cron.Cron;
  readonly filePath: string;
  readonly run: RoutineDefinition["run"];
}

export interface LoadRoutinesResult {
  readonly routinesDir: string;
  readonly routines: ReadonlyArray<LoadedRoutine>;
  readonly loadErrors: ReadonlyArray<RoutineLoadError>;
}

const decodeRoutineId = Schema.decodeUnknownEffect(RoutineId);
const decodeNonBlank = Schema.decodeUnknownEffect(NonBlankString);

const isRoutineFile = (name: string): boolean =>
  name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts");

const validationFailure = (message: string) => new RoutineValidationError({ message });

const validateModule = Effect.fn("routines.validateModule")(function* (
  filePath: string,
  mod: unknown,
) {
  if (!Predicate.isObject(mod) || !("default" in mod)) {
    return yield* validationFailure("File must `export default defineRoutine({ ... })`");
  }
  const def = lookupRoutineDefinition(mod.default);
  if (Predicate.isUndefined(def)) {
    return yield* validationFailure("Default export must be created with `defineRoutine({ ... })`");
  }
  const id = yield* decodeRoutineId(def.id).pipe(
    Effect.mapError(() =>
      validationFailure(
        "Invalid `id`: must be a non-empty slug (letters, digits, `-`, `_`, starting with a letter or digit)",
      ),
    ),
  );
  const name = yield* decodeNonBlank(def.name).pipe(
    Effect.mapError(() => validationFailure("Invalid `name`: must be a non-blank string")),
  );
  const cronExpression = yield* decodeNonBlank(def.cron).pipe(
    Effect.mapError(() =>
      validationFailure("Invalid `cron`: must be a non-blank 5-field cron expression"),
    ),
  );
  if (cronExpression.trim().split(/\s+/).length !== 5) {
    return yield* validationFailure(
      `Invalid cron expression "${cronExpression}": expected a 5-field cron expression (minute hour day month weekday)`,
    );
  }
  const parsedCron = Cron.parse(cronExpression);
  if (Result.isFailure(parsedCron)) {
    return yield* validationFailure(
      `Invalid cron expression "${cronExpression}": ${parsedCron.failure.message}`,
    );
  }
  if (!Effect.isEffect(def.run)) {
    return yield* validationFailure("Invalid `run`: must be an Effect");
  }
  const description =
    Predicate.isString(def.description) && def.description.trim().length > 0
      ? def.description.trim()
      : undefined;
  const loaded: LoadedRoutine = Predicate.isNotUndefined(description)
    ? {
        id,
        name,
        description,
        cronExpression,
        cron: parsedCron.success,
        filePath,
        run: def.run,
      }
    : {
        id,
        name,
        cronExpression,
        cron: parsedCron.success,
        filePath,
        run: def.run,
      };
  return loaded;
});

/**
 * Scan `routinesDir` for `*.ts` routine modules. Missing directory returns an
 * empty list cleanly; invalid files are returned in `loadErrors` rather than
 * crashing the server.
 */
export const loadRoutinesFromDir = Effect.fn("routines.loadRoutinesFromDir")(function* (
  routinesDir: string,
): Effect.fn.Return<LoadRoutinesResult, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvedDir = path.resolve(routinesDir);
  const exists = yield* fs.exists(resolvedDir).pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return { routinesDir: resolvedDir, routines: [], loadErrors: [] };
  }

  const entries = yield* fs
    .readDirectory(resolvedDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const files = [...entries].filter(isRoutineFile).sort((a, b) => a.localeCompare(b));

  const routines: Array<LoadedRoutine> = [];
  const loadErrors: Array<RoutineLoadError> = [];
  const seenIds = new Set<string>();

  for (const fileName of files) {
    const filePath = path.join(resolvedDir, fileName);
    const now = yield* Clock.currentTimeMillis;
    const mtimeMs = yield* fs.stat(filePath).pipe(
      Effect.map((info) =>
        Option.match(info.mtime, {
          onNone: () => now,
          onSome: (date) => date.getTime(),
        }),
      ),
      Effect.orElseSucceed(() => now),
    );
    const fileUrlResult = yield* path.toFileUrl(filePath).pipe(Effect.result);
    if (Result.isFailure(fileUrlResult)) {
      loadErrors.push({ filePath, message: fileUrlResult.failure.message });
      continue;
    }
    const importUrl = `${fileUrlResult.success.href}?t=${mtimeMs}`;
    const modResult = yield* Effect.tryPromise({
      try: () => import(importUrl),
      catch: (cause) => validationFailure(Predicate.isError(cause) ? cause.message : String(cause)),
    }).pipe(Effect.result);

    if (Result.isFailure(modResult)) {
      loadErrors.push({ filePath, message: modResult.failure.message });
      continue;
    }

    const validated = yield* validateModule(filePath, modResult.success).pipe(Effect.result);
    if (Result.isFailure(validated)) {
      loadErrors.push({ filePath, message: validated.failure.message });
      continue;
    }

    if (seenIds.has(validated.success.id)) {
      loadErrors.push({
        filePath,
        message: `Duplicate routine id "${validated.success.id}"`,
      });
      continue;
    }
    seenIds.add(validated.success.id);
    routines.push(validated.success);
  }

  return { routinesDir: resolvedDir, routines, loadErrors };
});
