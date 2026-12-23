# Architectural Decisions (`feat/bots-demo`)

This file logs the deliberate engineering decisions made for the web-first Orca-style Bots Sidebar + Chat demo so you can trace and revisit any of them later.

## 1. Web-First Surface (Vite + Effect UI, Zero React)

- **Decision:** Build the demo as a browser app (`web/`) using Effect UI (`effect/ui` + `effect/ui/html`) instead of Electron or React.
- **Why:** Fast iteration, zero Electron packaging overhead, and keeps the entire stack (server + UI) inside Effect v4.
- **Reversible:** All state and execution live on the server (`src/server/`). You can wrap `web/` in Electron/Tauri or add a terminal UI (`@effect/ui-opentui`) later without touching the runtime.

## 2. Stripped-Down View (Bots Sidebar + Chat Only)

- **Decision:** Omit Orca's code editor, diff viewer, and git worktree/PR panes. Keep only the slim left icon rail, the **Bots** sidebar (search, `+` create bot, colored avatar + provider badge, role/preview, live status), and the **Chat** canvas.
- **Why:** Matches your request to focus on long-running, role-based bot sessions first.

## 3. Long-Running Bot Sessions per Harness

- **Claude Code (`src/server/adapters/claude.ts`):** Uses `@anthropic-ai/claude-agent-sdk` `query()` with `resume: bot.sessionId` (captured on `system` `init`). Every message to a bot continues its persistent Claude session, with the bot's `role` / `systemPrompt` and `permissionMode` applied.
- **Gemini / Antigravity (`src/server/adapters/gemini.ts`):** Spawns `agy acp` over newline-delimited JSON-RPC 2.0 stdio and keeps one persistent `sessionId` alive per bot (`initialize` → `session/new` once, then `session/prompt` per turn, `session/cancel` on stop). Prepends the bot's `role` / `systemPrompt` on the first turn of a fresh ACP session.
- **Why:** Uses your existing local `claude` and `agy` logins ("bring your own subscription") with zero vendor API keys.

## 4. State & Persistence (`Ref` + `PubSub` + `.clankers/bots.json`)

- **Decision:** Store live bot state in an Effect `Ref<Map<string, BotRecord>>`, broadcast live deltas/snapshots over an Effect `PubSub<BotWireEvent>`, manage running turns in a `FiberMap<string>`, and persist bot configs + chat history to `.clankers/bots.json` (gitignored).
- **Why:** Dramatically simpler than `t3code`'s SQLite event-sourcing + outbox + projections while still surviving server restarts and supporting live streaming across tabs.
- **Upgrade path:** Easy to swap `.clankers/bots.json` for SQLite later if transcripts grow large.

## 5. Transport (REST + SSE instead of WebSocket RPC)

- **Decision:** Expose simple JSON REST endpoints (`/api/bots/*`) for commands and `/api/events` (Server-Sent Events) for live state snapshots and token deltas.
- **Why:** Native `EventSource` + `fetch` require zero RPC client boilerplate in the browser and auto-reconnect out of the box.

## 6. Interactive Tool Approvals (`canUseTool` / `session/request_permission`)

- **Decision:** Both adapters bridge tool permission requests into `ApprovalRequest` cards rendered inline in the chat feed, backed by an Effect `Deferred` on the server until you click **Allow** or **Deny**.
- **Why:** Lets bots run in `"plan"` (read-only) or `"default"` (ask before edits/shell) safely without hanging headless child processes.

## 7. Seeded Starter Bots (Zero Tokens on Boot)

- **Decision:** On first launch (when `.clankers/bots.json` does not exist), seed 4 idle starter bots (`Triage Bot`, `Review Bot`, `Architect Bot`, `Docs Bot`) across Claude and Gemini.
- **Why:** Gives an immediately populated Orca-like sidebar without spawning any CLI processes or spending tokens until you actually send a message.

## 8. Conversation Import & Export (`src/server/conversationIO.ts`)

- **Decision:** Support importing local Claude Code sessions (via `listSessions` / `getSessionMessages` in `@anthropic-ai/claude-agent-sdk`) either as a resumable Claude bot (`sessionId` preserved) or converted into a Gemini (`agy acp`) bot using a portable context handoff prompt, plus portable `.clankers.json` bundles and `.md` transcript exports (and `claude --resume <sessionId>` CLI handoff).
- **Why:** Lets you move existing Claude Code threads into `clankerscode`, switch harnesses mid-conversation, or export back to raw CLI/Markdown without vendor lock-in.

## 9. Manager's Office Room, Project Grouping & Custom SVG Avatars (`web/src/avatars.ts`, `web/src/App.ts`)

- **Decision:** Group bots by `project` (both in the sidebar and as Office Room pods), replace OS emojis with 8 custom inline SVG character portraits (`duck_ceo`, `octo_dev`, `fox_arch`, `owl_docs`, `tin_clanker`, `bat_ops`, `cat_qa`, `frog_intern`), and make the default view a **Manager's Office Room** floor plan where each bot sits at a workstation showing live status (`idle`, `running`, `waiting_approval`, `error`) with a slide-over 1-on-1 chat drawer.
- **Why:** Gives you a visual "manager's eye" overview of every employee across projects without relying on OS emoji font rendering, while keeping 1-on-1 task assignment one click away.

### 10. 3D Manager's Office via Three.js + Effect UI `Mount.makeStream`

- **Decision:** Render the default Manager's Office view as an interactive 3D WebGL scene (`web/src/office3d.ts`) using `three` (`OrbitControls`, raycasted desk/bot clicking, procedural 3D characters per avatar, project floor pods, and live status animations) mounted into Effect UI via `Mount.makeStream`, alongside a `3D | 2D` HUD toggle.
- **Why:** `Mount.makeStream` keeps the UI strictly in Effect UI (zero React) while giving the 3D scene a scoped lifecycle (`Effect.acquireRelease` + `Effect.forkScoped`), reactive updates from `model.bots`, and direct click-to-message emission into `Msg.SelectBot`.
