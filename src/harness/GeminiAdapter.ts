import { Layer } from "effect";
import { makeAcpAdapter, spawnAcpCommand, type AcpSpawnFn } from "./AcpAdapter.ts";
import { HarnessAdapter } from "./HarnessAdapter.ts";

export {
  spawnAcpCommand,
  isTrustedAcpToolTitle,
  type AcpProcess,
  type AcpSpawnFn,
} from "./AcpAdapter.ts";

export const spawnAcpProcess: AcpSpawnFn = (cwd) => spawnAcpCommand("agy", ["acp"], cwd);

export const makeGeminiAdapter = (
  spawnFn: AcpSpawnFn = spawnAcpProcess,
): HarnessAdapter["Service"] =>
  makeAcpAdapter({ tag: "Gemini", id: "gemini", command: "agy acp" }, spawnFn);

export const makeGeminiAdapterLayer = (
  spawnFn: AcpSpawnFn = spawnAcpProcess,
): Layer.Layer<HarnessAdapter> => Layer.succeed(HarnessAdapter, makeGeminiAdapter(spawnFn));

export const GeminiAdapterLayer: Layer.Layer<HarnessAdapter> = makeGeminiAdapterLayer();
