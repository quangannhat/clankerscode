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

### 11. Global `minimum`/`office` Modes, First-Class Task Review Queue & Cross-Harness Delegation

- **Decision:** Add a global `appMode` (`"minimum"` vs `"office"`, persisted in `localStorage`, defaulting to `"minimum"`) so 3D/WebGL is completely unmounted in `minimum` mode, alongside a first-class `TaskRecord` store (`src/server/BotManager.ts`, `src/server/delegation.ts`) and a **Review Queue & Tasks** UI (`IN` tab). Orchestrator bots receive a compact worker roster and can emit fenced ` ```delegate ` JSON blocks to fan out parallel tasks to Claude or Gemini bots, landing finished results directly in `needs_review` until the manager marks them `done`.
- **Why:** Keeps the orchestrator's own context window lean while giving the manager one inbox to track parallel work and review outcomes without scrolling through chat transcripts, and keeps day-to-day usage lightweight when 3D isn't needed.

### 12. Bypass Permissions Everywhere

- **Decision:** Run Claude (`permissionMode: "bypassPermissions"`, `allowDangerouslySkipPermissions: true`, auto-allow `canUseTool`) and Gemini (`agy acp` auto-selecting `allow_once` on `session/request_permission`) without interactive permission prompts, and remove the permission mode selector from the Web UI.
- **Why:** Parallel delegated bots should execute autonomously without stalling on approval gates.

### 13. Jira Task Source Adapter via `acli` CLI (`src/server/adapters/jira.ts`)

- **Decision:** Integrate Jira via a CLI-backed `JiraAdapter` wrapping `acli` (`acli jira auth status` and `acli jira workitem search --json`) rather than storing Atlassian API tokens or OAuth secrets in `clankerscode`, and support importing Jira issues as `queued` tasks (`autoRun: false`) that can be started on demand.
- **Why:** Reuses the user's existing `acli` OAuth session with zero credential duplication, converts Jira's ADF descriptions into clean text/Markdown, and keeps the adapter boundary replaceable for future task sources (Linear, GitHub Issues).

### 14. Bot-Centric 3D HQ Props & Personality Desks (`web/src/office3d.ts`)

- **Decision:** Enrich `CLANKERS HQ` with bot-focused studio props (night skyline loft windows, blinking Claude/Gemini server rack, steaming espresso & donut bar, chill nook with beanbags and rubber duck, hanging industrial pendant lamps, Employee-of-the-Month wall plaques, harness-colored desk trims, role-specific desk clutter, and a tactile click bounce) rather than task-board 3D clutter.
- **Why:** Keeps task management in the Review Queue (`IN`) while giving the 3D office warmth, personality, and visual cues tied directly to the bots.

### 15. Keyboard-Centric Vim Navigation & Statusline (`web/src/keyboard.ts`, `web/src/App.ts`)

- **Decision:** Add a global `keyboardStream()` Effect `Subscription` implementing modal Vim keybindings (`NORMAL`, `INSERT`, and `PENDING_G` for `gg`/`gi`/`gc`/`go` chords), a Neovim-style bottom statusline, and a `?` keybinding reference modal.
- **Why:** Lets keyboard-centric users navigate tasks/bots (`j`/`k`/`gg`/`G`), switch views (`gi`/`gc`/`go`), toggle global mode (`m`), mark tasks done (`x`), focus search (`/`), and jump straight into chat (`i` → `Escape`) without touching the mouse.

### 16. Whip-Cracking Boss Manager in 3D Office (`web/src/office3d.ts`)

- **Decision:** Add a standing suit-and-tie boss character (`BOSS_NAME = "TrungDo"`, gold-bordered nameplate) on a red dais in the 3D office holding a coiled whip. He wanders continuously around the office perimeter (random waypoint loop with pauses and a walking bob), and every ~3.5–7.5s while any bot is `running` he stops, turns to a random running bot, winds up, cracks a red whip lash arc onto their desk (`BỐP!` impact sprite), and shouts a Vietnamese scold bubble (`NHANH LÊN!`, `TĂNG TỐC ĐI!`, …) above himself while the whipped bot yelps a pain bubble (`ĐAU QUÁ!`, `Á ĐAU!`, …); the scolded bot jolts and types with visibly faster/trembling arm animation for ~3.4s. Clicking the boss, his nameplate, or his dais triggers an immediate whip strike (or an air crack + shout if no bot is running). The boss name defaults to `TrungDo` and can be edited live from the **Boss** input in the Office HUD (persisted in `localStorage` under `clankerscode.bossName`).
- **Why:** Adds playful manager pressure and legibility to the 3D office without affecting real orchestration state, and keeps scold timers/effects outside the rebuilt `worldGroup` so they survive high-frequency SSE re-syncs during streaming.
