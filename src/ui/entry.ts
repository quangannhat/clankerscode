import { Effect, Layer, Predicate } from "effect";
import { FetchHttpClient } from "effect/http";
import { Router } from "effect/ui";
import { BrowserHost, BrowserRouter } from "effect/ui/html";
import { DashboardApp } from "./DashboardApp.ts";
import { DashboardRoute } from "./routes.ts";

const root = document.getElementById("app");
if (Predicate.isNotNull(root)) {
  BrowserHost.mount(DashboardApp, Router.props(DashboardRoute), root).pipe(
    Layer.provide([BrowserRouter.layer({ routes: DashboardRoute }), FetchHttpClient.layer]),
    Layer.launch,
    Effect.runFork,
  );
}
