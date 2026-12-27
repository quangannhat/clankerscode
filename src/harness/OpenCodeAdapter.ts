import type { ChildProcessSpawner } from "effect/process";
import { makeAcpAdapter, spawnAcpCommand, type AcpSpawnFn } from "./AcpAdapter.ts";
import type { HarnessAdapter } from "./HarnessAdapter.ts";

export const spawnOpenCode = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  cwd: string,
) => spawnAcpCommand(spawner, "opencode", ["acp"], cwd);

export const makeOpenCodeAdapter = (spawnFn: AcpSpawnFn): HarnessAdapter["Service"] =>
  makeAcpAdapter({ tag: "OpenCode", id: "opencode", command: "opencode acp" }, spawnFn);
