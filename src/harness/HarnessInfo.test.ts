import { describe, expect, it } from "vitest";
import { Deferred, Duration, Effect, Fiber, Option, Schema, Stream, type Scope } from "effect";
import {
  decodeClaudeCommands,
  decodeClaudeModels,
  decodeClaudeRateLimitEvent,
  decodeClaudeUsage,
  probeClaudeCommands,
  probeClaudeModels,
  probeClaudeUsage,
  type ClaudeProbeQueryFn,
  type ClaudeProbeQueryHandle,
} from "./claudeInfo.ts";
import {
  HarnessModelsReady,
  HarnessUsageAvailable,
  ModelOption,
  clampThinkingLevel,
  fallbackCatalog,
  resolveEffectiveThinking,
  usageWarningsOf,
} from "./controlsSchema.ts";
import type { SessionSetupResult } from "./AcpAdapter.ts";
import type { AcpProcess } from "./acpConnection.ts";
import {
  decodeAcpCommands,
  decodeGeminiModels,
  probeAcpCommands,
  probeGeminiModels,
  probeOpenCodeModels,
} from "./acpInfo.ts";
import { GEMINI_ACP } from "./GeminiAdapter.ts";
import { decodeGeminiUsage, probeGeminiUsage } from "./geminiInfo.ts";
import { OPENCODE_ACP } from "./OpenCodeAdapter.ts";
import { HarnessInfo } from "./HarnessInfo.ts";
import {
  ClaudeModel,
  ClaudeTarget,
  GeminiModel,
  GeminiTarget,
  HarnessTarget,
  NonBlankString,
  SessionId,
  UsageWindow,
} from "./schema.ts";
import { BotConfig, ChatSession } from "../orchestrator/schema.ts";

const makeAcpStub = (
  lines: ReadonlyArray<string>,
  opts?: {
    readonly onSend?: (msg: Record<string, unknown>) => void;
    readonly onClose?: () => void;
  },
): Effect.Effect<AcpProcess, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.succeed<AcpProcess>({
      lines: Stream.fromIterable(lines),
      send: (msg) => Effect.sync(() => opts?.onSend?.(msg)),
    }),
    () => Effect.sync(() => opts?.onClose?.()),
  );

const makeClaudeProbeStub = (impl: Partial<ClaudeProbeQueryHandle>): ClaudeProbeQueryHandle => ({
  supportedModels: impl.supportedModels ?? (async () => []),
  supportedCommands: impl.supportedCommands ?? (async () => []),
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET:
    impl.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET ?? (async () => ({})),
  close: impl.close ?? (() => {}),
});

describe("HarnessInfo decoders & probes", () => {
  describe("Claude model decoding & probing", () => {
    it("decodes supportedModels, deduplicates default alias, and keeps per-model thinking levels", () => {
      const status = decodeClaudeModels(
        [
          {
            value: "default",
            resolvedModel: "claude-opus-5-6",
            displayName: "Default (recommended)",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
          },
          {
            value: "opus",
            resolvedModel: "claude-opus-5-6",
            displayName: "Opus 5.6",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
          },
          {
            value: "claude-opus-4-6",
            resolvedModel: "claude-opus-4-6",
            displayName: "Opus 4.6",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "max"],
          },
          {
            value: "claude-haiku-4-5-20251001",
            resolvedModel: "claude-haiku-4-5-20251001",
            displayName: "Haiku 4.5",
          },
        ],
        1000,
      );

      expect(status._tag).toBe("Ready");
      expect(status.models.map((m) => [m.id, m.displayName, m.supportedThinkingLevels])).toEqual([
        ["claude-opus-5-6", "Opus 5.6", ["low", "medium", "high", "xhigh", "max"]],
        ["claude-opus-4-6", "Opus 4.6", ["low", "medium", "high", "max"]],
        ["claude-haiku-4-5-20251001", "Haiku 4.5", []],
      ]);
    });

    it("falls back cleanly on malformed data, missing CLI, and timeout while closing handle", async () => {
      const malformed = decodeClaudeModels({ nope: true }, 100);
      expect(malformed._tag).toBe("Fallback");
      if (malformed._tag === "Fallback") {
        expect(malformed.models.length).toBeGreaterThan(0);
        expect(malformed.reason).toContain("unexpected");
      }

      const missing = await Effect.runPromise(
        probeClaudeModels("/tmp", () => {
          throw new Error("spawn claude ENOENT");
        }),
      );
      expect(missing._tag).toBe("Fallback");
      if (missing._tag === "Fallback") {
        expect(missing.reason).toContain("not installed");
      }

      let closed = false;
      const timedOut = await Effect.runPromise(
        probeClaudeModels(
          "/tmp",
          () =>
            makeClaudeProbeStub({
              supportedModels: () => new Promise(() => {}),
              close: () => {
                closed = true;
              },
            }),
          Duration.millis(25),
        ),
      );
      expect(timedOut._tag).toBe("Fallback");
      expect(closed).toBe(true);
    });
  });

  describe("Antigravity (agy acp) model decoding & probing", () => {
    const grouped: SessionSetupResult = {
      sessionId: SessionId.make("s-1"),
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-4-neon",
          options: [
            {
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
                { value: "gemini-pro-orchestrator", name: "Orchestrator" },
              ],
            },
            { options: [{ value: "claude-opus-5-5", name: "Claude Opus 5.5" }] },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "medium",
          options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
        },
      ],
    };
    const levelsById = (setup: SessionSetupResult) =>
      decodeGeminiModels(setup).map((m) => [m.id, m.supportedThinkingLevels]);

    it("reads every model from grouped options, each with the session's thinking levels", () => {
      const levels = ["low", "medium", "high", "xhigh"];
      expect(levelsById(grouped)).toEqual([
        ["gemini-4-neon", levels],
        ["gemini-4-carbon", levels],
        ["gemini-pro-orchestrator", levels],
        ["claude-opus-5-5", levels],
      ]);
    });

    it("gives each model only the thinking levels agy lists it with", () => {
      const variants = [
        ...["low", "medium", "high", "xhigh"].map((level) => `gemini-4-neon-${level}`),
        ...["low", "medium", "high"].map((level) => `gemini-4-carbon-${level}`),
        ...["low", "medium", "high"].map((level) => `claude-opus-5-5-${level}`),
        "gemini-pro-orchestrator",
      ];
      expect(
        levelsById({
          ...grouped,
          models: { availableModels: variants.map((modelId) => ({ modelId })) },
        }),
      ).toEqual([
        ["gemini-4-neon", ["low", "medium", "high", "xhigh"]],
        ["gemini-4-carbon", ["low", "medium", "high"]],
        ["gemini-pro-orchestrator", []],
        ["claude-opus-5-5", ["low", "medium", "high"]],
      ]);
    });

    it("asks OpenCode for each model's thinking levels and deletes the session it used", async () => {
      const sent: Array<Record<string, unknown>> = [];
      const model = {
        id: "model",
        category: "model",
        currentValue: "a/one",
        options: [
          { value: "a/one", name: "One" },
          { value: "b/two", name: "Two" },
        ],
      };
      const effort = (...values: ReadonlyArray<string>) => ({
        id: "effort",
        category: "thought_level",
        currentValue: "default",
        options: values.map((value) => ({ value })),
      });
      const status = await Effect.runPromise(
        probeOpenCodeModels(OPENCODE_ACP, "/tmp", () =>
          makeAcpStub(
            [
              { agentCapabilities: { sessionCapabilities: { delete: {} } } },
              { sessionId: "ses_probe", configOptions: [model, effort("none", "low", "high")] },
              { configOptions: [model, effort("none", "low", "high")] },
              { configOptions: [model] },
              {},
            ].map((result, i) => JSON.stringify({ id: i + 1, result })),
            { onSend: (m) => sent.push(m) },
          ),
        ),
      );

      expect(status._tag).toBe("Ready");
      expect(status.models.map((m) => [m.id, m.supportedThinkingLevels])).toEqual([
        ["default", ["low", "high"]],
        ["a/one", ["low", "high"]],
        ["b/two", []],
      ]);
      expect(sent.map((m) => m.method)).toEqual([
        "initialize",
        "session/new",
        "session/set_config_option",
        "session/set_config_option",
        "session/delete",
      ]);
    });

    it("falls back to models.availableModels when configOptions is absent and closes process without prompt", async () => {
      const sent: Array<Record<string, unknown>> = [];
      let closed = false;
      const result = await Effect.runPromise(
        probeGeminiModels(GEMINI_ACP, "/tmp", () =>
          makeAcpStub(
            [
              JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                result: {
                  sessionId: "s-1",
                  models: {
                    currentModelId: "gemini-4-neon",
                    availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
                  },
                },
              }),
            ],
            {
              onSend: (m) => sent.push(m),
              onClose: () => {
                closed = true;
              },
            },
          ),
        ),
      );

      expect(result._tag).toBe("Ready");
      expect(result.models.map((m) => m.id)).toEqual(["gemini-4-neon"]);
      expect(sent.map((m) => m.method)).toEqual(["initialize", "session/new"]);
      expect(closed).toBe(true);
    });

    it("falls back cleanly when agy is signed out or missing", async () => {
      const signedOut = await Effect.runPromise(
        probeGeminiModels(GEMINI_ACP, "/tmp", () =>
          makeAcpStub([
            JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              error: { code: -32000, message: "Authentication required" },
            }),
          ]),
        ),
      );
      expect(signedOut._tag).toBe("Fallback");
      if (signedOut._tag === "Fallback") {
        expect(signedOut.reason).toContain("Sign in");
      }

      const missing = await Effect.runPromise(
        probeGeminiModels(GEMINI_ACP, "/tmp", () => Effect.fail(new Error("spawn agy ENOENT"))),
      );
      expect(missing._tag).toBe("Fallback");
      if (missing._tag === "Fallback") {
        expect(missing.reason).toContain("not installed");
      }
    });
  });

  describe("Slash commands decoding & probing", () => {
    it("decodes Claude commands, prefers menuDescription, and hides non-headless entries", () => {
      const list = decodeClaudeCommands(
        [
          {
            name: "code-review",
            description: "Long description...",
            menuDescription: "Review diff or PR for bugs",
            argumentHint: "[target]",
          },
          { name: "compact", description: "Compact context", argumentHint: "" },
          { name: "__remote-workflow", description: "Server-only" },
          { name: "workflow-launch-exec", description: "Server-only" },
          { name: "color", description: "Prompt bar color" },
          { name: "focus", description: "Focus view" },
          { name: "bad name with spaces", description: "Invalid" },
        ],
        100,
      );

      expect(list._tag).toBe("Ready");
      if (list._tag === "Ready") {
        expect(list.commands).toEqual([
          {
            name: "code-review",
            description: "Review diff or PR for bugs",
            argumentHint: "[target]",
          },
          { name: "compact", description: "Compact context" },
        ]);
      }

      const bad = decodeClaudeCommands("not-an-array", 100);
      expect(bad._tag).toBe("Unavailable");
    });

    it("reads agy available_commands_update and hides interactive auth commands", async () => {
      let closed = false;
      const list = await Effect.runPromise(
        probeAcpCommands(
          GEMINI_ACP,
          "/tmp/proj",
          () =>
            makeAcpStub(
              [
                JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
                JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "s-1" } }),
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    update: {
                      sessionUpdate: "available_commands_update",
                      availableCommands: [
                        { name: "plan", description: "Create a plan", input: { hint: "<topic>" } },
                        { name: "logout", description: "Sign out" },
                        { name: "login", description: "Sign in" },
                      ],
                    },
                  },
                }),
              ],
              {
                onClose: () => {
                  closed = true;
                },
              },
            ),
          Duration.seconds(5),
          Duration.millis(50),
        ),
      );

      expect(closed).toBe(true);
      expect(list._tag).toBe("Ready");
      if (list._tag === "Ready") {
        expect(list.commands).toEqual([
          { name: "plan", description: "Create a plan", argumentHint: "<topic>" },
        ]);
      }

      expect(decodeAcpCommands(null, 100)._tag).toBe("Unavailable");
    });

    it("passes cwd to Claude command probe without running a turn", async () => {
      let seenCwd: string | undefined;
      let closed = false;
      const queryFn: ClaudeProbeQueryFn = ({ options }) => {
        seenCwd = options.cwd;
        return makeClaudeProbeStub({
          supportedCommands: async () => [{ name: "project-skill", description: "Local skill" }],
          close: () => {
            closed = true;
          },
        });
      };

      const res = await Effect.runPromise(probeClaudeCommands("/tmp/my-repo", queryFn));
      expect(seenCwd).toBe("/tmp/my-repo");
      expect(closed).toBe(true);
      expect(res._tag).toBe("Ready");
      if (res._tag === "Ready") {
        expect(res.commands.map((c) => c.name)).toEqual(["project-skill"]);
      }
    });
  });

  describe("Usage & rate-limit decoding", () => {
    it("decodes Claude get_usage defensively, handles plan + limits + rate_limit_event", () => {
      const status = decodeClaudeUsage(
        {
          subscription_type: "team",
          rate_limits_available: true,
          rate_limits: {
            five_hour: {
              utilization: 84,
              utilization_precise: 83.6,
              resets_at: "2026-12-29T06:50:00+00:00",
            },
            seven_day: {
              utilization: 100,
              utilization_precise: 99.9,
              resets_at: "2026-12-31T11:00:00+00:00",
            },
            model_scoped: [
              { display_name: "Fable", utilization: 40, resets_at: "2026-12-31T11:00:00+00:00" },
            ],
          },
        },
        5000,
      );

      expect(status._tag).toBe("Available");
      if (status._tag === "Available") {
        expect(status.plan).toBe("Team");
        expect(status.windows).toHaveLength(3);
        expect(status.windows[0]).toMatchObject({
          id: "five_hour",
          usedPercent: 83.6,
          limitHit: false,
        });
        expect(status.windows[1]).toMatchObject({
          id: "seven_day",
          usedPercent: 99.9,
          limitHit: true,
        });
        expect(status.windows[2]).toMatchObject({
          id: "model_fable",
          label: "Fable (weekly)",
          usedPercent: 40,
        });
      }

      const apiKey = decodeClaudeUsage({ rate_limits_available: false, rate_limits: null }, 5000);
      expect(apiKey._tag).toBe("Unavailable");

      const malformed = decodeClaudeUsage("oops", 5000);
      expect(malformed._tag).toBe("Unavailable");

      const live = decodeClaudeRateLimitEvent({
        status: "rejected",
        rateLimitType: "five_hour",
        utilization: 0.92,
        resetsAt: 1798527000,
      });
      expect(Option.isSome(live)).toBe(true);
      if (Option.isSome(live)) {
        expect(live.value.blocksTurn).toBe(true);
        expect(live.value.window.usedPercent).toBe(92);
        expect(live.value.window.limitHit).toBe(true);
        expect(live.value.window.resetsAt).toBe(1798527000 * 1000);
      }
      const onExtraUsage = decodeClaudeRateLimitEvent({
        status: "rejected",
        rateLimitType: "five_hour",
        isUsingOverage: true,
      });
      expect(Option.map(onExtraUsage, ({ blocksTurn }) => blocksTurn)).toEqual(Option.some(false));
    });

    it("scrubs emails from Claude usage probe failures", async () => {
      const res = await Effect.runPromise(
        probeClaudeUsage("/tmp", () =>
          makeClaudeProbeStub({
            usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
              throw new Error("Token expired for alice@example.com");
            },
          }),
        ),
      );
      expect(res._tag).toBe("Unavailable");
      if (res._tag === "Unavailable") {
        expect(res.reason).not.toContain("alice@example.com");
        expect(res.reason).toContain("<redacted>");
      }
    });

    it("decodes agy usage --json groups, omits epoch reset_time, and handles sign-out / malformed JSON", async () => {
      const raw = JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-5h",
                    window: "5h",
                    remaining_fraction: 0,
                    reset_time: "2026-12-29T20:00:00Z",
                  },
                  {
                    id: "gemini-weekly",
                    window: "weekly",
                    remaining_fraction: 0.4,
                    reset_time: "2026-12-31T12:00:00Z",
                  },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  {
                    id: "3p-5h",
                    window: "5h",
                    remaining_fraction: 1,
                    reset_time: "1970-01-01T00:00:00Z",
                  },
                ],
              },
            ],
          },
        },
      });

      const decoded = decodeGeminiUsage(raw, 6000);
      expect(decoded._tag).toBe("Available");
      if (decoded._tag === "Available") {
        expect(decoded.windows).toEqual([
          {
            id: "gemini-5h",
            label: "Gemini · 5-hour",
            usedPercent: 100,
            resetsAt: Date.parse("2026-12-29T20:00:00Z"),
            limitHit: true,
          },
          {
            id: "gemini-weekly",
            label: "Gemini · Weekly",
            usedPercent: 60,
            resetsAt: Date.parse("2026-12-31T12:00:00Z"),
            limitHit: false,
          },
          {
            id: "3p-5h",
            label: "Claude & GPT · 5-hour",
            usedPercent: 0,
            limitHit: false,
          },
        ]);
      }

      expect(decodeGeminiUsage("not json", 6000)._tag).toBe("Unavailable");

      const signedOut = await Effect.runPromise(
        probeGeminiUsage(
          Effect.succeed({
            stdout: "",
            stderr: "Error: Please sign in to view account usage.",
            exitCode: 1,
          }),
        ),
      );
      expect(signedOut._tag).toBe("Unavailable");
      if (signedOut._tag === "Unavailable") {
        expect(signedOut.reason).toContain("Sign in");
      }
    });
  });

  describe("HarnessInfo caching, coalescing & live rate-limit merging", () => {
    it("coalesces concurrent model reads, caches per harness+cwd commands, and refreshes on demand", async () => {
      let modelCalls = 0;
      const commandCalls: Array<string> = [];
      const gate = Deferred.makeUnsafe<void>();

      const layer = HarnessInfo.layerFromProbes({
        loadModels: (harness) =>
          Effect.gen(function* () {
            if (harness === "claude") {
              modelCalls += 1;
              yield* Deferred.await(gate);
            }
            return HarnessModelsReady.make({
              models: [
                ModelOption.make({
                  id: NonBlankString.make(
                    harness === "claude" ? "claude-opus-5-6" : "gemini-4-neon",
                  ),
                  displayName: NonBlankString.make(
                    harness === "claude" ? "Opus 5.6" : "Gemini 4 Neon",
                  ),
                  supportedThinkingLevels: ["low", "medium", "high"],
                }),
              ],
              fetchedAt: 1000,
            });
          }),
        loadCommands: (harness, cwd) =>
          Effect.sync(() => {
            commandCalls.push(`${harness}:${cwd}`);
            return { _tag: "Ready" as const, commands: [], fetchedAt: 1000 };
          }),
        loadUsage: () =>
          Effect.succeed(
            HarnessUsageAvailable.make({
              windows: [
                UsageWindow.make({
                  id: NonBlankString.make("five_hour"),
                  label: NonBlankString.make("5-hour session"),
                  usedPercent: 20,
                  limitHit: false,
                }),
              ],
              plan: NonBlankString.make("Pro"),
              checkedAt: 1000,
            }),
          ),
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const info = yield* HarnessInfo;

          // Two concurrent getModels calls share one probe.
          const f1 = yield* Effect.forkChild(info.getModels());
          const f2 = yield* Effect.forkChild(info.getModels());
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate, undefined);
          const [c1, c2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
          expect(modelCalls).toBe(1);
          expect(c1.claude.models[0]?.id).toBe("claude-opus-5-6");
          expect(c2.claude.models[0]?.id).toBe("claude-opus-5-6");

          // Cached hit does not re-probe; manual refresh does.
          yield* info.getModels({ refresh: false });
          expect(modelCalls).toBe(1);
          yield* info.getModels({ refresh: true });
          expect(modelCalls).toBe(2);

          // Commands cached per harness + cwd.
          yield* info.getCommands({ harness: "claude", cwd: NonBlankString.make("/repo-a") });
          yield* info.getCommands({ harness: "claude", cwd: NonBlankString.make("/repo-a") });
          yield* info.getCommands({ harness: "claude", cwd: NonBlankString.make("/repo-b") });
          yield* info.getCommands({ harness: "gemini", cwd: NonBlankString.make("/repo-a") });
          expect(commandCalls).toEqual(["claude:/repo-a", "claude:/repo-b", "gemini:/repo-a"]);

          // Live rate-limit update merges into cached usage snapshot.
          yield* info.getUsage({ refresh: true });
          yield* info.recordRateLimit(
            "claude",
            UsageWindow.make({
              id: NonBlankString.make("five_hour"),
              label: NonBlankString.make("5-hour session"),
              usedPercent: 85,
              resetsAt: 999999999999,
              limitHit: false,
            }),
          );
          const after = yield* info.getUsage({ refresh: false });
          expect(usageWarningsOf(after)).toHaveLength(1);
          expect(after.claude._tag).toBe("Available");
          if (after.claude._tag === "Available") {
            expect(after.claude.plan).toBe("Pro");
            expect(after.claude.windows[0]?.usedPercent).toBe(85);
          }
        }).pipe(Effect.provide(layer)),
      );
    });

    it("preserves fresher live rate-limit windows when an older usage probe finishes later", async () => {
      const probeGate = Deferred.makeUnsafe<void>();
      const layer = HarnessInfo.layerFromProbes({
        loadModels: () => Effect.succeed(HarnessModelsReady.make({ models: [], fetchedAt: 0 })),
        loadCommands: () => Effect.succeed({ _tag: "Ready" as const, commands: [], fetchedAt: 0 }),
        loadUsage: (harness) =>
          harness === "claude"
            ? Deferred.await(probeGate).pipe(
                Effect.as(
                  HarnessUsageAvailable.make({
                    windows: [
                      UsageWindow.make({
                        id: NonBlankString.make("five_hour"),
                        label: NonBlankString.make("5-hour session"),
                        usedPercent: 10,
                        limitHit: false,
                      }),
                    ],
                    plan: NonBlankString.make("Team"),
                    checkedAt: 1000,
                  }),
                ),
              )
            : Effect.succeed(
                HarnessUsageAvailable.make({
                  windows: [],
                  checkedAt: 1000,
                }),
              ),
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const info = yield* HarnessInfo;
          const probeFiber = yield* Effect.forkChild(info.getUsage({ refresh: true }));
          yield* Effect.yieldNow;
          // Live rate-limit event arrives while the probe is still in flight.
          yield* info.recordRateLimit(
            "claude",
            UsageWindow.make({
              id: NonBlankString.make("five_hour"),
              label: NonBlankString.make("5-hour session"),
              usedPercent: 92,
              resetsAt: 1900000000000,
              limitHit: false,
            }),
          );
          yield* Deferred.succeed(probeGate, undefined);
          const snap = yield* Fiber.join(probeFiber);
          expect(snap.claude._tag).toBe("Available");
          if (snap.claude._tag === "Available") {
            expect(snap.claude.plan).toBe("Team");
            expect(snap.claude.windows[0]?.usedPercent).toBe(92);
          }
        }).pipe(Effect.provide(layer)),
      );
    });
  });

  describe("Legacy decoding & thinking level clamping", () => {
    it("decodes pre-thinkingLevel BotConfig and ChatSession rows and defaults thinking to medium", () => {
      const legacyBot = Schema.decodeUnknownSync(BotConfig)({
        id: "bot-legacy",
        projectId: "proj-1",
        name: "@legacy",
        target: { _tag: "Claude", model: "claude-sonnet-5-6" },
        role: { _tag: "Own", mode: "default" },
      });
      expect(legacyBot.target.thinkingLevel).toBeUndefined();
      expect(resolveEffectiveThinking(fallbackCatalog(), legacyBot.target).effective).toBe(
        "medium",
      );

      const legacyChat = Schema.decodeUnknownSync(ChatSession)({
        id: "sess-1",
        projectId: "proj-1",
        owner: { _tag: "OneOff", title: "Old chat" },
        target: { _tag: "Gemini", model: "gemini-4-neon" },
        cwd: "/tmp/p",
        mode: "default",
        createdAt: 1,
        updatedAt: 1,
      });
      expect(legacyChat.target.thinkingLevel).toBeUndefined();
      expect(resolveEffectiveThinking(fallbackCatalog(), legacyChat.target).effective).toBe(
        "medium",
      );

      // GeminiTarget rejects "max" at schema boundary; blank model ids are rejected.
      expect(
        Option.isNone(
          Schema.decodeUnknownOption(HarnessTarget)({
            _tag: "Gemini",
            model: "gemini-4-neon",
            thinkingLevel: "max",
          }),
        ),
      ).toBe(true);
      expect(
        Option.isNone(Schema.decodeUnknownOption(ClaudeTarget)({ _tag: "Claude", model: "   " })),
      ).toBe(true);
      expect(
        Option.isSome(
          Schema.decodeUnknownOption(GeminiTarget)({
            _tag: "Gemini",
            model: "claude-opus-5-5",
            thinkingLevel: "xhigh",
          }),
        ),
      ).toBe(true);
    });

    it("clamps unsupported thinking levels to the nearest supported level (preferring lower on ties)", () => {
      expect(clampThinkingLevel("max", ["low", "medium", "high"])).toBe("high");
      expect(clampThinkingLevel("xhigh", ["low", "medium", "high", "max"])).toBe("high");
      expect(clampThinkingLevel("low", ["medium", "high"])).toBe("medium");
      expect(clampThinkingLevel("medium", ["low", "high"])).toBe("low");
      expect(clampThinkingLevel("medium", [])).toBeUndefined();

      const customCatalog = {
        claude: HarnessModelsReady.make({
          models: [
            ModelOption.make({
              id: NonBlankString.make("claude-opus-4-6"),
              displayName: NonBlankString.make("Opus 4.6"),
              supportedThinkingLevels: ["low", "medium", "high", "max"],
            }),
          ],
          fetchedAt: 1,
        }),
        gemini: HarnessModelsReady.make({
          models: [
            ModelOption.make({
              id: NonBlankString.make("gemini-4-neon"),
              displayName: NonBlankString.make("Gemini 4 Neon"),
              supportedThinkingLevels: ["low", "high"],
            }),
          ],
          fetchedAt: 1,
        }),
        opencode: HarnessModelsReady.make({ models: [], fetchedAt: 1 }),
      };
      const clampedClaude = resolveEffectiveThinking(
        customCatalog,
        ClaudeTarget.make({ model: ClaudeModel.make("claude-opus-4-6"), thinkingLevel: "xhigh" }),
      );
      expect(clampedClaude).toMatchObject({ saved: "xhigh", effective: "high", clamped: true });

      const clampedGemini = resolveEffectiveThinking(
        customCatalog,
        GeminiTarget.make({ model: GeminiModel.make("gemini-4-neon"), thinkingLevel: "medium" }),
      );
      expect(clampedGemini).toMatchObject({ saved: "medium", effective: "low", clamped: true });
    });
  });
});
