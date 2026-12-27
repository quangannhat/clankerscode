import { Effect, Layer } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { makeAcpAdapter, spawnAcpCommand, type AcpSpawnFn } from "./AcpAdapter.ts";
import { HarnessAdapter } from "./HarnessAdapter.ts";

export {
  spawnAcpCommand,
  isTrustedAcpToolTitle,
  type AcpProcess,
  type AcpSpawnFn,
} from "./AcpAdapter.ts";

export const spawnAcpProcess = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  cwd: string,
) => spawnAcpCommand(spawner, "agy", ["acp"], cwd);

/** Build a `HarnessAdapter` backed by the Antigravity `agy acp` JSON-RPC CLI. */
export const makeGeminiAdapter = (spawnFn: AcpSpawnFn): HarnessAdapter["Service"] =>
  makeAcpAdapter({ tag: "Gemini", id: "gemini", command: "agy acp" }, spawnFn);

export const makeGeminiAdapterLayer = (spawnFn: AcpSpawnFn): Layer.Layer<HarnessAdapter> =>
  Layer.succeed(HarnessAdapter, makeGeminiAdapter(spawnFn));

export const GeminiAdapterLayer: Layer.Layer<
  HarnessAdapter,
  never,
  ChildProcessSpawner.ChildProcessSpawner
> = Layer.effect(
  HarnessAdapter,
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    makeGeminiAdapter((cwd) => spawnAcpProcess(spawner, cwd)),
  ),
);
