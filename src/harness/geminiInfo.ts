import { Clock, DateTime, Duration, Effect, Option, Predicate, Schema, Stream } from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
import { describeAcpError } from "./acpInfo.ts";
import {
  HarnessUsageAvailable,
  HarnessUsageUnavailable,
  clampPercent,
  type HarnessUsageStatus,
} from "./controlsSchema.ts";
import { NonBlankString, UsageWindow } from "./schema.ts";

const DEFAULT_USAGE_PROBE_TIMEOUT = Duration.seconds(25);

const decodeNonBlank = Schema.decodeUnknownOption(NonBlankString);

const AgyUsageBucketSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  window: Schema.optionalKey(Schema.String),
  remaining_fraction: Schema.optionalKey(Schema.Number),
  reset_time: Schema.optionalKey(Schema.String),
});

const AgyUsageGroupSchema = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  buckets: Schema.optionalKey(Schema.Array(AgyUsageBucketSchema)),
});

const AgyUsageOutputSchema = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      plan: Schema.optionalKey(Schema.NullOr(Schema.String)),
      tier: Schema.optionalKey(Schema.NullOr(Schema.String)),
      groups: Schema.Array(AgyUsageGroupSchema),
    }),
  }),
});
const decodeAgyUsageJson = Schema.decodeUnknownOption(Schema.fromJsonString(AgyUsageOutputSchema));

const AGY_WINDOW_LABELS: Readonly<Record<string, string>> = {
  "5h": "5-hour",
  weekly: "Weekly",
};

const formatGroupFamily = (groupName: string | undefined, bucketId: string): string => {
  const trimmed = groupName?.trim();
  if (Predicate.isNotUndefined(trimmed) && trimmed.length > 0) {
    return trimmed.replace(/\s+models$/i, "").replace(/^claude and gpt$/i, "Claude & GPT");
  }
  if (bucketId.startsWith("gemini-")) return "Gemini";
  if (bucketId.startsWith("3p-")) return "Claude & GPT";
  return "Antigravity";
};

/** Decodes `agy usage --json` stdout defensively into `HarnessUsageStatus`. */
export const decodeGeminiUsage = (stdout: string, checkedAt: number): HarnessUsageStatus => {
  const decoded = decodeAgyUsageJson(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return HarnessUsageUnavailable.make({
      reason: NonBlankString.make("Could not decode Antigravity usage output."),
      checkedAt,
    });
  }
  const data = decoded.value.command.data;
  const windows: Array<UsageWindow> = [];
  for (const group of data.groups) {
    for (const bucket of group.buckets ?? []) {
      const remaining = bucket.remaining_fraction;
      if (!Predicate.isNumber(remaining) || !Number.isFinite(remaining)) continue;
      const idOpt = decodeNonBlank(bucket.id.trim());
      if (Option.isNone(idOpt)) continue;
      const family = formatGroupFamily(group.name, idOpt.value);
      const windowLabel =
        (Predicate.isString(bucket.window) ? AGY_WINDOW_LABELS[bucket.window] : undefined) ??
        bucket.name?.trim() ??
        "quota";
      const labelOpt = decodeNonBlank(`${family} · ${windowLabel}`);
      const label = Option.isSome(labelOpt) ? labelOpt.value : idOpt.value;
      const usedPercent = clampPercent((1 - remaining) * 100);
      const limitHit = remaining <= 0 || usedPercent >= 100;
      const resetOpt = Predicate.isString(bucket.reset_time)
        ? DateTime.make(bucket.reset_time)
        : Option.none();
      const resetsAt =
        Option.isSome(resetOpt) && DateTime.toEpochMillis(resetOpt.value) > 0
          ? DateTime.toEpochMillis(resetOpt.value)
          : undefined;
      windows.push(
        Predicate.isNotUndefined(resetsAt)
          ? UsageWindow.make({ id: idOpt.value, label, usedPercent, resetsAt, limitHit })
          : UsageWindow.make({ id: idOpt.value, label, usedPercent, limitHit }),
      );
    }
  }
  if (windows.length === 0) {
    return HarnessUsageUnavailable.make({
      reason: NonBlankString.make("Antigravity did not return any quota windows."),
      checkedAt,
    });
  }
  const rawPlan = data.plan?.trim() || data.tier?.trim();
  const plan = Predicate.isNotUndefined(rawPlan)
    ? Option.getOrUndefined(decodeNonBlank(rawPlan))
    : undefined;
  return Predicate.isNotUndefined(plan)
    ? HarnessUsageAvailable.make({ windows, plan, checkedAt })
    : HarnessUsageAvailable.make({ windows, checkedAt });
};

export interface UsageCommandOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type AgyUsageRunner = Effect.Effect<UsageCommandOutput, NonBlankString>;

/** Runs `agy usage --json`, which reads the account's quota without a model turn. */
export const runAgyUsageCommand = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): AgyUsageRunner =>
  Effect.gen(function* () {
    const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
      stream.pipe(Stream.decodeText(), Stream.mkString);
    const handle = yield* spawner.spawn(
      ChildProcess.make("agy", ["usage", "--json"], {
        stdin: "ignore",
        forceKillAfter: "3 seconds",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [collect(handle.stdout), collect(handle.stderr), handle.exitCode],
      { concurrency: "unbounded" },
    );
    return { stdout, stderr, exitCode };
  }).pipe(
    Effect.scoped,
    Effect.mapError((cause) =>
      describeAcpError("gemini", cause.message, "Failed to run agy usage."),
    ),
  );

export const probeGeminiUsage = Effect.fn("geminiInfo.probeGeminiUsage")(function* (
  runner: AgyUsageRunner,
  timeout: Duration.Input = DEFAULT_USAGE_PROBE_TIMEOUT,
): Effect.fn.Return<HarnessUsageStatus> {
  const now = yield* Clock.currentTimeMillis;
  return yield* runner.pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.fail(NonBlankString.make("Timed out waiting for agy usage.")),
    }),
    Effect.map(({ stdout, stderr, exitCode }) => {
      if (exitCode !== 0) {
        return HarnessUsageUnavailable.make({
          reason: describeAcpError(
            "gemini",
            stderr.trim() || stdout.trim() || `agy usage exited with code ${exitCode}`,
            "Could not read Antigravity usage.",
          ),
          checkedAt: now,
        });
      }
      return decodeGeminiUsage(stdout, now);
    }),
    Effect.catch((reason) =>
      Effect.succeed(HarnessUsageUnavailable.make({ reason, checkedAt: now })),
    ),
  );
});
