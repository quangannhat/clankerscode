import { DateTime, Match, Option, Predicate, Schema } from "effect";
import {
  ClaudeModel,
  DEFAULT_THINKING_LEVEL,
  GeminiThinkingLevel,
  NonBlankString,
  ThinkingLevel,
  UsageHarnessId,
  UsageWindow,
  type HarnessId,
  type HarnessTarget,
} from "./schema.ts";

export const THINKING_LEVEL_ORDER: ReadonlyArray<ThinkingLevel> = ThinkingLevel.literals;

export const GEMINI_THINKING_LEVELS: ReadonlyArray<GeminiThinkingLevel> =
  GeminiThinkingLevel.literals;

export const ModelOption = Schema.Struct({
  id: NonBlankString,
  displayName: NonBlankString,
  /** Thinking levels supported by this model; empty means thinking is not configurable. */
  supportedThinkingLevels: Schema.Array(ThinkingLevel),
  description: Schema.optional(Schema.String),
});
export type ModelOption = typeof ModelOption.Type;

export const HarnessModelsReady = Schema.TaggedStruct("Ready", {
  models: Schema.Array(ModelOption),
  fetchedAt: Schema.Finite,
});
export type HarnessModelsReady = typeof HarnessModelsReady.Type;

export const HarnessModelsFallback = Schema.TaggedStruct("Fallback", {
  models: Schema.Array(ModelOption),
  reason: NonBlankString,
  fetchedAt: Schema.Finite,
});
export type HarnessModelsFallback = typeof HarnessModelsFallback.Type;

export const HarnessModelStatus = Schema.Union([HarnessModelsReady, HarnessModelsFallback]);
export type HarnessModelStatus = typeof HarnessModelStatus.Type;

export const HarnessCatalog = Schema.Struct({
  claude: HarnessModelStatus,
  gemini: HarnessModelStatus,
  opencode: HarnessModelStatus,
});
export type HarnessCatalog = typeof HarnessCatalog.Type;

const builtIn = (
  id: string,
  displayName: string,
  supportedThinkingLevels: ReadonlyArray<ThinkingLevel>,
): ModelOption =>
  ModelOption.make({
    id: NonBlankString.make(id),
    displayName: NonBlankString.make(displayName),
    supportedThinkingLevels,
  });

/** Uses whichever model OpenCode's own settings pick. */
export const OPENCODE_DEFAULT_MODEL = builtIn("default", "OpenCode-managed", THINKING_LEVEL_ORDER);

export const FALLBACK_MODELS: Readonly<Record<HarnessId, ReadonlyArray<ModelOption>>> = {
  claude: [
    builtIn("claude-sonnet-5-6", "Sonnet 5.6", THINKING_LEVEL_ORDER),
    builtIn("claude-opus-5-6", "Opus 5.6", THINKING_LEVEL_ORDER),
  ],
  gemini: [
    builtIn("gemini-4-neon", "Gemini 4 Neon", GEMINI_THINKING_LEVELS),
    builtIn("gemini-helium", "Gemini Helium", GEMINI_THINKING_LEVELS),
  ],
  opencode: [OPENCODE_DEFAULT_MODEL],
};

export const DEFAULT_CLAUDE_MODEL: ClaudeModel = ClaudeModel.make("claude-sonnet-5-6");

/** The built-in models, for when the harness can't say what it offers. */
export const modelsFallback = (harness: HarnessId, reason: string, fetchedAt: number) =>
  HarnessModelsFallback.make({
    models: FALLBACK_MODELS[harness],
    reason: NonBlankString.make(reason),
    fetchedAt,
  });

export const fallbackCatalog = (reason = "Built-in defaults", fetchedAt = 0): HarnessCatalog => ({
  claude: modelsFallback("claude", reason, fetchedAt),
  gemini: modelsFallback("gemini", reason, fetchedAt),
  opencode: modelsFallback("opencode", reason, fetchedAt),
});

export const SlashCommandOption = Schema.Struct({
  name: NonBlankString,
  description: Schema.String,
  argumentHint: Schema.optional(Schema.String),
});
export type SlashCommandOption = typeof SlashCommandOption.Type;

export const HarnessCommandsReady = Schema.TaggedStruct("Ready", {
  commands: Schema.Array(SlashCommandOption),
  fetchedAt: Schema.Finite,
});
export type HarnessCommandsReady = typeof HarnessCommandsReady.Type;

export const HarnessCommandsUnavailable = Schema.TaggedStruct("Unavailable", {
  reason: NonBlankString,
  fetchedAt: Schema.Finite,
});
export type HarnessCommandsUnavailable = typeof HarnessCommandsUnavailable.Type;

export const commandsUnavailable = (reason: string, fetchedAt: number) =>
  HarnessCommandsUnavailable.make({ reason: NonBlankString.make(reason), fetchedAt });

export const HarnessCommandList = Schema.Union([HarnessCommandsReady, HarnessCommandsUnavailable]);
export type HarnessCommandList = typeof HarnessCommandList.Type;

export const HarnessUsageAvailable = Schema.TaggedStruct("Available", {
  windows: Schema.Array(UsageWindow),
  plan: Schema.optional(NonBlankString),
  checkedAt: Schema.Finite,
});
export type HarnessUsageAvailable = typeof HarnessUsageAvailable.Type;

export const HarnessUsageUnavailable = Schema.TaggedStruct("Unavailable", {
  reason: NonBlankString,
  checkedAt: Schema.Finite,
});
export type HarnessUsageUnavailable = typeof HarnessUsageUnavailable.Type;

export const usageUnavailable = (reason: string, checkedAt: number) =>
  HarnessUsageUnavailable.make({ reason: NonBlankString.make(reason), checkedAt });

export const HarnessUsageStatus = Schema.Union([HarnessUsageAvailable, HarnessUsageUnavailable]);
export type HarnessUsageStatus = typeof HarnessUsageStatus.Type;

export const HarnessUsageSnapshot = Schema.Struct({
  claude: HarnessUsageStatus,
  gemini: HarnessUsageStatus,
});
export type HarnessUsageSnapshot = typeof HarnessUsageSnapshot.Type;

/** Identifies an ACP session config option that controls model thinking depth. */
export const isThoughtLevelOption = (opt: {
  readonly id: string;
  readonly category?: string;
}): boolean =>
  opt.category === "thought_level" ||
  opt.id === "thought_level" ||
  opt.id === "thinking_level" ||
  opt.id === "effort";

/**
 * `agy` offers the same levels for every model but also lists each model and level pair it really
 * has (`gemini-4-carbon-high`). Reads a model's levels from that list; `None` when it has no pairs.
 */
export const thinkingLevelsFromVariants = (
  modelId: string,
  variantIds: ReadonlyArray<string>,
): Option.Option<ReadonlyArray<ThinkingLevel>> => {
  const levels = THINKING_LEVEL_ORDER.filter((level) => variantIds.includes(`${modelId}-${level}`));
  const listsPairs = variantIds.some((id) =>
    THINKING_LEVEL_ORDER.some((level) => id.endsWith(`-${level}`)),
  );
  return levels.length > 0 || (listsPairs && variantIds.includes(modelId))
    ? Option.some(levels)
    : Option.none();
};

/**
 * Picks the nearest supported thinking level to `requested`.
 * Ties break toward the lower level so clamping never unexpectedly spikes cost/latency.
 * Returns `undefined` when the model supports no thinking levels at all.
 */
export const clampThinkingLevel = <T extends ThinkingLevel>(
  requested: ThinkingLevel,
  supported: ReadonlyArray<T>,
): T | undefined => {
  const rank = (level: ThinkingLevel) => THINKING_LEVEL_ORDER.indexOf(level);
  const distance = (level: T) => Math.abs(rank(level) - rank(requested));
  return [...supported].sort((a, b) => distance(a) - distance(b) || rank(a) - rank(b))[0];
};

export const harnessIdOfTarget = (target: HarnessTarget): HarnessId =>
  Match.type<HarnessTarget>().pipe(
    Match.tagsExhaustive({
      Claude: () => "claude" as const,
      Gemini: () => "gemini" as const,
      OpenCode: () => "opencode" as const,
    }),
  )(target);

const findModelOption = (catalog: HarnessCatalog, target: HarnessTarget): ModelOption | undefined =>
  catalog[harnessIdOfTarget(target)].models.find((m) => m.id === target.model);

/**
 * True only when the harness returned a live (`Ready`) model list and `target.model`
 * is absent from it. While in `Fallback` (missing CLI / signed out), we cannot claim
 * a saved model was retired.
 */
export const isSavedModelMissing = (catalog: HarnessCatalog, target: HarnessTarget): boolean =>
  catalog[harnessIdOfTarget(target)]._tag === "Ready" &&
  Predicate.isUndefined(findModelOption(catalog, target));

export const supportedThinkingForTarget = (
  catalog: HarnessCatalog,
  target: HarnessTarget,
): ReadonlyArray<ThinkingLevel> =>
  findModelOption(catalog, target)?.supportedThinkingLevels ??
  (target._tag === "Gemini" ? GEMINI_THINKING_LEVELS : THINKING_LEVEL_ORDER);

export interface EffectiveThinking {
  readonly saved: ThinkingLevel;
  readonly effective: ThinkingLevel | undefined;
  readonly clamped: boolean;
  readonly supported: ReadonlyArray<ThinkingLevel>;
}

/** Resolves the thinking level actually used for `target` against the known catalog. */
export const resolveEffectiveThinking = (
  catalog: HarnessCatalog,
  target: HarnessTarget,
): EffectiveThinking => {
  const saved: ThinkingLevel = target.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
  const supported = supportedThinkingForTarget(catalog, target);
  const effective = clampThinkingLevel(saved, supported);
  return {
    saved,
    effective,
    clamped: Predicate.isNotUndefined(effective) && effective !== saved,
    supported,
  };
};

export const displayNameForTarget = (catalog: HarnessCatalog, target: HarnessTarget): string =>
  findModelOption(catalog, target)?.displayName ?? target.model;

/**
 * Active slash-command filter query at the start of the composer.
 * Returns `None` for ordinary text or once whitespace completes the command token.
 */
export const slashQueryOf = (prompt: string): Option.Option<string> =>
  Option.fromNullishOr(/^\/(\S*)$/.exec(prompt)?.[1]);

/** Filters slash commands case-insensitively: an exact name first, then prefix, then substring matches. */
export const filterSlashCommands = (
  commands: ReadonlyArray<SlashCommandOption>,
  query: string,
): ReadonlyArray<SlashCommandOption> => {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return commands;
  const rankOf = ({ name, description }: SlashCommandOption) => {
    const lower = name.toLowerCase();
    if (lower === needle) return 0;
    if (lower.startsWith(needle)) return 1;
    return lower.includes(needle) || description.toLowerCase().includes(needle) ? 2 : 3;
  };
  return [0, 1, 2].flatMap((rank) => commands.filter((command) => rankOf(command) === rank));
};

const USAGE_WARNING_THRESHOLD = 80;

export interface UsageWarning {
  readonly harness: UsageHarnessId;
  readonly window: UsageWindow;
}

export const usageWarningsOf = (
  usage: HarnessUsageSnapshot | null,
): ReadonlyArray<UsageWarning> => {
  if (Predicate.isNull(usage)) return [];
  return UsageHarnessId.literals
    .flatMap((harness) => {
      const status = usage[harness];
      return status._tag === "Available"
        ? status.windows.map((window) => ({ harness, window }))
        : [];
    })
    .filter(({ window }) => window.limitHit || window.usedPercent >= USAGE_WARNING_THRESHOLD)
    .sort(
      (a, b) =>
        Number(b.window.limitHit) - Number(a.window.limitHit) ||
        b.window.usedPercent - a.window.usedPercent,
    );
};

/** Merges a single live `UsageWindow` update into an existing `HarnessUsageStatus`. */
export const mergeUsageWindow = (
  current: HarnessUsageStatus,
  window: UsageWindow,
  observedAt: number,
): HarnessUsageStatus => {
  const { windows, plan } =
    current._tag === "Available" ? current : { windows: [], plan: undefined };
  return HarnessUsageAvailable.make({
    windows: windows.some((known) => known.id === window.id)
      ? windows.map((known) => (known.id === window.id ? window : known))
      : [...windows, window],
    plan,
    checkedAt: observedAt,
  });
};

/** Formats an epoch-ms reset time concisely for UI and plain-word error messages. */
export const formatResetTime = (resetsAtMs: number): string =>
  new Date(resetsAtMs).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export const SUBSCRIPTION_LABELS: Readonly<Record<HarnessId, string>> = {
  claude: "Claude subscription",
  gemini: "Google subscription (Antigravity)",
  opencode: "OpenCode",
};

const LIMIT_OWNERS: Readonly<Record<HarnessId, string>> = {
  claude: "Claude",
  gemini: "Google Antigravity",
  opencode: "OpenCode",
};

const USAGE_LIMIT_PATTERN =
  /rate[_ ]limit|usage[_ ]limit|hit your limit|quota exceeded|resource_exhausted|too many requests|\b429\b|out of credits|spend limit reached|weekly limit|5-hour limit/i;

const ISO_TIMESTAMP_PATTERN =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/;

/** An ISO time as epoch milliseconds, unless it is missing, unreadable or the zero time. */
export const isoMillis = (value: string | null | undefined): number | undefined => {
  const ms = Option.match(DateTime.make(value ?? ""), {
    onNone: () => 0,
    onSome: DateTime.toEpochMillis,
  });
  return ms > 0 ? ms : undefined;
};

/** Says in plain words that a usage limit ended the turn, or `undefined` when it was something else. */
export const detectUsageLimitFailure = (
  harness: HarnessId,
  rawMessage: string,
  rejectedWindow?: UsageWindow,
): string | undefined => {
  const rejected = Predicate.isNotUndefined(rejectedWindow);
  if (!rejected && !USAGE_LIMIT_PATTERN.test(rawMessage)) return undefined;
  const scope = rejected ? ` (${rejectedWindow.label})` : "";
  const resetsAt = rejected
    ? rejectedWindow.resetsAt
    : isoMillis(ISO_TIMESTAMP_PATTERN.exec(rawMessage)?.[0]);
  const next = Predicate.isNotUndefined(resetsAt)
    ? `Resets ${formatResetTime(resetsAt)}.`
    : "Wait for your usage window to reset before trying again.";
  return `${LIMIT_OWNERS[harness]} usage limit reached${scope}. ${next}`;
};
