import { Effect, Layer, Predicate } from "effect";
import { FetchHttpClient } from "effect/http";
import { BrowserHost } from "effect/ui/html";
import { DashboardApp } from "./DashboardApp.ts";

const root = document.getElementById("app");
if (Predicate.isNotNull(root)) {
  BrowserHost.mount(DashboardApp, {}, root).pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.launch,
    Effect.runFork,
  );
}
