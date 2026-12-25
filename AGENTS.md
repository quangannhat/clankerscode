# clankerscode — Exploration & Design Guide

This repository is a clean-slate workspace for designing and building a minimal, cross-harness AI coding agent orchestrator.

## Vision & Target Scope

- **Core idea:** A lightweight "bring-your-own-subscription" control plane where agents running on different CLI harnesses/subscriptions (starting with **Claude Code** + **Google Antigravity (`agy acp` / Gemini 4 Neon, Carbon, Hydrogen)**, and optionally Codex) can hand off tasks to each other, run in parallel, and share a unified interface.
- **Stack direction:**
  - **Runtime:** Effect-TS (v4) on **Node ≥ 24** (`@effect/platform-node`, native type stripping, `node:sqlite`). Bun is only the package manager / script runner; never use `Bun.*` or `bun:*` APIs. Tests run on Node via `vitest` (`bun run test`).
  - **UI:** Effect UI (`effect/ui`, `effect/ui/html` — no React)
  - **Tooling (when code begins):** `vite-plus` (`vp fmt`, `vp check`) + `@effect/tsgo` (`effecttsgo/*` rules)

## Effect v4 Agent Guidance

`effect@4.2.1` is installed in `node_modules/effect` and ships with built-in agent documentation. **Before writing, reviewing, or designing Effect v4 / Effect UI code, read:**

- `node_modules/effect/AGENTS.md` (also mirrored at `node_modules/effect/CLAUDE.md`) — canonical Effect v4 conventions (`Effect.gen`, `Effect.fn`, services, layers, `Schema`, errors, Effect UI, etc.).
- `node_modules/effect/ai-docs/src/` — curated Effect v4 & Effect UI example guides and snippets.
- `node_modules/effect/dist/` — exact `.d.ts` definitions for installed Effect modules (`effect/ui`, `effect/ui/html`, `effect/Schema`, etc.).

Always prefer the bundled docs and types in `node_modules/effect` over external or Effect v3 memory.

## Data Modeling (Make Illegal States Unrepresentable)

Model domain state so invalid combinations cannot compile or decode at runtime:

1. **Discriminated unions over bags of optional fields:** Never model lifecycles as `{ status, error?: string, result?: string, startedAt?: Date }`. Use `Schema.Union([...])` with `Schema.Literal(...)` or `Schema.TaggedStruct(...)` so each state carries only the fields valid for that state:

   ```ts
   import * as Schema from "effect/Schema";

   const TaskState = Schema.Union([
     Schema.Struct({ status: Schema.Literal("queued"), assignedBotId: BotId }),
     Schema.Struct({
       status: Schema.Literal("running"),
       assignedBotId: BotId,
       startedAt: Schema.DateFromString,
     }),
     Schema.Struct({
       status: Schema.Literal("needs_review"),
       assignedBotId: BotId,
       resultText: Schema.String,
     }),
     Schema.Struct({
       status: Schema.Literal("done"),
       assignedBotId: BotId,
       resultText: Schema.String,
       reviewedAt: Schema.DateFromString,
     }),
     Schema.Struct({
       status: Schema.Literal("failed"),
       assignedBotId: BotId,
       error: Schema.String,
     }),
   ]);
   ```

2. **Pair incompatible options into a union:** Never mix `{ harness: "claude" | "gemini", model: string }`. Model each harness with its own valid models and session identifier (`ClaudeConfig | GeminiConfig`).
3. **Brand domain IDs:** Use `Schema.String.pipe(Schema.check(Schema.isNonEmpty()), Schema.brand("BotId"))` for `BotId`, `TaskId`, `SessionId`, etc. so IDs cannot be swapped across arguments.
4. **Decode at boundaries, zero casts:** Use `Schema` as the single source of truth for disk persistence, HTTP payloads, SSE events, and Effect UI `Command` / `Msg` schemas. Decode untrusted inputs with `Schema.decodeUnknownEffect(...)` instead of `as Type`.
5. **Exhaustive matching:** Handle union variants with `Match.discriminatorsExhaustive(...)` / `Match.tagsExhaustive(...)` so adding a new state produces compile errors wherever handling is missing.
6. **Separate success, failure, and lifecycle:** Return `Effect<A, DomainError, R>` with `Schema.TaggedError` instead of `{ ok, data?, error? }`, and tie stateful resources (subprocesses, streams, WebGL renderers) to `Scope` via `Effect.acquireRelease`.

## Reference Repositories (`.repos/`)

Two open-source orchestrators are cloned under `.repos/` (gitignored) for architectural study and comparison:

- **`.repos/t3code`** (`pingdotgg/t3code`):
  - Event-sourced orchestration (`apps/server/src/orchestration-v2/`)
  - Capability-driven `ProviderAdapter` contract (`packages/provider-core/src/server/ProviderAdapter.ts`)
  - Claude Code SDK adapter (`apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts`), Antigravity ACP adapter (`apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.ts`), and generic ACP (`packages/provider-acp/`)
  - MCP orchestration & `delegate_task` (`apps/server/src/mcp/toolkits/orchestrator/tools.ts`)
  - Effect/oxlint setup (`vite.config.ts`, `tsconfig.effect.json`)
- **`.repos/orca`** (`stablyai/orca`):
  - Multi-agent ADE & Git worktree isolation patterns
  - Coordinator/specialist delegation, diff/terminal UX, and multi-bot side-by-side workflows

### Rules for `.repos/`

- **Read-only reference:** Never edit files inside `.repos/`, and never import code directly from `.repos/`.
- **Critique before copying:** `t3code` and `orca` solve problems for full-featured desktop/mobile products. When discussing designs here, always ask what complexity we can _omit_ to keep our orchestrator small and obvious.

## Guiding Principles

1. **Complexity belongs at the adapter boundary:** Normalize harness quirks (Claude SDK, Gemini ACP, approvals, process lifecycle) behind a thin capability interface; keep core orchestration pure and small.
2. **Smallest model that works:** Start from the minimal primitives needed for cross-harness handoff (`delegate_task`, `task_status`, `task_cancel`, approval routing, optional worktrees) before adding event stores, relays, or complex projections.
3. **Discuss before scaffolding:** Use this repo to explore `.repos/t3code` and `.repos/orca`, compare trade-offs, and agree on the exact architecture before writing application code.

## Open Design Questions to Explore

- **Transport & State:** Do we need full event-sourcing + SQLite projections, or is a `Ref` + `PubSub` + append-only JSONL log enough for V1?
- **Delegation Model:** Synchronous blocking `delegate_task` vs. async fan-out + `task_wait`, and how should parent/child context handoffs be formatted?
- **Workspace Isolation:** When should `git worktree` be automatic vs. opt-in?
- **Permissions & Approvals:** How should `read-only` vs. `workspace-write` and interactive tool approvals map cleanly across Claude Code and Antigravity (`agy acp`)?
- **UI Surface:** Web (`effect/ui/html`), Terminal (`@effect/ui-opentui`), or CLI-first + Web companion?

## Post-Slice Self-Review

Every implementation slice must end with a fresh read-only review pass (using the `research` subagent) against [.agents/skills/slice-review/SKILL.md](.agents/skills/slice-review/SKILL.md) **after** `bun run fmt && bun run check && bun run typecheck && bun run test` passes and before reporting back to the user. Any valid findings are fixed and re-verified before handoff.
