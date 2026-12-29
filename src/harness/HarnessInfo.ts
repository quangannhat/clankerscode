import { Clock, Context, Deferred, Effect, Exit, Layer, Match, Predicate, Ref } from "effect";
import { ChildProcessSpawner } from "effect/process";
import type { AcpSpawnFn } from "./acpConnection.ts";
import { probeAcpCommands, probeGeminiModels, probeOpenCodeModels } from "./acpInfo.ts";
import { probeClaudeCommands, probeClaudeModels, probeClaudeUsage } from "./claudeInfo.ts";
import {
  FALLBACK_MODELS,
  HarnessCatalog,
  HarnessCommandsReady,
  HarnessUsageSnapshot,
  HarnessUsageUnavailable,
  fallbackCatalog,
  mergeUsageWindow,
  type HarnessCommandList,
  type HarnessModelStatus,
  type HarnessUsageStatus,
} from "./controlsSchema.ts";
import { GEMINI_ACP, spawnAcpProcess } from "./GeminiAdapter.ts";
import { probeGeminiUsage, runAgyUsageCommand } from "./geminiInfo.ts";
import { OPENCODE_ACP, spawnOpenCode } from "./OpenCodeAdapter.ts";
import {
  NonBlankString,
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
  readonly value?: V;
  readonly inflight?: Deferred.Deferred<V>;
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
 * `refresh: true` forces a new probe once any in-flight read has finished.
 */
const makeCoalescedCache = <V>(options?: CoalescedCacheOptions<V>) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const mapRef = yield* Ref.make<ReadonlyMap<string, CacheEntry<V>>>(new Map());

    type CacheDecision =
      | { readonly _tag: "Hit"; readonly value: V }
      | { readonly _tag: "Join"; readonly deferred: Deferred.Deferred<V> }
      | { readonly _tag: "Run"; readonly deferred: Deferred.Deferred<V> };

    const get = (key: string, refresh: boolean, load: () => Effect.Effect<V>): Effect.Effect<V> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const decision = yield* Ref.modify(
            mapRef,
            (m): readonly [CacheDecision, ReadonlyMap<string, CacheEntry<V>>] => {
              const existing = m.get(key);
              if (Predicate.isNotUndefined(existing)) {
                if (!refresh && Predicate.isNotUndefined(existing.value)) {
                  return [{ _tag: "Hit", value: existing.value }, m];
                }
                if (Predicate.isNotUndefined(existing.inflight)) {
                  return [{ _tag: "Join", deferred: existing.inflight }, m];
                }
              }
              const deferred = Deferred.makeUnsafe<V>();
              const next = new Map(m);
              next.set(
                key,
                Predicate.isNotUndefined(existing) && Predicate.isNotUndefined(existing.value)
                  ? { value: existing.value, inflight: deferred }
                  : { inflight: deferred },
              );
              return [{ _tag: "Run", deferred }, next];
            },
          );

          if (decision._tag === "Hit") {
            return decision.value;
          }
          if (decision._tag === "Join") {
            return yield* restore(Deferred.await(decision.deferred));
          }

          const deferred = decision.deferred;
          const startedAt = yield* Clock.currentTimeMillis;
          yield* load().pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? Effect.gen(function* () {
                    const resolved = yield* Ref.modify(
                      mapRef,
                      (m): readonly [V, ReadonlyMap<string, CacheEntry<V>>] => {
                        const cur = m.get(key);
                        const merged = Predicate.isNotUndefined(options?.merge)
                          ? options.merge(cur?.value, exit.value, startedAt)
                          : exit.value;
                        const next = new Map(m);
                        const keep = options?.shouldCache?.(merged) ?? true;
                        if (keep) {
                          next.set(key, { value: merged });
                        } else if (
                          Predicate.isNotUndefined(cur) &&
                          Predicate.isNotUndefined(cur.value)
                        ) {
                          next.set(key, { value: cur.value });
                        } else {
                          next.delete(key);
                        }
                        return [merged, next];
                      },
                    );
                    yield* Deferred.succeed(deferred, resolved);
                  })
                : Effect.gen(function* () {
                    yield* Ref.update(mapRef, (m) => {
                      const cur = m.get(key);
                      if (Predicate.isUndefined(cur) || cur.inflight !== deferred) return m;
                      const next = new Map(m);
                      if (Predicate.isNotUndefined(cur.value)) {
                        next.set(key, { value: cur.value });
                      } else {
                        next.delete(key);
                      }
                      return next;
                    });
                    yield* Deferred.done(deferred, exit);
                  }),
            ),
            Effect.forkIn(scope),
          );

          return yield* restore(Deferred.await(deferred));
        }),
      );

    const peek = (key: string): Effect.Effect<V | undefined> =>
      Ref.get(mapRef).pipe(Effect.map((m) => m.get(key)?.value));

    const update = (key: string, f: (current: V | undefined) => V): Effect.Effect<void> =>
      Ref.update(mapRef, (m) => {
        const existing = m.get(key);
        const value = f(existing?.value);
        const next = new Map(m);
        next.set(
          key,
          Predicate.isNotUndefined(existing?.inflight)
            ? { value, inflight: existing.inflight }
            : { value },
        );
        return next;
      });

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
  if (fresh._tag !== "Available") {
    return existing;
  }
  let merged: HarnessUsageStatus = fresh;
  for (const win of existing.windows) {
    merged = mergeUsageWindow(merged, win, Math.max(existing.checkedAt, fresh.checkedAt));
  }
  return merged;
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
          return HarnessCatalog.make(
            yield* Effect.all(
              { claude: load("claude"), gemini: load("gemini"), opencode: load("opencode") },
              { concurrency: "unbounded" },
            ),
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
          const [claude, gemini] = yield* Effect.all(
            [
              usageCache.get("claude", refresh, () => probes.loadUsage("claude")),
              usageCache.get("gemini", refresh, () => probes.loadUsage("gemini")),
            ],
            { concurrency: "unbounded" },
          );
          return HarnessUsageSnapshot.make({ claude, gemini });
        });

        const recordRateLimit = Effect.fn("HarnessInfo.recordRateLimit")(function* (
          harness: UsageHarnessId,
          window: UsageWindow,
        ) {
          const now = yield* Clock.currentTimeMillis;
          yield* usageCache.update(harness, (current) =>
            mergeUsageWindow(
              current ??
                HarnessUsageUnavailable.make({
                  reason: NonBlankString.make("Not checked yet."),
                  checkedAt: now,
                }),
              window,
              now,
            ),
          );
        });

        const supportedThinkingLevels = Effect.fnUntraced(function* (
          harness: HarnessId,
          modelId: string,
        ) {
          const cached = yield* modelsCache.peek(harness);
          const list = cached?.models ?? FALLBACK_MODELS[harness];
          return list.find((m) => m.id === modelId)?.supportedThinkingLevels;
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
    const catalog = overrides?.catalog ?? fallbackCatalog(NonBlankString.make("Test defaults"), 0);
    const commands =
      overrides?.commands ?? HarnessCommandsReady.make({ commands: [], fetchedAt: 0 });
    const usage =
      overrides?.usage ??
      HarnessUsageSnapshot.make({
        claude: HarnessUsageUnavailable.make({
          reason: NonBlankString.make("Not checked in tests."),
          checkedAt: 0,
        }),
        gemini: HarnessUsageUnavailable.make({
          reason: NonBlankString.make("Not checked in tests."),
          checkedAt: 0,
        }),
      });
    return HarnessInfo.layerFromProbes({
      loadModels: (harness) => Effect.succeed(catalog[harness]),
      loadCommands: () => Effect.succeed(commands),
      loadUsage: (harness) => Effect.succeed(usage[harness]),
    });
  };
}
