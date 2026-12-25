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

## OpenCode

Install the OpenCode CLI on the server so `opencode acp` is available on
`PATH`. Configure a model in OpenCode and, if your provider needs credentials,
run `opencode auth login` as the server user. Select **OpenCode** when creating
a bot or one-off chat, or when editing an existing bot or chat. The web UI uses
OpenCode’s current model selection. New sessions use its configured default.
Resumed sessions can retain the last model. RPC clients can also set an explicit target
such as `{ "_tag": "OpenCode", "model": "provider/model" }`.

ClankersCode reuses OpenCode sessions across turns. Plan mode selects OpenCode's
`plan` agent. Approvals apply to permission requests sent by OpenCode, whose
configuration also controls when its tools request permission.
