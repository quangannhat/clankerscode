import { Effect, Layer, Predicate } from "effect";
import { FetchHttpClient } from "effect/http";
import { BrowserHost } from "effect/ui/html";
import { ControlPlaneCommandsLayer } from "../ControlPlaneLogic.ts";
import { OrchestratorClient } from "../OrchestratorClient.ts";
import { ControlPlaneWeb } from "./ControlPlaneWeb.ts";

const rootEl = document.getElementById("app");
if (Predicate.isNotNull(rootEl)) {
  const clientLayer = OrchestratorClient.layerHttp("").pipe(Layer.provide(FetchHttpClient.layer));
  const appLayer = BrowserHost.mount(ControlPlaneWeb, {}, rootEl).pipe(
    Layer.provide(ControlPlaneCommandsLayer),
    Layer.provide(clientLayer),
  );
  Effect.runFork(Layer.launch(appLayer));
}
