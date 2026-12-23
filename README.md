# clankerscode

Bare-minimum workspace for exploring and designing a cross-harness AI coding agent orchestrator (Effect-TS + Effect UI, starting with Claude Code + Google Antigravity `agy acp`).

See [AGENTS.md](./AGENTS.md) for architecture notes, guiding principles, and open design questions.

## Reference Clones (`.repos/`, gitignored)

If `.repos/` is empty on a fresh clone, populate it with:

```bash
mkdir -p .repos
git clone --depth 1 https://github.com/pingdotgg/t3code.git .repos/t3code
git clone --depth 1 https://github.com/stablyai/orca.git .repos/orca
```
