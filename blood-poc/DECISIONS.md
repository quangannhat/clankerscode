# Decisions

Made while building the first proof of concept on 29 December 2026. Each entry says what was
chosen, why, and what would make us change it. Add new entries at the end; when one is
overturned, mark it and link to its replacement.

## 1. "Blood" means the programming language

The request said "using blood". `origin/blood` already holds a port of the work-task board to the
Blood language (`anomalyco/blood`), so this proof of concept uses that language.

## 2. A new package beside the Effect app, branched from `main`

`blood-poc/` shares no code with `src/`. It only serves two SVGs from `src/ui/web/assets`.
`origin/blood` was not used as the base: it is behind `main`, and it ports the work board, while
this is about chat threads. Its approach of a Blood program called from a Node server was dropped
too, because Blood's own `http` package can serve the page.

**Revisit if** the proof of concept is accepted. The work board could then move in here.

## 3. Blood 0.0.26, pinned

It was the newest release, and it has a Windows build. The older port pins 0.0.24. Blood is
pre-alpha and breaks between versions, so `package.blood` names the exact one. Windows support is
marked experimental, but checking, testing, building and running all worked.

## 4. A thread is one append-only event log

`.data/threads/<id>.ndjson` is the only record. Status, title, session ids and handoff text are
computed from it, so they can't disagree with it. Events are written to disk before memory.
There is no database and there are no stored projections.

This answers AGENTS.md's "Transport & State" question for this proof of concept only.

**Revisit if** threads get long enough that recomputing on every poll is slow, or we need search.

## 5. Run each CLI once per turn, in its print mode

`claude -p` and `agy -p` both stream JSON lines and can resume a session by id. That is one
process, one pipe and one parser per harness. The main app uses the Claude SDK and ACP, which can
ask for approval in the middle of a turn. This can't.

- Claude reads the prompt from stdin. `agy -p` only takes it as an argument, and Windows limits a
  command line to 32,767 characters. Quotes count double there. So messages stop at 12,000 bytes and
  handoffs at 8,000. Text made almost entirely of quotes could still exceed it, and that turn
  then fails with an error.
- Stopping a turn kills the harness's whole process tree. Killing the server does the same.

**Revisit if** we want approvals or questions during a turn. That means ACP for `agy`, and
stream-JSON input for Claude.

## 6. Two access levels, and never "skip permissions"

A turn is either "Plan only" or "Can edit files". They map to `plan` and `acceptEdits` in Claude,
and `plan` and `accept-edits` in `agy`. Anything beyond that, such as most shell commands, is up
to the user's own CLI settings, and is refused if it would need a prompt. Plan is the default.

## 7. Handoff is switching the agent inside a thread

Each harness keeps its own session. When you switch, the next prompt starts with what that harness
missed since its last finished turn. A turn that failed or was stopped is included too, because its
harness may not have saved it, so an agent can see part of a stopped turn twice. That gives cross-harness handoff without
`delegate_task`, MCP or child threads.

The transcript is cut to its last 8,000 bytes, so a long handoff loses its beginning.

**Revisit if** agents should hand work to each other without the user.

## 8. The page polls

It asks for new events every 0.4 seconds while something runs, and every 2 seconds otherwise. The
event index is the cursor, so a reload or dropped connection needs no special handling. Server-sent
events would need Blood's streaming server setup for little visible gain on localhost.

**Revisit if** the text looks jerky, or the server is no longer on the same machine.

## 9. Plain HTML, CSS and JavaScript for the page

Blood can compile a browser UI to WebAssembly (`ui.web`), but that adds a second build and an even
less settled library. The clankers look comes from the main app's colours, logo and mascot. Claude
is orange and Gemini is teal, after the two heads in the logo.

## 10. Local only, with no login

The server listens on 127.0.0.1. It also refuses requests whose `Host` isn't localhost or whose
`Origin` is another site. Without that, any page open in the browser could start agents. This is
stricter than the main app's rule in `src/server/localOnly.ts`, which also allows IP addresses and a
configured host name.

## 11. Up to four turns at once

Four workers take turns from a queue. A fifth prompt waits, and shows as running while it does.
Stopping it takes effect at once.

## Left out

Approvals and questions during a turn, git worktrees, diffs, a terminal, images, deleting or
renaming threads, OpenCode, usage and cost, Jira, roles and routines. The main app has several of
these. None was needed to show that Blood can run the core loop.

Two agents working in the same folder can overwrite each other's edits, because there are no
worktrees.
