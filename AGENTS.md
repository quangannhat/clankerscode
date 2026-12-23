# clankerscode — Exploration & Design Guide

This repository is a clean-slate workspace for designing and building a minimal, cross-harness AI coding agent orchestrator.

## Vision & Target Scope

- **Core idea:** A lightweight "bring-your-own-subscription" control plane where agents running on different CLI harnesses/subscriptions (starting with **Claude Code** + **Gemini CLI**) can hand off tasks to each other, run in parallel, and share a unified interface.
- **Stack direction:**
  - **Runtime:** Effect-TS (v4)
  - **UI:** Effect UI (`effect/ui`, `effect/ui/html` — no React)
  - **Tooling (when code begins):** `vite-plus` (`vp fmt`, `vp check`) + `@effect/tsgo` (`effecttsgo/*` rules)

## Reference Repositories (`.repos/`)

Two open-source orchestrators are cloned under `.repos/` (gitignored) for architectural study and comparison:

- **`.repos/t3code`** (`pingdotgg/t3code`):
  - Event-sourced orchestration (`apps/server/src/orchestration-v2/`)
  - Capability-driven `ProviderAdapter` contract (`packages/provider-core/src/server/ProviderAdapter.ts`)
  - Claude Code SDK adapter (`apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts`) and ACP adapter (`packages/provider-acp/`)
  - MCP orchestration & `delegate_task` (`apps/server/src/mcp/toolkits/orchestrator/tools.ts`)
  - Effect/oxlint setup (`vite.config.ts`, `tsconfig.effect.json`)
- **`.repos/orca`** (`stablyai/orca`):
  - Multi-agent ADE & Git worktree isolation patterns
  - Coordinator/specialist delegation, diff/terminal UX, and multi-bot side-by-side workflows

### Rules for `.repos/`
- **Read-only reference:** Never edit files inside `.repos/`, and never import code directly from `.repos/`.
- **Critique before copying:** `t3code` and `orca` solve problems for full-featured desktop/mobile products. When discussing designs here, always ask what complexity we can *omit* to keep our orchestrator small and obvious.

## Guiding Principles

1. **Complexity belongs at the adapter boundary:** Normalize harness quirks (Claude SDK, Gemini ACP, approvals, process lifecycle) behind a thin capability interface; keep core orchestration pure and small.
2. **Smallest model that works:** Start from the minimal primitives needed for cross-harness handoff (`delegate_task`, `task_status`, `task_cancel`, approval routing, optional worktrees) before adding event stores, relays, or complex projections.
3. **Discuss before scaffolding:** Use this repo to explore `.repos/t3code` and `.repos/orca`, compare trade-offs, and agree on the exact architecture before writing application code.

## Open Design Questions to Explore

- **Transport & State:** Do we need full event-sourcing + SQLite projections, or is a `Ref` + `PubSub` + append-only JSONL log enough for V1?
- **Delegation Model:** Synchronous blocking `delegate_task` vs. async fan-out + `task_wait`, and how should parent/child context handoffs be formatted?
- **Workspace Isolation:** When should `git worktree` be automatic vs. opt-in?
- **Permissions & Approvals:** How should `read-only` vs. `workspace-write` and interactive tool approvals map cleanly across Claude Code and Gemini CLI (`--acp`)?
- **UI Surface:** Web (`effect/ui/html`), Terminal (`@effect/ui-opentui`), or CLI-first + Web companion?
