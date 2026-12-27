# Clankerscode backend in Blood

This experimental Blood 0.0.24 package ports the work-task rules from
`src/orchestrator/Orchestrator.ts`. It covers creation, dispatch, progress
updates, activity ordering, settlement, and delegation summaries. The caller
supplies IDs and timestamps, and owns project validation, concurrent updates,
persistence, and event delivery.

From this directory, with Blood 0.0.24 and Clang 16 or later installed:

```sh
blood check
blood lint
blood test
```

The TypeScript server still serves the existing web UI. The Blood package has
no server entry point. Connecting it to the app requires preserving the
existing SQLite rows and RPC event formats, and wiring the harness adapters,
approval handling, and routine execution to the new runtime.
