import type { ChildProcessSpawner } from "effect/process";
import { makeAcpAdapter } from "./AcpAdapter.ts";
import { spawnAcpCommand, type AcpHarness, type AcpSpawnFn } from "./acpConnection.ts";
import type { HarnessAdapter } from "./HarnessAdapter.ts";

export const spawnOpenCode = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  cwd: string,
) => spawnAcpCommand(spawner, "opencode", ["acp"], cwd);

export const OPENCODE_ACP: AcpHarness = {
  tag: "OpenCode",
  id: "opencode",
  command: "opencode acp",
};

export const makeOpenCodeAdapter = (spawnFn: AcpSpawnFn): HarnessAdapter["Service"] =>
  makeAcpAdapter(OPENCODE_ACP, spawnFn);
