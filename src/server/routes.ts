import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { OrchestratorMcpRoute } from "../mcp/OrchestratorMcp.ts";
import { OrchestratorRpcs } from "../rpc/OrchestratorRpc.ts";
import { OrchestratorRpcHandlersLayer } from "../rpc/OrchestratorRpcHandlers.ts";
import { LocalOnly } from "./localOnly.ts";

const HealthRoute = HttpRouter.add(
  "GET",
  "/health",
  HttpServerResponse.json({ ok: true }).pipe(Effect.orDie),
);

/** The control plane's only API: EffectRPC (`/rpc`), used by the UI and any other client. */
export const OrchestratorRpcRoute = RpcServer.layer(OrchestratorRpcs).pipe(
  Layer.provide(RpcServer.layerProtocolHttp({ path: "/rpc" })),
  Layer.provide(OrchestratorRpcHandlersLayer),
  Layer.provide(RpcSerialization.layerNdjson),
);

/** Every API surface: `/health`, EffectRPC (`/rpc`) and the bots' MCP endpoint (`/mcp`). */
export const ApiRoutes = Layer.mergeAll(
  LocalOnly,
  HealthRoute,
  OrchestratorRpcRoute,
  OrchestratorMcpRoute,
);
