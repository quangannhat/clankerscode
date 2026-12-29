import { DateTime, Match, Option, Predicate, Schema } from "effect";
import {
  ClaudeModel,
  ClaudeThinkingLevel,
  DEFAULT_THINKING_LEVEL,
  GeminiThinkingLevel,
  NonBlankString,
  ThinkingLevel,
  UsageWindow,
  type HarnessId,
  type HarnessTarget,
  type UsageHarnessId,
} from "./schema.ts";

export const THINKING_LEVEL_ORDER: ReadonlyArray<ThinkingLevel> = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const CLAUDE_THINKING_LEVELS: ReadonlyArray<ClaudeThinkingLevel> = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const GEMINI_THINKING_LEVELS: ReadonlyArray<GeminiThinkingLevel> = [
  "low",
  "medium",
  "high",
  "xhigh",
];

export const ModelOption = Schema.Struct({
  id: NonBlankString,
  displayName: NonBlankString,
  /** Thinking levels supported by this model; empty means thinking is not configurable. */
  supportedThinkingLevels: Schema.Array(ThinkingLevel),
  description: Schema.optionalKey(Schema.String),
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

export const CLAUDE_FALLBACK_MODELS: ReadonlyArray<ModelOption> = [
  ModelOption.make({
    id: NonBlankString.make("claude-sonnet-5-6"),
    displayName: NonBlankString.make("Sonnet 5.6"),
    supportedThinkingLevels: [...CLAUDE_THINKING_LEVELS],
  }),
  ModelOption.make({
    id: NonBlankString.make("claude-opus-5-6"),
    displayName: NonBlankString.make("Opus 5.6"),
    supportedThinkingLevels: [...CLAUDE_THINKING_LEVELS],
  }),
];

export const GEMINI_FALLBACK_MODELS: ReadonlyArray<ModelOption> = [
  ModelOption.make({
    id: NonBlankString.make("gemini-4-neon"),
    displayName: NonBlankString.make("Gemini 4 Neon"),
    supportedThinkingLevels: [...GEMINI_THINKING_LEVELS],
  }),
  ModelOption.make({
    id: NonBlankString.make("gemini-helium"),
    displayName: NonBlankString.make("Gemini Helium"),
    supportedThinkingLevels: [...GEMINI_THINKING_LEVELS],
  }),
];

/** Uses whichever model OpenCode's own settings pick. */
export const OPENCODE_DEFAULT_MODEL: ModelOption = ModelOption.make({
  id: NonBlankString.make("default"),
  displayName: NonBlankString.make("OpenCode-managed"),
  supportedThinkingLevels: [...THINKING_LEVEL_ORDER],
});

export const FALLBACK_MODELS: Readonly<Record<HarnessId, ReadonlyArray<ModelOption>>> = {
  claude: CLAUDE_FALLBACK_MODELS,
  gemini: GEMINI_FALLBACK_MODELS,
  opencode: [OPENCODE_DEFAULT_MODEL],
};

export const DEFAULT_CLAUDE_MODEL: ClaudeModel = ClaudeModel.make("claude-sonnet-5-6");

export const fallbackCatalog = (
  reason = NonBlankString.make("Built-in defaults"),
  fetchedAt = 0,
): HarnessCatalog => {
  const fallback = (harness: HarnessId) =>
    HarnessModelsFallback.make({ models: [...FALLBACK_MODELS[harness]], reason, fetchedAt });
  return HarnessCatalog.make({
    claude: fallback("claude"),
    gemini: fallback("gemini"),
    opencode: fallback("opencode"),
  });
};

export const SlashCommandOption = Schema.Struct({
  name: NonBlankString,
  description: Schema.String,
  argumentHint: Schema.optionalKey(Schema.String),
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

export const HarnessCommandList = Schema.Union([HarnessCommandsReady, HarnessCommandsUnavailable]);
export type HarnessCommandList = typeof HarnessCommandList.Type;

export const HarnessUsageAvailable = Schema.TaggedStruct("Available", {
  windows: Schema.Array(UsageWindow),
  plan: Schema.optionalKey(NonBlankString),
  checkedAt: Schema.Finite,
});
export type HarnessUsageAvailable = typeof HarnessUsageAvailable.Type;

export const HarnessUsageUnavailable = Schema.TaggedStruct("Unavailable", {
  reason: NonBlankString,
  checkedAt: Schema.Finite,
});
export type HarnessUsageUnavailable = typeof HarnessUsageUnavailable.Type;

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

export const clampPercent = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
};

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
  if (supported.length === 0) return undefined;
  const exact = supported.find((level) => level === requested);
  if (Predicate.isNotUndefined(exact)) return exact;
  const reqIdx = THINKING_LEVEL_ORDER.indexOf(requested);
  let best: T | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  let bestIdx = Number.POSITIVE_INFINITY;
  for (const candidate of supported) {
    const idx = THINKING_LEVEL_ORDER.indexOf(candidate);
    const dist = Math.abs(idx - reqIdx);
    if (dist < bestDist || (dist === bestDist && idx < bestIdx)) {
      best = candidate;
      bestDist = dist;
      bestIdx = idx;
    }
  }
  return best;
};

export const harnessIdOfTarget = (target: HarnessTarget): HarnessId =>
  Match.type<HarnessTarget>().pipe(
    Match.tagsExhaustive({
      Claude: () => "claude" as const,
      Gemini: () => "gemini" as const,
      OpenCode: () => "opencode" as const,
    }),
  )(target);

export const findModelOption = (
  catalog: HarnessCatalog,
  target: HarnessTarget,
): ModelOption | undefined =>
  catalog[harnessIdOfTarget(target)].models.find((m) => m.id === target.model);

/**
 * True only when the harness returned a live (`Ready`) model list and `target.model`
 * is absent from it. While in `Fallback` (missing CLI / signed out), we cannot claim
 * a saved model was retired.
 */
export const isSavedModelMissing = (catalog: HarnessCatalog, target: HarnessTarget): boolean => {
  const status = catalog[harnessIdOfTarget(target)];
  return status._tag === "Ready" && !status.models.some((m) => m.id === target.model);
};

export const supportedThinkingForTarget = (
  catalog: HarnessCatalog,
  target: HarnessTarget,
): ReadonlyArray<ThinkingLevel> => {
  const entry = findModelOption(catalog, target);
  if (Predicate.isNotUndefined(entry)) {
    return entry.supportedThinkingLevels;
  }
  return target._tag === "Gemini" ? GEMINI_THINKING_LEVELS : THINKING_LEVEL_ORDER;
};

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
export const slashQueryOf = (prompt: string): Option.Option<string> => {
  if (!prompt.startsWith("/")) return Option.none();
  const rest = prompt.slice(1);
  if (/\s/.test(rest)) return Option.none();
  return Option.some(rest);
};

/** Filters slash commands case-insensitively: an exact name first, then prefix, then substring matches. */
export const filterSlashCommands = (
  commands: ReadonlyArray<SlashCommandOption>,
  query: string,
): ReadonlyArray<SlashCommandOption> => {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return commands;
  const exact: Array<SlashCommandOption> = [];
  const prefix: Array<SlashCommandOption> = [];
  const contains: Array<SlashCommandOption> = [];
  for (const cmd of commands) {
    const name = cmd.name.toLowerCase();
    const desc = cmd.description.toLowerCase();
    if (name === needle) {
      exact.push(cmd);
    } else if (name.startsWith(needle)) {
      prefix.push(cmd);
    } else if (name.includes(needle) || desc.includes(needle)) {
      contains.push(cmd);
    }
  }
  return [...exact, ...prefix, ...contains];
};

export const USAGE_WARNING_THRESHOLD = 80;

export interface UsageWarning {
  readonly harness: UsageHarnessId;
  readonly window: UsageWindow;
}

export const usageWarningsOf = (
  usage: HarnessUsageSnapshot | null,
): ReadonlyArray<UsageWarning> => {
  if (Predicate.isNull(usage)) return [];
  const warnings: Array<UsageWarning> = [];
  const collect = (harness: UsageHarnessId, status: HarnessUsageStatus) => {
    if (status._tag !== "Available") return;
    for (const window of status.windows) {
      if (window.limitHit || window.usedPercent >= USAGE_WARNING_THRESHOLD) {
        warnings.push({ harness, window });
      }
    }
  };
  collect("claude", usage.claude);
  collect("gemini", usage.gemini);
  return warnings.sort((a, b) => {
    if (a.window.limitHit !== b.window.limitHit) return a.window.limitHit ? -1 : 1;
    return b.window.usedPercent - a.window.usedPercent;
  });
};

/** Merges a single live `UsageWindow` update into an existing `HarnessUsageStatus`. */
export const mergeUsageWindow = (
  current: HarnessUsageStatus,
  window: UsageWindow,
  observedAt: number,
): HarnessUsageStatus => {
  if (current._tag !== "Available") {
    return HarnessUsageAvailable.make({ windows: [window], checkedAt: observedAt });
  }
  const idx = current.windows.findIndex((w) => w.id === window.id);
  const windows =
    idx === -1
      ? [...current.windows, window]
      : current.windows.map((w, i) => (i === idx ? window : w));
  return Predicate.isNotUndefined(current.plan)
    ? HarnessUsageAvailable.make({ windows, plan: current.plan, checkedAt: observedAt })
    : HarnessUsageAvailable.make({ windows, checkedAt: observedAt });
};

/** Formats an epoch-ms reset time concisely for UI and plain-word error messages. */
export const formatResetTime = (resetsAtMs: number): string => {
  const d = new Date(resetsAtMs);
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};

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

/**
 * Formats a usage-limit turn failure in plain words, including the reset time when known.
 */
export const formatUsageLimitError = (
  harness: HarnessId,
  opts?: { readonly label?: string; readonly resetsAt?: number; readonly detail?: string },
): string => {
  const who = LIMIT_OWNERS[harness];
  const scope =
    Predicate.isNotUndefined(opts?.label) && opts.label.trim().length > 0 ? ` (${opts.label})` : "";
  if (Predicate.isNotUndefined(opts?.resetsAt) && Number.isFinite(opts.resetsAt)) {
    return `${who} usage limit reached${scope}. Resets ${formatResetTime(opts.resetsAt)}.`;
  }
  return `${who} usage limit reached${scope}. Wait for your usage window to reset before trying again.`;
};

const USAGE_LIMIT_PATTERN =
  /rate[_ ]limit|usage[_ ]limit|hit your limit|quota exceeded|resource_exhausted|too many requests|\b429\b|out of credits|spend limit reached|weekly limit|5-hour limit/i;

const ISO_TIMESTAMP_PATTERN =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/;

/** Detects usage/quota limit errors from raw harness error text and extracts any ISO reset time. */
export const detectUsageLimitFailure = (
  harness: HarnessId,
  rawMessage: string,
  rejectedWindow?: UsageWindow,
): string | undefined => {
  if (Predicate.isNotUndefined(rejectedWindow)) {
    return Predicate.isNotUndefined(rejectedWindow.resetsAt)
      ? formatUsageLimitError(harness, {
          label: rejectedWindow.label,
          resetsAt: rejectedWindow.resetsAt,
        })
      : formatUsageLimitError(harness, { label: rejectedWindow.label });
  }
  if (!USAGE_LIMIT_PATTERN.test(rawMessage)) return undefined;
  const isoMatch = ISO_TIMESTAMP_PATTERN.exec(rawMessage);
  if (Predicate.isNotNull(isoMatch)) {
    const dt = DateTime.make(isoMatch[0]);
    if (Option.isSome(dt)) {
      const ms = DateTime.toEpochMillis(dt.value);
      if (ms > 0) {
        return formatUsageLimitError(harness, { resetsAt: ms });
      }
    }
  }
  return formatUsageLimitError(harness);
};

const MAX_COMMAND_DESC_CHARS = 180;

/** A slash command description, short enough for one menu row. */
export const clipCommandDescription = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_COMMAND_DESC_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_COMMAND_DESC_CHARS - 1).trimEnd()}…`;
};
