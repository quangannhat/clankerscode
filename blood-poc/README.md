# clankers, in Blood

A proof of concept of a t3code-style control plane written in [Blood](https://blood-lang.org).
Threads belong to a project folder. Each message goes to Claude Code or Antigravity (`agy`),
and you can switch between them inside one thread.

[DECISIONS.md](./DECISIONS.md) records why it is built this way and what was left out.

## Run it

You need Blood 0.0.26, Clang 16 or newer, and `claude` and `agy` on `PATH`, both signed in. On
Windows you also need the Visual Studio C++ build tools. Run these from this folder:

```sh
blood check && blood lint && blood test
mkdir -p .data
blood build -o .data/clankers.exe
./.data/clankers.exe
```

Then open <http://localhost:4141>. Ctrl-C stops the server and any running agents. Threads are
kept in `.data/threads/`, one file each.

"Can edit files" lets an agent change the project folder without asking. "Plan only" uses each
harness's plan mode.

## Where things are

| File            | What it does                                                          |
| --------------- | --------------------------------------------------------------------- |
| `thread.blood`  | The event log, and everything derived from it: status, title, handoff |
| `harness.blood` | Each CLI's flags and output format                                    |
| `runner.blood`  | Stores threads, runs turns, stops them                                |
| `api.blood`     | Routes, and the check that refuses other websites                     |
| `web/`          | The page: plain HTML, CSS and JavaScript                              |
