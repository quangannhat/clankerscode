# clankerscode

A local automation server for one developer:

- **Tickets:** finds Jira tickets, starts a T3 Code thread for each in its own worktree, collects the agent's proof, opens an Azure DevOps PR, and watches CI. You get a desktop notification when the PR opens and another when CI passes or fails.
- **Recaps:** writes the Friday and monthly recaps from Jira, PRs and commits as TSV rows to paste into Excel.

Runs are stored in SQLite. Stop or kill the server at any point and it carries on when it starts again.

## Setup

You need Node 24 or newer, Bun (to install packages), and these tools, signed in: `acli`, `az` with the `azure-devops` extension, `git`, `t3` (T3 Code's CLI) and `claude`. Desktop notifications use `notify-send`.

```bash
bun install
mkdir -p local && cp config.example.json local/config.json   # then edit it
bun run start                                                 # http://127.0.0.1:3000
```

In `local/config.json`:

| Setting                | Meaning                                                                                                                                                           |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3Command`            | How to run the T3 CLI. It must be the same version as the T3 Code app, or it refuses to open the app's database.                                                  |
| `tickets.jql`          | **Every match is picked up without asking**: assigned to you, moved to in progress, and given an agent. Keep it opt-in, for example with a label.                 |
| `tickets.repositories` | One entry per Jira project: the local clone (also the T3 project folder), base branch, branch prefix and Azure repository. Tickets of other projects are skipped. |
| `tickets.maxActive`    | A scan starts no more agents while this many are working.                                                                                                         |
| `recaps`               | Names for the sheet's columns, your Azure email and git author, and the folder that holds your clones.                                                            |

Cron times are in the machine's time zone. `PORT`, `DATA_DIR` (default `.data`) and `CONFIG_FILE` can be set in the environment.

## Good to know

- **Cancel** stops tracking a ticket for good. The T3 thread, branch and PR stay as they are.
- A recap missed while the computer was off runs at the next start if it is at most four days late. Missed Jira scans older than a day are dropped.
- The server listens on 127.0.0.1 only and has no login.

## Development

`bun run fmt && bun run check && bun run typecheck && bun run test`. See [AGENTS.md](./AGENTS.md) for the architecture and the rules workflows must follow.
