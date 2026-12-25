---
name: slice-review
description: Post-slice self-review checklist and workflow for clankerscode. Run after every slice passes fmt/check/typecheck/test and before reporting back to the user.
---

# Post-Slice Self-Review

## When to Run
Run this review **after** `bun run fmt && bun run check && bun run typecheck && bun run test` passes on a slice, and **before** reporting the slice as complete to the user.

## How to Run
1. Spawn a fresh read-only `research` subagent (`Role: "Slice Code Reviewer"`) to inspect `git diff` and any new files in `src/` against the checklist below.
2. Fix any valid findings reported by the reviewer.
3. Re-run `bun run fmt && bun run check && bun run typecheck && bun run test` so every check is green after the final edit.

## Review Checklist

1. **Effect v4 idioms (`node_modules/effect/AGENTS.md`):**
   - Use `Predicate` helpers (`Predicate.isNotUndefined`, `Predicate.isString`, `Predicate.isError`, `Predicate.isObject`, etc.) instead of hand-rolled checks (`!== undefined`, `typeof`, `instanceof`).
   - Use `Effect.fn` / `Effect.fnUntraced`, `Scope` / `Effect.acquireRelease`, `Schema.decodeUnknownEffect`, and `Match.tagsExhaustive`.
2. **No anti-patterns:**
   - No conditional object spreads (`...(cond ? { k: v } : {})`); use explicit `.make(...)` branches or direct conditional property assignment on mutable external SDK option objects.
   - No `console.log`, `new AbortController()`, `Effect.runPromise` inside Effect code, or `Schema.*Sync` inside Effect code.
3. **Make illegal states unrepresentable (`AGENTS.md`):**
   - Discriminated unions (`Schema.TaggedStruct` + `Schema.Union`) over optional-field bags.
   - Branded IDs, paired harness+model unions, and consistent schema constraints across sibling fields (e.g., `NonBlankString` for non-empty text fields).
   - Zero `as` casts in `src/` (including tests and scripts where `.make(...)` or `Schema` decoding works; `as unknown as ExternalSdkType` is only acceptable when constructing partial external SDK test fixtures with many unrelated required fields).
4. **Deep modules (`.agents/skills/codebase-design/SKILL.md`):**
   - Small interface, complex logic hidden inside.
   - No defensive runtime checks in adapters for invariants the schema already enforces.
5. **Find opportunities for simplifying things:**
   - Can any indirection, extra file, intermediate state, callback/queue plumbing, or premature abstraction be deleted without losing clarity or safety?
   - Are we building only what this slice needs ("smallest model that works"), or carrying speculative generality for future slices?
   - Can imperative event-listener/callback state machines be replaced with a simpler sequential or pull-based `Stream` / `Effect` flow?
