import { Clock, Effect, Option, Predicate, Schema } from "effect";
import {
  HarnessCommandsReady,
  HarnessUsageAvailable,
  SlashCommandOption,
  commandsUnavailable,
  modelsFallback,
  usageUnavailable,
  type HarnessCommandList,
  type HarnessModelStatus,
  type HarnessUsageStatus,
} from "./controlsSchema.ts";
import { NonBlankString, UsageWindow, type HarnessId } from "./schema.ts";
import { trimmedText } from "./userRequests.ts";

/** A key the harness may leave out or send as null. */
export const maybe = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema));

/** `text` without surrounding whitespace, unless nothing is left. */
export const textOf = (text: string | null | undefined): NonBlankString | undefined =>
  Option.getOrUndefined(trimmedText(text ?? ""));

export const finiteOf = (value: number | null | undefined): number | undefined =>
  Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;

/** An error as shown to the user, with any account email removed. */
export const redacted = (raw: string, fallback: string): NonBlankString =>
  textOf(raw.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "<redacted>")) ??
  NonBlankString.make(fallback);

/** Runs a probe that never fails: when it can't get an answer, `otherwise` says why instead. */
const probe =
  <A>(otherwise: (reason: string, startedAt: number) => A) =>
  (load: (startedAt: number) => Effect.Effect<A, NonBlankString>): Effect.Effect<A> =>
    Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
      load(startedAt).pipe(Effect.catch((reason) => Effect.succeed(otherwise(reason, startedAt)))),
    );

export const probeModels = (harness: HarnessId) =>
  probe<HarnessModelStatus>((reason, at) => modelsFallback(harness, reason, at));
export const probeCommands = probe<HarnessCommandList>(commandsUnavailable);
export const probeUsage = probe<HarnessUsageStatus>(usageUnavailable);

const MAX_COMMAND_DESC_CHARS = 180;

/** A slash command description, short enough for one menu row. */
const clipCommandDescription = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_COMMAND_DESC_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_COMMAND_DESC_CHARS - 1).trimEnd()}…`;
};

/** Lists each command once, without those `isHidden` or that can't be sent as `/name`. */
export const commandsReady = (
  offered: ReadonlyArray<{
    readonly name: string;
    readonly description: string | undefined;
    readonly argumentHint: string | undefined;
  }>,
  isHidden: (name: string) => boolean,
  fetchedAt: number,
): HarnessCommandList => {
  const commands = new Map<string, SlashCommandOption>();
  for (const { name: rawName, description, argumentHint } of offered) {
    const typed = rawName.trim().replace(/^\/+/, "");
    const name = textOf(typed);
    if (Predicate.isUndefined(name) || commands.has(name)) continue;
    if (/\s/.test(typed) || isHidden(name)) continue;
    commands.set(
      name,
      SlashCommandOption.make({
        name,
        description: clipCommandDescription(description ?? ""),
        argumentHint: textOf(argumentHint),
      }),
    );
  }
  return HarnessCommandsReady.make({ commands: [...commands.values()], fetchedAt });
};

export const usageWindow = (window: {
  readonly id: string;
  readonly label: string;
  readonly percent: number;
  readonly resetsAt: number | undefined;
  /** The harness says the limit is hit, even if the rounded percentage is below 100. */
  readonly rejected: boolean;
}): UsageWindow => {
  const usedPercent = Math.max(0, Math.min(100, Math.round(window.percent * 10) / 10));
  return UsageWindow.make({
    id: NonBlankString.make(window.id),
    label: NonBlankString.make(window.label),
    usedPercent,
    resetsAt: window.resetsAt,
    limitHit: window.rejected || usedPercent >= 100,
  });
};

export const usageOf = (
  windows: ReadonlyArray<UsageWindow>,
  plan: NonBlankString | undefined,
  whenEmpty: string,
  checkedAt: number,
): HarnessUsageStatus =>
  windows.length > 0
    ? HarnessUsageAvailable.make({ windows, plan, checkedAt })
    : usageUnavailable(whenEmpty, checkedAt);
