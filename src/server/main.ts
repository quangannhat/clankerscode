import { Effect, Layer } from "effect";
import { RoutingAdapterLayer } from "../harness/RoutingAdapter.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { makeWebHandler } from "./routes.ts";

const orchestratorLayer = Orchestrator.layer.pipe(Layer.provide(RoutingAdapterLayer));
const { handler, dispose } = makeWebHandler(orchestratorLayer);

const port = Number(process.env.PORT ?? 3000);
const server = Bun.serve({
  port,
  fetch: (req) => handler(req),
});

void Effect.runPromise(Effect.logInfo(`clankerscode server listening on ${server.url}`));

process.on("SIGINT", () => {
  void dispose().then(() => server.stop(true));
});
process.on("SIGTERM", () => {
  void dispose().then(() => server.stop(true));
});
