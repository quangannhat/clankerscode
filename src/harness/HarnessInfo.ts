import { Clock, Context, Deferred, Effect, Layer, Match, Predicate } from "effect";
import { ChildProcessSpawner } from "effect/process";
import type { AcpSpawnFn } from "./acpConnection.ts";
import { probeAcpCommands, probeGeminiModels, probeOpenCodeModels } from "./acpInfo.ts";
import { probeClaudeCommands, probeClaudeModels, probeClaudeUsage } from "./claudeInfo.ts";
import {
  FALLBACK_MODELS,
  HarnessCommandsReady,
  fallbackCatalog,
  mergeUsageWindow,
  usageUnavailable,
  type HarnessCatalog,
  type HarnessCommandList,
  type HarnessModelStatus,
  type HarnessUsageSnapshot,
  type HarnessUsageStatus,
} from "./controlsSchema.ts";
import { GEMINI_ACP, spawnAcpProcess } from "./GeminiAdapter.ts";
import { probeGeminiUsage, runAgyUsageCommand } from "./geminiInfo.ts";
import { OPENCODE_ACP, spawnOpenCode } from "./OpenCodeAdapter.ts";
import {
  type NonBlankString,
  type HarnessId,
  type ThinkingLevel,
  type UsageHarnessId,
  type UsageWindow,
} from "./schema.ts";

export interface HarnessInfoProbes {
  readonly loadModels: (harness: HarnessId) => Effect.Effect<HarnessModelStatus>;
  readonly loadCommands: (
    harness: HarnessId,
    cwd: NonBlankString,
  ) => Effect.Effect<HarnessCommandList>;
  readonly loadUsage: (harness: UsageHarnessId) => Effect.Effect<HarnessUsageStatus>;
}

interface CacheEntry<V> {
  value: V | undefined;
  inflight: Deferred.Deferred<V> | undefined;
}

interface CoalescedCacheOptions<V> {
  /** Return false to avoid caching transient failures (e.g. Unavailable command probes). */
  readonly shouldCache?: (value: V) => boolean;
  /** Merge a completed probe with any value written while the probe was in flight. */
  readonly merge?: (existing: V | undefined, fresh: V, startedAt: number) => V;
}

/**
 * In-memory cache with in-flight request coalescing.
 * Concurrent reads for the same key share one underlying probe fiber;
 * `refresh: true` skips the cached value, joining a probe already in flight or starting a new one.
 */
const makeCoalescedCache = <V>(options?: CoalescedCacheOptions<V>) =>
  Effect.map(Effect.scope, (scope) => {
    const entries = new Map<string, CacheEntry<V>>();
    const entryOf = (key: string): CacheEntry<V> => {
      const entry = entries.get(key) ?? { value: undefined, inflight: undefined };
      entries.set(key, entry);
      return entry;
    };

    const get = (key: string, refresh: boolean, load: () => Effect.Effect<V>): Effect.Effect<V> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis;
          // No yields until `inflight` is set, so two callers can't both start a probe.
          const entry = entryOf(key);
          if (!refresh && Predicate.isNotUndefined(entry.value)) return entry.value;
          if (Predicate.isNotUndefined(entry.inflight)) {
            return yield* restore(Deferred.await(entry.inflight));
          }
          const inflight = Deferred.makeUnsafe<V>();
          entry.inflight = inflight;
          yield* load().pipe(
            Effect.map((fresh) => {
              const merged = options?.merge?.(entry.value, fresh, startedAt) ?? fresh;
              if (options?.shouldCache?.(merged) ?? true) entry.value = merged;
              return merged;
            }),
            Effect.onExit((exit) => {
              entry.inflight = undefined;
              return Deferred.done(inflight, exit);
            }),
            Effect.forkIn(scope),
          );
          return yield* restore(Deferred.await(inflight));
        }),
      );

    const peek = (key: string): V | undefined => entries.get(key)?.value;

    const update = (key: string, f: (current: V | undefined) => V): void => {
      const entry = entryOf(key);
      entry.value = f(entry.value);
    };

    return { get, peek, update };
  });

/** Preserves live rate-limit windows recorded while an older usage probe was still in flight. */
const mergeProbeWithLiveUsage = (
  existing: HarnessUsageStatus | undefined,
  fresh: HarnessUsageStatus,
  startedAt: number,
): HarnessUsageStatus => {
  if (
    Predicate.isUndefined(existing) ||
    existing._tag !== "Available" ||
    existing.checkedAt < startedAt
  ) {
    return fresh;
  }
  if (fresh._tag !== "Available") return existing;
  const checkedAt = Math.max(existing.checkedAt, fresh.checkedAt);
  return existing.windows.reduce<HarnessUsageStatus>(
    (merged, window) => mergeUsageWindow(merged, window, checkedAt),
    fresh,
  );
};

/**
 * Thin capability service beside `HarnessAdapter` for harness metadata:
 * offered models, project-scoped slash commands, and subscription usage/limits.
 */
export class HarnessInfo extends Context.Service<
  HarnessInfo,
  {
    readonly getModels: (opts?: { readonly refresh?: boolean }) => Effect.Effect<HarnessCatalog>;
    readonly getCommands: (input: {
      readonly harness: HarnessId;
      readonly cwd: NonBlankString;
      readonly refresh?: boolean;
    }) => Effect.Effect<HarnessCommandList>;
    readonly getUsage: (opts?: {
      readonly refresh?: boolean;
    }) => Effect.Effect<HarnessUsageSnapshot>;
    /** Records a live rate-limit window observed during a turn without spawning a probe. */
    readonly recordRateLimit: (harness: UsageHarnessId, window: UsageWindow) => Effect.Effect<void>;
    /** Cached supported thinking levels for a model, if known from cache or built-in defaults. */
    readonly supportedThinkingLevels: (
      harness: HarnessId,
      modelId: string,
    ) => Effect.Effect<ReadonlyArray<ThinkingLevel> | undefined>;
  }
>()("clankerscode/harness/HarnessInfo") {
  static readonly layerFromProbes = (probes: HarnessInfoProbes): Layer.Layer<HarnessInfo> =>
    Layer.effect(
      HarnessInfo,
      Effect.gen(function* () {
        const modelsCache = yield* makeCoalescedCache<HarnessModelStatus>();
        const commandsCache = yield* makeCoalescedCache<HarnessCommandList>({
          shouldCache: (list) => list._tag === "Ready",
        });
        const usageCache = yield* makeCoalescedCache<HarnessUsageStatus>({
          merge: mergeProbeWithLiveUsage,
        });

        const getModels = Effect.fn("HarnessInfo.getModels")(function* (opts?: {
          readonly refresh?: boolean;
        }) {
          const refresh = opts?.refresh ?? false;
          const load = (harness: HarnessId) =>
            modelsCache.get(harness, refresh, () => probes.loadModels(harness));
          return yield* Effect.all(
            { claude: load("claude"), gemini: load("gemini"), opencode: load("opencode") },
            { concurrency: "unbounded" },
          );
        });

        const getCommands = Effect.fn("HarnessInfo.getCommands")(function* (input: {
          readonly harness: HarnessId;
          readonly cwd: NonBlankString;
          readonly refresh?: boolean;
        }) {
          const key = `${input.harness}:${input.cwd}`;
          return yield* commandsCache.get(key, input.refresh ?? false, () =>
            probes.loadCommands(input.harness, input.cwd),
          );
        });

        const getUsage = Effect.fn("HarnessInfo.getUsage")(function* (opts?: {
          readonly refresh?: boolean;
        }) {
          const refresh = opts?.refresh ?? false;
          const load = (harness: UsageHarnessId) =>
            usageCache.get(harness, refresh, () => probes.loadUsage(harness));
          return yield* Effect.all(
            { claude: load("claude"), gemini: load("gemini") },
            { concurrency: "unbounded" },
          );
        });

        const recordRateLimit = Effect.fn("HarnessInfo.recordRateLimit")(function* (
          harness: UsageHarnessId,
          window: UsageWindow,
        ) {
          const now = yield* Clock.currentTimeMillis;
          usageCache.update(harness, (current) =>
            mergeUsageWindow(current ?? usageUnavailable("Not checked yet.", now), window, now),
          );
        });

        const supportedThinkingLevels = (harness: HarnessId, modelId: string) =>
          Effect.sync(() => {
            const models = modelsCache.peek(harness)?.models ?? FALLBACK_MODELS[harness];
            return models.find((m) => m.id === modelId)?.supportedThinkingLevels;
          });

        return HarnessInfo.of({
          getModels,
          getCommands,
          getUsage,
          recordRateLimit,
          supportedThinkingLevels,
        });
      }),
    );

  static readonly layerLive = (
    cwd: string = process.cwd(),
  ): Layer.Layer<HarnessInfo, never, ChildProcessSpawner.ChildProcessSpawner> =>
    Layer.unwrap(
      Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) => {
        const spawnAgy: AcpSpawnFn = (dir) => spawnAcpProcess(spawner, dir);
        const spawnOc: AcpSpawnFn = (dir) => spawnOpenCode(spawner, dir);
        return HarnessInfo.layerFromProbes({
          loadModels: (harness) =>
            Match.value(harness).pipe(
              Match.when("claude", () => probeClaudeModels(cwd)),
              Match.when("gemini", () => probeGeminiModels(GEMINI_ACP, cwd, spawnAgy)),
              Match.when("opencode", () => probeOpenCodeModels(OPENCODE_ACP, cwd, spawnOc)),
              Match.exhaustive,
            ),
          loadCommands: (harness, projectCwd) =>
            Match.value(harness).pipe(
              Match.when("claude", () => probeClaudeCommands(projectCwd)),
              Match.when("gemini", () => probeAcpCommands(GEMINI_ACP, projectCwd, spawnAgy)),
              Match.when("opencode", () => probeAcpCommands(OPENCODE_ACP, projectCwd, spawnOc)),
              Match.exhaustive,
            ),
          loadUsage: (harness) =>
            harness === "claude"
              ? probeClaudeUsage(cwd)
              : probeGeminiUsage(runAgyUsageCommand(spawner)),
        });
      }),
    );

  /** In-memory test layer that never spawns external CLI processes. */
  static readonly layerTest = (overrides?: {
    readonly catalog?: HarnessCatalog;
    readonly commands?: HarnessCommandList;
    readonly usage?: HarnessUsageSnapshot;
  }): Layer.Layer<HarnessInfo> => {
    const catalog = overrides?.catalog ?? fallbackCatalog("Test defaults");
    const commands =
      overrides?.commands ?? HarnessCommandsReady.make({ commands: [], fetchedAt: 0 });
    const notChecked = usageUnavailable("Not checked in tests.", 0);
    const usage = overrides?.usage ?? { claude: notChecked, gemini: notChecked };
    return HarnessInfo.layerFromProbes({
      loadModels: (harness) => Effect.succeed(catalog[harness]),
      loadCommands: () => Effect.succeed(commands),
      loadUsage: (harness) => Effect.succeed(usage[harness]),
    });
  };
}
