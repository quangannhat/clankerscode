import {
  query,
  type Options as ClaudeOptions,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { Duration, Effect, Option, Predicate, Schema, Struct } from "effect";
import {
  HarnessModelsReady,
  ModelOption,
  commandsUnavailable,
  isoMillis,
  modelsFallback,
  usageUnavailable,
  type HarnessCommandList,
  type HarnessModelStatus,
  type HarnessUsageStatus,
} from "./controlsSchema.ts";
import { messageOf } from "./failures.ts";
import {
  commandsReady,
  finiteOf,
  maybe,
  probeCommands,
  probeModels,
  probeUsage,
  redacted,
  textOf,
  usageOf,
  usageWindow,
} from "./probing.ts";
import { ClaudeThinkingLevel, NonBlankString, type UsageWindow } from "./schema.ts";

/** Minimal subset of the Claude SDK `Query` needed for metadata & usage probes. */
export interface ClaudeProbeQueryHandle {
  supportedModels(): Promise<unknown>;
  supportedCommands(): Promise<unknown>;
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(opts?: {
    skipBehaviors?: boolean;
  }): Promise<unknown>;
  close(): void;
}

export type ClaudeProbeQueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: ClaudeOptions;
}) => ClaudeProbeQueryHandle;

const DEFAULT_PROBE_TIMEOUT = Duration.seconds(20);

const isThinkingLevel = Schema.is(ClaudeThinkingLevel);

const humanizeClaudeError = (cause: unknown): NonBlankString => {
  const raw = messageOf(cause);
  if (/ENOENT|not found|cannot find/i.test(raw)) {
    return NonBlankString.make("Claude Code CLI is not installed or not on PATH.");
  }
  if (/sign in|not logged in|authentication|unauthorized|oauth/i.test(raw)) {
    return NonBlankString.make("Sign in to Claude Code to load this data.");
  }
  return redacted(raw, "Claude Code probe failed.");
};

/**
 * An async iterable that never yields a user turn and completes cleanly once closed.
 * Lets the Claude SDK initialize and answer control calls without running a model turn.
 */
const makeSilentPrompt = () => {
  let finish = () => {};
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const end = async (): Promise<IteratorResult<SDKUserMessage>> => ({
    done: true,
    value: undefined,
  });
  const prompt: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]: () => ({
      next: () => finished.then(end),
      return: () => {
        finish();
        return end();
      },
    }),
  };
  return { prompt, finish };
};

const askClaude = <A>(
  cwd: string,
  queryFn: ClaudeProbeQueryFn,
  timeout: Duration.Input,
  run: (handle: ClaudeProbeQueryHandle) => Promise<A>,
): Effect.Effect<A, NonBlankString> =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const { prompt, finish } = makeSilentPrompt();
        return { finish, handle: queryFn({ prompt, options: { cwd, permissionMode: "plan" } }) };
      },
      catch: humanizeClaudeError,
    }),
    ({ finish, handle }) =>
      Effect.sync(finish).pipe(
        Effect.andThen(Effect.try({ try: () => handle.close(), catch: humanizeClaudeError })),
        Effect.ignore,
      ),
  ).pipe(
    Effect.flatMap(({ handle }) =>
      Effect.tryPromise({ try: () => run(handle), catch: humanizeClaudeError }),
    ),
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.fail(NonBlankString.make("Timed out waiting for Claude Code.")),
    }),
  );

// ---------------------------------------------------------------------------
// Models decoding
// ---------------------------------------------------------------------------

const RawClaudeModelSchema = Schema.Struct({
  value: Schema.String,
  resolvedModel: Schema.optionalKey(Schema.String),
  displayName: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  supportsEffort: Schema.optionalKey(Schema.Boolean),
  supportedEffortLevels: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});
const decodeRawClaudeModels = Schema.decodeUnknownOption(Schema.Array(RawClaudeModelSchema));

const claudeThinkingLevelsOf = (
  entry: typeof RawClaudeModelSchema.Type,
): ReadonlyArray<ClaudeThinkingLevel> => {
  if (entry.supportsEffort === false) return [];
  if (Predicate.isNotUndefined(entry.supportedEffortLevels)) {
    return [...new Set(entry.supportedEffortLevels.filter(isThinkingLevel))];
  }
  return entry.supportsEffort === true ? ["low", "medium", "high"] : [];
};

/** Decodes `Query.supportedModels()` defensively into `HarnessModelStatus`. */
export const decodeClaudeModels = (raw: unknown, fetchedAt: number): HarnessModelStatus => {
  const decoded = decodeRawClaudeModels(raw);
  if (Option.isNone(decoded)) {
    return modelsFallback("claude", "Claude returned an unexpected model list format.", fetchedAt);
  }
  // Prefer concrete model rows over the synthetic `"default"` alias when both map to the same id.
  const isDefault = (entry: typeof RawClaudeModelSchema.Type) => entry.value.trim() === "default";
  const ordered = [
    ...decoded.value.filter((entry) => !isDefault(entry)),
    ...decoded.value.filter(isDefault),
  ];
  const models = new Map<string, ModelOption>();
  for (const entry of ordered) {
    const id = textOf(entry.resolvedModel) ?? textOf(entry.value);
    if (Predicate.isUndefined(id) || models.has(id)) continue;
    models.set(
      id,
      ModelOption.make({
        id,
        displayName: textOf(entry.displayName) ?? id,
        supportedThinkingLevels: claudeThinkingLevelsOf(entry),
        description: textOf(entry.description),
      }),
    );
  }
  return models.size > 0
    ? HarnessModelsReady.make({ models: [...models.values()], fetchedAt })
    : modelsFallback("claude", "Claude reported no models.", fetchedAt);
};

// ---------------------------------------------------------------------------
// Slash commands decoding
// ---------------------------------------------------------------------------

const RawClaudeCommandSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  menuDescription: Schema.optionalKey(Schema.String),
  argumentHint: Schema.optionalKey(Schema.String),
});
const decodeRawClaudeCommands = Schema.decodeUnknownOption(Schema.Array(RawClaudeCommandSchema));

/**
 * Commands established from Claude Code's SDK definitions as unable to work headless
 * through our single-turn SDK adapter:
 * - `__*` and `workflow-launch-exec` are internal server-launched remote session hooks
 * - `color` and `focus` only change terminal prompt bar / TUI view layout
 */
const CLAUDE_NON_HEADLESS_COMMANDS = new Set(["color", "focus", "workflow-launch-exec"]);

/** Decodes `Query.supportedCommands()` defensively into `HarnessCommandList`. */
export const decodeClaudeCommands = (raw: unknown, fetchedAt: number): HarnessCommandList =>
  Option.match(decodeRawClaudeCommands(raw), {
    onNone: () =>
      commandsUnavailable("Claude returned an unexpected slash commands format.", fetchedAt),
    onSome: (commands) =>
      commandsReady(
        commands.map(({ name, description, menuDescription, argumentHint }) => ({
          name,
          description: textOf(menuDescription) ?? description,
          argumentHint,
        })),
        (name) => name.startsWith("__") || CLAUDE_NON_HEADLESS_COMMANDS.has(name),
        fetchedAt,
      ),
  });

// ---------------------------------------------------------------------------
// Usage & rate-limit decoding
// ---------------------------------------------------------------------------

const RawClaudeWindowSchema = Schema.Struct({
  utilization: maybe(Schema.Number),
  utilization_precise: maybe(Schema.Number),
  resets_at: maybe(Schema.String),
});

const RawClaudeUsageResponseSchema = Schema.Struct({
  subscription_type: maybe(Schema.String),
  rate_limits_available: Schema.optionalKey(Schema.Boolean),
  rate_limits: maybe(
    Schema.Struct({
      five_hour: maybe(RawClaudeWindowSchema),
      seven_day: maybe(RawClaudeWindowSchema),
      seven_day_opus: maybe(RawClaudeWindowSchema),
      seven_day_sonnet: maybe(RawClaudeWindowSchema),
      seven_day_oauth_apps: maybe(RawClaudeWindowSchema),
      model_scoped: maybe(
        Schema.Array(
          Schema.Struct({ ...RawClaudeWindowSchema.fields, display_name: Schema.String }),
        ),
      ),
      extra_usage: maybe(
        Schema.Struct({
          is_enabled: Schema.Boolean,
          monthly_limit: maybe(Schema.Number),
          used_credits: maybe(Schema.Number),
          utilization: maybe(Schema.Number),
        }),
      ),
    }),
  ),
});
const decodeRawClaudeUsage = Schema.decodeUnknownOption(RawClaudeUsageResponseSchema);

const WINDOW_LABELS = {
  five_hour: "5-hour session",
  seven_day: "7-day weekly",
  seven_day_opus: "7-day Opus",
  seven_day_sonnet: "7-day Sonnet",
  seven_day_oauth_apps: "7-day OAuth apps",
} as const;

const RATE_LIMIT_LABELS: Readonly<Record<string, string>> = {
  ...WINDOW_LABELS,
  seven_day_overage_included: "7-day model limit",
  overage: "Extra usage",
};

const windowOf = (
  id: string,
  label: string,
  raw: typeof RawClaudeWindowSchema.Type | null | undefined,
): ReadonlyArray<UsageWindow> => {
  const used = finiteOf(raw?.utilization);
  if (Predicate.isUndefined(used)) return [];
  const percent = finiteOf(raw?.utilization_precise) ?? used;
  // SDK docs note utilization_precise can read 99.9 when blocked, so only `used` tells a hit limit.
  return [
    usageWindow({ id, label, percent, resetsAt: isoMillis(raw?.resets_at), rejected: used >= 100 }),
  ];
};

/** Decodes Claude SDK's `usage_EXPERIMENTAL_...` response defensively. */
export const decodeClaudeUsage = (raw: unknown, checkedAt: number): HarnessUsageStatus => {
  const decoded = decodeRawClaudeUsage(raw);
  if (Option.isNone(decoded)) {
    return usageUnavailable("Claude returned an unexpected usage payload.", checkedAt);
  }
  const { rate_limits: limits, rate_limits_available, subscription_type } = decoded.value;
  if (rate_limits_available === false) {
    return usageUnavailable(
      "Plan usage limits are not available for this sign-in (API key or third-party provider).",
      checkedAt,
    );
  }
  if (Predicate.isNullish(limits)) {
    return usageUnavailable("Claude did not return plan rate-limit windows.", checkedAt);
  }

  const named = Struct.keys(WINDOW_LABELS).flatMap((key) =>
    windowOf(key, WINDOW_LABELS[key], limits[key]),
  );
  const modelScoped = (limits.model_scoped ?? []).flatMap((entry) => {
    const name = entry.display_name.trim();
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "");
    return name.length > 0 ? windowOf(`model_${slug || "model"}`, `${name} (weekly)`, entry) : [];
  });
  const extra = limits.extra_usage?.is_enabled === true ? limits.extra_usage : undefined;
  const spent = finiteOf(extra?.used_credits);
  const cap = finiteOf(extra?.monthly_limit) ?? 0;
  const extraUsage = windowOf("extra_usage", "Extra usage", {
    utilization:
      Predicate.isNotUndefined(spent) && cap > 0
        ? (spent / cap) * 100
        : (extra?.utilization ?? null),
  });

  const plan = textOf(subscription_type) ?? "";
  return usageOf(
    [...named, ...modelScoped, ...extraUsage],
    textOf(`${plan.slice(0, 1).toUpperCase()}${plan.slice(1)}`),
    "Claude returned no active usage windows.",
    checkedAt,
  );
};

const RawRateLimitInfoSchema = Schema.Struct({
  status: Schema.Literals(["allowed", "allowed_warning", "rejected"]),
  resetsAt: Schema.optionalKey(Schema.Number),
  rateLimitType: Schema.optionalKey(Schema.String),
  utilization: Schema.optionalKey(Schema.Number),
  isUsingOverage: Schema.optionalKey(Schema.Boolean),
  overageInUse: Schema.optionalKey(Schema.Boolean),
});
const decodeRawRateLimitInfo = Schema.decodeUnknownOption(RawRateLimitInfoSchema);

/**
 * Decodes a live `rate_limit_event` payload from a normal Claude turn.
 * Stream `utilization` is 0–1 (normalized here to 0–100); `resetsAt` is epoch seconds.
 */
export const decodeClaudeRateLimitEvent = (
  raw: unknown,
): Option.Option<{ readonly window: UsageWindow; readonly blocksTurn: boolean }> => {
  const decoded = decodeRawRateLimitInfo(raw);
  if (Option.isNone(decoded)) return Option.none();
  const info = decoded.value;
  const rejected = info.status === "rejected";
  const id = info.rateLimitType?.trim() || (rejected ? "five_hour" : "");
  const used = finiteOf(info.utilization) ?? (rejected ? 1 : undefined);
  if (id.length === 0 || Predicate.isUndefined(used)) return Option.none();
  const resetsAt = finiteOf(info.resetsAt) ?? 0;
  return Option.some({
    window: usageWindow({
      id,
      label: RATE_LIMIT_LABELS[id] ?? id.replaceAll("_", " "),
      percent: used <= 1 ? used * 100 : used,
      resetsAt: resetsAt > 0 ? (resetsAt > 1e12 ? resetsAt : resetsAt * 1000) : undefined,
      rejected,
    }),
    // On extra usage, the turn goes on past a used-up window.
    blocksTurn: rejected && info.isUsingOverage !== true && info.overageInUse !== true,
  });
};

// ---------------------------------------------------------------------------
// Live scoped probe entry points
// ---------------------------------------------------------------------------

export const probeClaudeModels = (
  cwd: string,
  queryFn: ClaudeProbeQueryFn = query,
  timeout: Duration.Input = DEFAULT_PROBE_TIMEOUT,
): Effect.Effect<HarnessModelStatus> =>
  probeModels("claude")((now) =>
    askClaude(cwd, queryFn, timeout, (q) => q.supportedModels()).pipe(
      Effect.map((raw) => decodeClaudeModels(raw, now)),
    ),
  ).pipe(Effect.withSpan("claudeInfo.probeClaudeModels"));

export const probeClaudeCommands = (
  cwd: string,
  queryFn: ClaudeProbeQueryFn = query,
): Effect.Effect<HarnessCommandList> =>
  probeCommands((now) =>
    askClaude(cwd, queryFn, DEFAULT_PROBE_TIMEOUT, (q) => q.supportedCommands()).pipe(
      Effect.map((raw) => decodeClaudeCommands(raw, now)),
    ),
  ).pipe(Effect.withSpan("claudeInfo.probeClaudeCommands"));

export const probeClaudeUsage = (
  cwd: string,
  queryFn: ClaudeProbeQueryFn = query,
): Effect.Effect<HarnessUsageStatus> =>
  probeUsage((now) =>
    askClaude(cwd, queryFn, DEFAULT_PROBE_TIMEOUT, (q) =>
      q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
    ).pipe(Effect.map((raw) => decodeClaudeUsage(raw, now))),
  ).pipe(Effect.withSpan("claudeInfo.probeClaudeUsage"));
