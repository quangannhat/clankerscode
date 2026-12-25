import { NodeServices } from "@effect/platform-node";
import { Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import type { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { ApiRoutes } from "../server/routes.ts";

/** Fetch-style handler over the real API routes, for in-process tests without a listening server. */
export const makeWebHandler = (orchestratorLayer: Layer.Layer<Orchestrator>) =>
  HttpRouter.toWebHandler(
    ApiRoutes.pipe(
      Layer.provideMerge(orchestratorLayer),
      Layer.provide(HttpServer.layerServices),
      Layer.provide(NodeServices.layer),
    ),
  );
