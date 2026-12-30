# clankerscode — Architecture & Agent Guide

A small, local automation server for one developer. It takes Jira tickets to green pull requests by driving **T3 Code** threads, and writes recurring work recaps. T3 Code owns the agents, their conversations and their worktrees. This repo owns the steps around them.

## Architecture

```
src/domain/        Schemas shared by server and browser: ticket stages, recap runs, dashboard RPCs
src/config.ts      The config file's schema and layer
src/integrations/  One service per outside tool (acli, az, git, t3, notify-send), all through CommandRunner
src/harness/       HeadlessLlm: one `claude --print` completion, with no thread, session or tools
src/runtime/       Workflow engine and SQLite: Database, WorkflowRuntime, ReadModel
src/workflows/     JiraTicketWorkflow, RecapWorkflow, their schedules, and the actions people take
src/server/        Localhost HTTP: NDJSON RPC at /rpc, proof files, the bundled web app
src/ui/            Effect UI dashboard (Tickets, Recaps)
src/testing/       A fake outside world and helpers to start and stop the app on a real database
```

- **Runtime:** Effect v4 on **Node ≥ 24** (`@effect/platform-node`, native type stripping, SQLite). Bun is only the package manager and script runner; never use `Bun.*` or `bun:*` APIs. Tests run on Node via `vitest` (`bun run test`).
- **UI:** Effect UI (`effect/ui`, `effect/ui/html`), no React.
- **Tooling:** `vite-plus` (`vp fmt`, `vp check`) and `@effect/tsgo`.

### Rules the workflows depend on

1. **The body replays from the top on every resume.** Anything with an effect, including writing the stage to the read model, goes inside an `Activity`. Its stored result is replayed instead of running again.
2. **An activity can run twice.** Only finished activities are stored, so a crash in the middle runs one again. Each outside call must be safe to repeat: `T3ThreadClient.start` finds a thread by title, `openPullRequest` adopts the branch's active PR. A notification or a message to a thread may, rarely, be sent twice.
3. **A failed step never ends a run.** It parks on a `DurableDeferred` until someone retries. A ticket is picked up once, ever.
4. **Renaming or reordering activities, deferreds or clocks breaks runs in flight.** Finish or cancel open runs before deploying such a change.
5. **The engine's tables are the truth for resuming; the read model is only for display.** Actions read it to find which deferred to complete.
6. **One process per database.** Runner storage is in memory. The server takes its port before it starts the runtime, so a second one stops there.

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

Clones for study only (gitignored): `.repos/t3code` (`pingdotgg/t3code`), whose CLI we drive (`apps/server/src/cli/`), and `.repos/orca` (`stablyai/orca`). Never edit files in them and never import from them.

## Guiding Principles

1. **Complexity belongs at the integration boundary.** Each client hides its tool's quirks (acli exiting 0 on a refused transition, Azure builds versus PR statuses) and returns domain types.
2. **Smallest model that works.** T3 Code already has threads, approvals, worktrees and diffs. Link to them instead of rebuilding them.
3. **A partial result never looks complete.** A recap with an unreadable source says so; a PR without CI says no checks ran.
4. **Personal values stay in `local/config.json`** (gitignored), never in code, tests or `config.example.json`.
5. **Tests use the fake world** in `src/testing/world.ts`. Never start a T3 thread, move a Jira ticket, push or open a PR to verify a change.

## Settled Decisions

- **State:** Effect's persisted workflows on SQLite, plus a thin read model. No event store of our own.
- **Agent questions and approvals:** answered in T3 Code. We only show `WaitingOnUser`.
- **Isolation:** always a T3 worktree per ticket, on its own branch.
- **Proof:** the agent ends its last message with a JSON block. `--output-schema` is passed too, but `t3 thread show` doesn't return structured output.
- **CI failures:** a person decides whether to send them to the thread.

## Post-Slice Self-Review

Every implementation slice must end with a fresh read-only review pass (using the `research` subagent) against [.agents/skills/slice-review/SKILL.md](.agents/skills/slice-review/SKILL.md) **after** `bun run fmt && bun run check && bun run typecheck && bun run test` passes and before reporting back to the user. Any valid findings are fixed and re-verified before handoff.
