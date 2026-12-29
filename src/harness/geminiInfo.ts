import { Duration, Effect, Option, Predicate, Schema, Stream } from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
import { describeAcpError } from "./acpInfo.ts";
import { isoMillis, usageUnavailable, type HarnessUsageStatus } from "./controlsSchema.ts";
import { finiteOf, maybe, probeUsage, textOf, usageOf, usageWindow } from "./probing.ts";
import { NonBlankString } from "./schema.ts";

const USAGE_PROBE_TIMEOUT = Duration.seconds(25);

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
      plan: maybe(Schema.String),
      tier: maybe(Schema.String),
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
  const name = textOf(groupName);
  if (Predicate.isNotUndefined(name)) {
    return name.replace(/\s+models$/i, "").replace(/^claude and gpt$/i, "Claude & GPT");
  }
  if (bucketId.startsWith("gemini-")) return "Gemini";
  if (bucketId.startsWith("3p-")) return "Claude & GPT";
  return "Antigravity";
};

/** Decodes `agy usage --json` stdout defensively into `HarnessUsageStatus`. */
export const decodeGeminiUsage = (stdout: string, checkedAt: number): HarnessUsageStatus => {
  const decoded = decodeAgyUsageJson(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return usageUnavailable("Could not decode Antigravity usage output.", checkedAt);
  }
  const { groups, plan, tier } = decoded.value.command.data;
  const windows = groups.flatMap((group) =>
    (group.buckets ?? []).flatMap((bucket) => {
      const id = textOf(bucket.id);
      const remaining = finiteOf(bucket.remaining_fraction);
      if (Predicate.isUndefined(id) || Predicate.isUndefined(remaining)) return [];
      const quota = AGY_WINDOW_LABELS[bucket.window ?? ""] ?? textOf(bucket.name) ?? "quota";
      return usageWindow({
        id,
        label: `${formatGroupFamily(group.name, id)} · ${quota}`,
        percent: (1 - remaining) * 100,
        resetsAt: isoMillis(bucket.reset_time),
        rejected: remaining <= 0,
      });
    }),
  );
  return usageOf(
    windows,
    textOf(plan) ?? textOf(tier),
    "Antigravity did not return any quota windows.",
    checkedAt,
  );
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

export const probeGeminiUsage = (runner: AgyUsageRunner): Effect.Effect<HarnessUsageStatus> =>
  probeUsage((now) =>
    runner.pipe(
      Effect.timeoutOrElse({
        duration: USAGE_PROBE_TIMEOUT,
        orElse: () => Effect.fail(NonBlankString.make("Timed out waiting for agy usage.")),
      }),
      Effect.map(({ stdout, stderr, exitCode }) =>
        exitCode === 0
          ? decodeGeminiUsage(stdout, now)
          : usageUnavailable(
              describeAcpError(
                "gemini",
                stderr.trim() || stdout.trim() || `agy usage exited with code ${exitCode}`,
                "Could not read Antigravity usage.",
              ),
              now,
            ),
      ),
    ),
  ).pipe(Effect.withSpan("geminiInfo.probeGeminiUsage"));
