import { Context, type Effect, type FileSystem, type Path, Predicate, Schema } from "effect";
import type { HarnessTarget } from "../harness/schema.ts";

/** Failure raised by a routine helper (`RoutineShell` or `RoutineLlm`). */
export class RoutineStepError extends Schema.TaggedError<RoutineStepError>()("RoutineStepError", {
  step: Schema.Literals(["shell", "llm"]),
  message: Schema.String,
}) {}

export interface RoutineShellOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

/** Run local shell commands inside a routine (e.g. `az`, `acli`, `git`). */
export class RoutineShell extends Context.Service<
  RoutineShell,
  {
    readonly run: (
      command: string,
      options?: RoutineShellOptions,
    ) => Effect.Effect<string, RoutineStepError>;
  }
>()("clankerscode/routines/RoutineShell") {}

export interface RoutineLlmRequest {
  readonly target: HarnessTarget;
  readonly prompt: string;
  readonly input?: string;
  readonly cwd?: string;
}

/**
 * One-shot, non-interactive LLM completion using an existing harness subscription.
 * Runs in read-only plan mode and denies any tool approval requests so scheduled
 * jobs never stall waiting for a human.
 */
export class RoutineLlm extends Context.Service<
  RoutineLlm,
  {
    readonly complete: (request: RoutineLlmRequest) => Effect.Effect<string, RoutineStepError>;
  }
>()("clankerscode/routines/RoutineLlm") {}

export const RoutineOutputSchema = Schema.Struct({
  output: Schema.String,
  rawInput: Schema.optionalKey(Schema.String),
});
export type RoutineOutput = typeof RoutineOutputSchema.Type;

/** Services available to every routine's `run` effect. */
export type RoutineServices = RoutineShell | RoutineLlm | FileSystem.FileSystem | Path.Path;

export interface RoutineDefinition {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  /** Standard 5-field cron expression in local time, e.g. `"0 17 * * 5"`. */
  readonly cron: string;
  readonly run: Effect.Effect<RoutineOutput | string, unknown, RoutineServices>;
}

const registeredDefinitions = new WeakMap<object, RoutineDefinition>();

/**
 * Typed helper for authoring personal routines in `local/routines/*.ts`.
 *
 * Export the result as `export default defineRoutine({ ... })`.
 */
export const defineRoutine = (definition: RoutineDefinition): RoutineDefinition => {
  registeredDefinitions.set(definition, definition);
  return definition;
};

/** Recover a `RoutineDefinition` registered via `defineRoutine`, with zero `as` casts. */
export const lookupRoutineDefinition = (value: unknown): RoutineDefinition | undefined =>
  Predicate.isObject(value) ? registeredDefinitions.get(value) : undefined;
