import { Effect, Predicate, Schema } from "effect";
import {
  HarnessError,
  InvalidConfig,
  StartupFailed,
  TurnFailed,
  type HarnessId,
  type HarnessTarget,
} from "./schema.ts";

export type FailTurn = (message: string) => HarnessError;

export const messageOf = (cause: unknown): string =>
  Predicate.isError(cause) ? cause.message : String(cause);

export const failTurnOf =
  (harness: HarnessId): FailTurn =>
  (message) =>
    new HarnessError({ reason: new TurnFailed({ harness, message }) });

export const startupFailed = (harness: HarnessId, what: string) => (cause: unknown) =>
  new HarnessError({
    reason: new StartupFailed({
      harness,
      message: `Failed to start ${what}: ${messageOf(cause)}`,
    }),
  });

export const invalidConfig = (harness: HarnessId, message: string) =>
  new HarnessError({ reason: new InvalidConfig({ harness, message }) });

export const wrongTarget = (
  harness: HarnessId,
  adapter: HarnessTarget["_tag"],
  action: "run" | "fork",
  target: HarnessTarget["_tag"],
) => invalidConfig(harness, `${adapter}Adapter cannot ${action} target "${target}"`);

/** Decodes something the harness sent, failing the turn with `problem` when it doesn't fit. */
export const decodeOrFail = <S extends Schema.Decoder<unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (value: unknown, problem: string, failTurn: FailTurn) =>
    decode(value).pipe(Effect.mapError((err) => failTurn(`${problem}: ${String(err)}`)));
};

/** Gives up on a fork the harness doesn't answer. */
export const withForkTimeout = (name: string, failTurn: FailTurn) =>
  Effect.timeoutOrElse({
    duration: "30 seconds",
    orElse: () => Effect.fail(failTurn(`${name} took too long to fork the conversation`)),
  });
