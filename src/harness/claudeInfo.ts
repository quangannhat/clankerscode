import {
  query,
  type Options as ClaudeOptions,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { Clock, DateTime, Duration, Effect, Option, Predicate, Schema } from "effect";
import {
  CLAUDE_FALLBACK_MODELS,
  HarnessCommandsReady,
  HarnessCommandsUnavailable,
  HarnessModelsFallback,
  HarnessModelsReady,
  HarnessUsageAvailable,
  HarnessUsageUnavailable,
  ModelOption,
  SlashCommandOption,
  clampPercent,
  type HarnessCommandList,
  type HarnessModelStatus,
  type HarnessUsageStatus,
  clipCommandDescription,
} from "./controlsSchema.ts";
import { ClaudeThinkingLevel, NonBlankString, UsageWindow } from "./schema.ts";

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

const decodeNonBlank = Schema.decodeUnknownOption(NonBlankString);
const decodeClaudeThinking = Schema.decodeUnknownOption(ClaudeThinkingLevel);

/** Scrubs email addresses from diagnostic messages so account emails are never shown or logged. */
export const redactEmails = (text: string): string =>
  text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "<redacted>");

const sanitizeReason = (raw: string, fallback: string): NonBlankString => {
  const cleaned = redactEmails(raw).trim();
  const parsed = decodeNonBlank(cleaned);
  return Option.isSome(parsed) ? parsed.value : NonBlankString.make(fallback);
};

const humanizeClaudeError = (cause: unknown): NonBlankString => {
  const raw = Predicate.isError(cause) ? cause.message : String(cause);
  if (/ENOENT|not found|cannot find/i.test(raw)) {
    return NonBlankString.make("Claude Code CLI is not installed or not on PATH.");
  }
  if (/sign in|not logged in|authentication|unauthorized|oauth/i.test(raw)) {
    return NonBlankString.make("Sign in to Claude Code to load this data.");
  }
  return sanitizeReason(raw, "Claude Code probe failed.");
};

/**
 * An async iterable that never yields a user turn and completes cleanly once closed.
 * Lets the Claude SDK initialize and answer control calls without running a model turn.
 */
const makeSilentPrompt = (): {
  readonly prompt: AsyncIterable<SDKUserMessage>;
  readonly finish: () => void;
} => {
  let resolveDone: (() => void) | undefined;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  let finished = false;
  const finish = () => {
    if (!finished) {
      finished = true;
      resolveDone?.();
    }
  };
  const prompt: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (!finished) {
            await donePromise;
          }
          return { done: true, value: undefined };
        },
        async return() {
          finish();
          return { done: true, value: undefined };
        },
      };
    },
  };
  return { prompt, finish };
};

const withScopedClaudeProbe = <A>(
  cwd: string,
  queryFn: ClaudeProbeQueryFn,
  timeout: Duration.Input,
  run: (handle: ClaudeProbeQueryHandle) => Promise<A>,
): Effect.Effect<A, NonBlankString> =>
  Effect.scoped(
    Effect.gen(function* () {
      const { prompt, finish } = makeSilentPrompt();
      const handle = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            queryFn({
              prompt,
              options: { cwd, permissionMode: "plan" },
            }),
          catch: humanizeClaudeError,
        }),
        (q) =>
          Effect.sync(() => {
            finish();
            try {
              q.close();
            } catch {
              // Ignore errors while tearing down probe handle.
            }
          }),
      );
      return yield* Effect.tryPromise({
        try: () => run(handle),
        catch: humanizeClaudeError,
      });
    }),
  ).pipe(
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

const extractClaudeThinkingLevels = (
  entry: typeof RawClaudeModelSchema.Type,
): ReadonlyArray<ClaudeThinkingLevel> => {
  if (entry.supportsEffort === false) return [];
  if (Predicate.isNotUndefined(entry.supportedEffortLevels)) {
    const out: Array<ClaudeThinkingLevel> = [];
    for (const raw of entry.supportedEffortLevels) {
      const parsed = decodeClaudeThinking(raw);
      if (Option.isSome(parsed) && !out.includes(parsed.value)) {
        out.push(parsed.value);
      }
    }
    return out;
  }
  if (entry.supportsEffort === true) {
    return ["low", "medium", "high"];
  }
  return [];
};

/** Decodes `Query.supportedModels()` defensively into `HarnessModelStatus`. */
export const decodeClaudeModels = (raw: unknown, fetchedAt: number): HarnessModelStatus => {
  const decoded = decodeRawClaudeModels(raw);
  if (Option.isNone(decoded)) {
    return HarnessModelsFallback.make({
      models: [...CLAUDE_FALLBACK_MODELS],
      reason: NonBlankString.make("Claude returned an unexpected model list format."),
      fetchedAt,
    });
  }

  // Prefer concrete model rows over the synthetic `"default"` alias when both map to the same id.
  const ordered = [
    ...decoded.value.filter((entry) => entry.value.trim() !== "default"),
    ...decoded.value.filter((entry) => entry.value.trim() === "default"),
  ];

  const seenIds = new Set<string>();
  const models: Array<ModelOption> = [];
  for (const entry of ordered) {
    const rawId = (entry.resolvedModel?.trim() || entry.value.trim()).trim();
    const idOpt = decodeNonBlank(rawId);
    if (Option.isNone(idOpt) || seenIds.has(idOpt.value)) continue;
    seenIds.add(idOpt.value);
    const displayNameOpt = decodeNonBlank(entry.displayName?.trim() || idOpt.value);
    const displayName = Option.isSome(displayNameOpt) ? displayNameOpt.value : idOpt.value;
    const supportedThinkingLevels = extractClaudeThinkingLevels(entry);
    const desc = entry.description?.trim();
    models.push(
      Predicate.isNotUndefined(desc) && desc.length > 0
        ? ModelOption.make({
            id: idOpt.value,
            displayName,
            supportedThinkingLevels: [...supportedThinkingLevels],
            description: desc,
          })
        : ModelOption.make({
            id: idOpt.value,
            displayName,
            supportedThinkingLevels: [...supportedThinkingLevels],
          }),
    );
  }

  if (models.length === 0) {
    return HarnessModelsFallback.make({
      models: [...CLAUDE_FALLBACK_MODELS],
      reason: NonBlankString.make("Claude reported no models."),
      fetchedAt,
    });
  }

  return HarnessModelsReady.make({ models, fetchedAt });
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
 * - names containing whitespace cannot be sent as `/name`
 * - `__*` and `workflow-launch-exec` are internal server-launched remote session hooks
 * - `color` and `focus` only change terminal prompt bar / TUI view layout
 */
const CLAUDE_NON_HEADLESS_COMMANDS = new Set(["color", "focus", "workflow-launch-exec"]);

const isHeadlessClaudeCommand = (name: string): boolean => {
  if (/\s/.test(name)) return false;
  if (name.startsWith("__")) return false;
  return !CLAUDE_NON_HEADLESS_COMMANDS.has(name);
};

/** Decodes `Query.supportedCommands()` defensively into `HarnessCommandList`. */
export const decodeClaudeCommands = (raw: unknown, fetchedAt: number): HarnessCommandList => {
  const decoded = decodeRawClaudeCommands(raw);
  if (Option.isNone(decoded)) {
    return HarnessCommandsUnavailable.make({
      reason: NonBlankString.make("Claude returned an unexpected slash commands format."),
      fetchedAt,
    });
  }
  const seen = new Set<string>();
  const commands: Array<SlashCommandOption> = [];
  for (const item of decoded.value) {
    const trimmedName = item.name.trim().replace(/^\/+/, "");
    const nameOpt = decodeNonBlank(trimmedName);
    if (Option.isNone(nameOpt) || seen.has(nameOpt.value)) continue;
    if (!isHeadlessClaudeCommand(nameOpt.value)) continue;
    seen.add(nameOpt.value);
    const rawDesc = item.menuDescription?.trim() || item.description?.trim() || "";
    const description = clipCommandDescription(rawDesc);
    const hint = item.argumentHint?.trim();
    commands.push(
      Predicate.isNotUndefined(hint) && hint.length > 0
        ? SlashCommandOption.make({ name: nameOpt.value, description, argumentHint: hint })
        : SlashCommandOption.make({ name: nameOpt.value, description }),
    );
  }
  return HarnessCommandsReady.make({ commands, fetchedAt });
};

// ---------------------------------------------------------------------------
// Usage & rate-limit decoding
// ---------------------------------------------------------------------------

const RawClaudeWindowSchema = Schema.Struct({
  utilization: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  utilization_precise: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  resets_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const RawClaudeModelScopedSchema = Schema.Struct({
  display_name: Schema.String,
  utilization: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  utilization_precise: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  resets_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const RawClaudeExtraUsageSchema = Schema.Struct({
  is_enabled: Schema.Boolean,
  monthly_limit: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  used_credits: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  utilization: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});

const RawClaudeRateLimitsSchema = Schema.Struct({
  five_hour: Schema.optionalKey(Schema.NullOr(RawClaudeWindowSchema)),
  seven_day: Schema.optionalKey(Schema.NullOr(RawClaudeWindowSchema)),
  seven_day_opus: Schema.optionalKey(Schema.NullOr(RawClaudeWindowSchema)),
  seven_day_sonnet: Schema.optionalKey(Schema.NullOr(RawClaudeWindowSchema)),
  seven_day_oauth_apps: Schema.optionalKey(Schema.NullOr(RawClaudeWindowSchema)),
  model_scoped: Schema.optionalKey(Schema.NullOr(Schema.Array(RawClaudeModelScopedSchema))),
  extra_usage: Schema.optionalKey(Schema.NullOr(RawClaudeExtraUsageSchema)),
});

const RawClaudeUsageResponseSchema = Schema.Struct({
  subscription_type: Schema.optionalKey(Schema.NullOr(Schema.String)),
  rate_limits_available: Schema.optionalKey(Schema.Boolean),
  rate_limits: Schema.optionalKey(Schema.NullOr(RawClaudeRateLimitsSchema)),
});
const decodeRawClaudeUsage = Schema.decodeUnknownOption(RawClaudeUsageResponseSchema);

const parseIsoMillis = (value: string | null | undefined): number | undefined => {
  if (!Predicate.isString(value) || value.trim().length === 0) return undefined;
  const dt = DateTime.make(value);
  if (Option.isNone(dt)) return undefined;
  const ms = DateTime.toEpochMillis(dt.value);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
};

const formatPlanName = (raw: string | null | undefined): NonBlankString | undefined => {
  if (!Predicate.isString(raw)) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const formatted = `${trimmed.slice(0, 1).toUpperCase()}${trimmed.slice(1)}`;
  return Option.getOrUndefined(decodeNonBlank(formatted));
};

const buildUsageWindow = (
  id: string,
  label: string,
  rawPercent: number,
  resetsAt: number | undefined,
  explicitHit?: boolean,
): UsageWindow => {
  const usedPercent = clampPercent(rawPercent);
  const limitHit = explicitHit === true || usedPercent >= 100;
  return Predicate.isNotUndefined(resetsAt)
    ? UsageWindow.make({
        id: NonBlankString.make(id),
        label: NonBlankString.make(label),
        usedPercent,
        resetsAt,
        limitHit,
      })
    : UsageWindow.make({
        id: NonBlankString.make(id),
        label: NonBlankString.make(label),
        usedPercent,
        limitHit,
      });
};

const NAMED_CLAUDE_WINDOWS: ReadonlyArray<
  readonly [
    key: "five_hour" | "seven_day" | "seven_day_opus" | "seven_day_sonnet" | "seven_day_oauth_apps",
    label: string,
  ]
> = [
  ["five_hour", "5-hour session"],
  ["seven_day", "7-day weekly"],
  ["seven_day_opus", "7-day Opus"],
  ["seven_day_sonnet", "7-day Sonnet"],
  ["seven_day_oauth_apps", "7-day OAuth apps"],
];

/** Decodes Claude SDK's `usage_EXPERIMENTAL_...` response defensively. */
export const decodeClaudeUsage = (raw: unknown, checkedAt: number): HarnessUsageStatus => {
  const decoded = decodeRawClaudeUsage(raw);
  if (Option.isNone(decoded)) {
    return HarnessUsageUnavailable.make({
      reason: NonBlankString.make("Claude returned an unexpected usage payload."),
      checkedAt,
    });
  }
  const resp = decoded.value;
  if (resp.rate_limits_available === false) {
    return HarnessUsageUnavailable.make({
      reason: NonBlankString.make(
        "Plan usage limits are not available for this sign-in (API key or third-party provider).",
      ),
      checkedAt,
    });
  }
  const limits = resp.rate_limits;
  if (Predicate.isNullish(limits)) {
    return HarnessUsageUnavailable.make({
      reason: NonBlankString.make("Claude did not return plan rate-limit windows."),
      checkedAt,
    });
  }

  const windows: Array<UsageWindow> = [];
  for (const [key, label] of NAMED_CLAUDE_WINDOWS) {
    const win = limits[key];
    if (Predicate.isNullish(win)) continue;
    const rawPct = win.utilization;
    if (!Predicate.isNumber(rawPct) || !Number.isFinite(rawPct)) continue;
    const displayPct =
      Predicate.isNumber(win.utilization_precise) && Number.isFinite(win.utilization_precise)
        ? win.utilization_precise
        : rawPct;
    // Use integer utilization for limit-hit detection: SDK docs note utilization_precise can read 99.9 when blocked.
    windows.push(
      buildUsageWindow(key, label, displayPct, parseIsoMillis(win.resets_at), rawPct >= 100),
    );
  }

  if (Array.isArray(limits.model_scoped)) {
    for (const entry of limits.model_scoped) {
      const rawPct = entry.utilization;
      const name = entry.display_name.trim();
      if (name.length === 0 || !Predicate.isNumber(rawPct) || !Number.isFinite(rawPct)) continue;
      const slug =
        name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_|_$/g, "") || "model";
      const displayPct =
        Predicate.isNumber(entry.utilization_precise) && Number.isFinite(entry.utilization_precise)
          ? entry.utilization_precise
          : rawPct;
      windows.push(
        buildUsageWindow(
          `model_${slug}`,
          `${name} (weekly)`,
          displayPct,
          parseIsoMillis(entry.resets_at),
          rawPct >= 100,
        ),
      );
    }
  }

  const extra = limits.extra_usage;
  if (Predicate.isNotNullish(extra) && extra.is_enabled) {
    const computed =
      Predicate.isNumber(extra.used_credits) &&
      Predicate.isNumber(extra.monthly_limit) &&
      extra.monthly_limit > 0
        ? (extra.used_credits / extra.monthly_limit) * 100
        : Predicate.isNumber(extra.utilization)
          ? extra.utilization
          : undefined;
    if (Predicate.isNotUndefined(computed) && Number.isFinite(computed)) {
      windows.push(buildUsageWindow("extra_usage", "Extra usage", computed, undefined));
    }
  }

  if (windows.length === 0) {
    return HarnessUsageUnavailable.make({
      reason: NonBlankString.make("Claude returned no active usage windows."),
      checkedAt,
    });
  }

  const plan = formatPlanName(resp.subscription_type);
  return Predicate.isNotUndefined(plan)
    ? HarnessUsageAvailable.make({ windows, plan, checkedAt })
    : HarnessUsageAvailable.make({ windows, checkedAt });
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

const RATE_LIMIT_LABELS: Readonly<Record<string, string>> = {
  five_hour: "5-hour session",
  seven_day: "7-day weekly",
  seven_day_opus: "7-day Opus",
  seven_day_sonnet: "7-day Sonnet",
  seven_day_overage_included: "7-day model limit",
  overage: "Extra usage",
};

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
  const type = info.rateLimitType?.trim() || (rejected ? "five_hour" : "");
  if (type.length === 0) return Option.none();

  let usedPercent: number | undefined;
  if (Predicate.isNumber(info.utilization) && Number.isFinite(info.utilization)) {
    usedPercent = info.utilization <= 1 ? info.utilization * 100 : info.utilization;
  } else if (rejected) {
    usedPercent = 100;
  }
  if (Predicate.isUndefined(usedPercent)) return Option.none();

  const resetsAt =
    Predicate.isNumber(info.resetsAt) && Number.isFinite(info.resetsAt) && info.resetsAt > 0
      ? info.resetsAt > 1e12
        ? info.resetsAt
        : info.resetsAt * 1000
      : undefined;

  const label = RATE_LIMIT_LABELS[type] ?? type.replaceAll("_", " ");
  return Option.some({
    window: buildUsageWindow(type, label, usedPercent, resetsAt, rejected),
    // On extra usage, the turn goes on past a used-up window.
    blocksTurn: rejected && info.isUsingOverage !== true && info.overageInUse !== true,
  });
};

// ---------------------------------------------------------------------------
// Live scoped probe entry points
// ---------------------------------------------------------------------------

export const probeClaudeModels = Effect.fn("claudeInfo.probeClaudeModels")(function* (
  cwd: string,
  queryFn: ClaudeProbeQueryFn = query,
  timeout: Duration.Input = DEFAULT_PROBE_TIMEOUT,
): Effect.fn.Return<HarnessModelStatus> {
  const now = yield* Clock.currentTimeMillis;
  return yield* withScopedClaudeProbe(cwd, queryFn, timeout, (q) => q.supportedModels()).pipe(
    Effect.map((raw) => decodeClaudeModels(raw, now)),
    Effect.catch((reason) =>
      Effect.succeed(
        HarnessModelsFallback.make({
          models: [...CLAUDE_FALLBACK_MODELS],
          reason,
          fetchedAt: now,
        }),
      ),
    ),
  );
});

export const probeClaudeCommands = Effect.fn("claudeInfo.probeClaudeCommands")(function* (
  cwd: string,
  queryFn: ClaudeProbeQueryFn = query,
  timeout: Duration.Input = DEFAULT_PROBE_TIMEOUT,
): Effect.fn.Return<HarnessCommandList> {
  const now = yield* Clock.currentTimeMillis;
  return yield* withScopedClaudeProbe(cwd, queryFn, timeout, (q) => q.supportedCommands()).pipe(
    Effect.map((raw) => decodeClaudeCommands(raw, now)),
    Effect.catch((reason) =>
      Effect.succeed(HarnessCommandsUnavailable.make({ reason, fetchedAt: now })),
    ),
  );
});

export const probeClaudeUsage = Effect.fn("claudeInfo.probeClaudeUsage")(function* (
  cwd: string,
  queryFn: ClaudeProbeQueryFn = query,
  timeout: Duration.Input = DEFAULT_PROBE_TIMEOUT,
): Effect.fn.Return<HarnessUsageStatus> {
  const now = yield* Clock.currentTimeMillis;
  return yield* withScopedClaudeProbe(cwd, queryFn, timeout, (q) =>
    q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
  ).pipe(
    Effect.map((raw) => decodeClaudeUsage(raw, now)),
    Effect.catch((reason) =>
      Effect.succeed(HarnessUsageUnavailable.make({ reason, checkedAt: now })),
    ),
  );
});
