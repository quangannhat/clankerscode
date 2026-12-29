import { NodeServices } from "@effect/platform-node";
import { Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HarnessInfo } from "../harness/HarnessInfo.ts";
import type { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { ApiRoutes } from "../server/routes.ts";
import { fakeJiraMirror, makeFakeJiraState } from "./fakeJira.ts";
import { fakeRoutines } from "./fakeRoutines.ts";

/** Fetch-style handler over the real API routes, for in-process tests without a listening server. */
export const makeWebHandler = (
  orchestratorLayer: Layer.Layer<Orchestrator>,
  harnessInfoLayer: Layer.Layer<HarnessInfo> = HarnessInfo.layerTest(),
) =>
  HttpRouter.toWebHandler(
    ApiRoutes.pipe(
      Layer.provide(fakeRoutines()),
      Layer.provide(fakeJiraMirror(makeFakeJiraState())),
      Layer.provide(harnessInfoLayer),
      Layer.provideMerge(orchestratorLayer),
      Layer.provide(HttpServer.layerServices),
      Layer.provide(NodeServices.layer),
    ),
  );
