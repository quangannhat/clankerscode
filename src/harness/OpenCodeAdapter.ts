import { makeAcpAdapter, spawnAcpCommand, type AcpSpawnFn } from "./AcpAdapter.ts";
import type { HarnessAdapter } from "./HarnessAdapter.ts";

const spawnOpenCode: AcpSpawnFn = (cwd) => spawnAcpCommand("opencode", ["acp"], cwd);

export const makeOpenCodeAdapter = (
  spawnFn: AcpSpawnFn = spawnOpenCode,
): HarnessAdapter["Service"] =>
  makeAcpAdapter({ tag: "OpenCode", id: "opencode", command: "opencode acp" }, spawnFn);
