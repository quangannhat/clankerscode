# Clankerscode work board in Blood

This experimental Blood 0.0.24 backend ports work-task creation, dispatch,
progress reports, activity ordering, run settlement, and delegation summaries
from `src/orchestrator/Orchestrator.ts`. Its browser board calls the compiled
Blood engine through a small Node HTTP server.

From `blood-port/`, with Blood 0.0.24, Clang 16 or later, and Node 24 installed:

```sh
mkdir -p .data
blood check
blood lint
blood test
blood build main -o .data/task-board
node web/server.mjs --demo
```

Open `http://127.0.0.1:3000`. Omit `--demo` to start with an empty board on
first launch. By default the server saves tasks in `.data/board.json`.
Set `BOARD_DATA` to use a different file, or pass `--port` to change the
listener port.

Dispatch records an assignment and run ID. Run outcomes are entered manually.
This board uses its own task data and has no connection to the main app's
SQLite database, live harnesses, approvals, or routine scheduler.
