import { Context, Effect, Layer, Schedule, Stream } from "effect";
import { RpcClient, type RpcClientError, RpcSerialization } from "effect/rpc";
import { Query } from "effect/ui";
import { type ActionRejected, type Dashboard, DashboardRpcs } from "../domain/dashboard.ts";
import type { DashboardAction } from "../domain/dashboard.ts";

/** The server, as the dashboard sees it. */
export class DashboardClient extends Context.Service<
  DashboardClient,
  {
    /** Never ends: it reconnects, keeping the last state on screen meanwhile. */
    readonly watch: Stream.Stream<Dashboard>;
    readonly act: (
      action: DashboardAction,
    ) => Effect.Effect<void, ActionRejected | RpcClientError.RpcClientError>;
  }
>()("clankerscode/ui/DashboardClient") {
  static readonly layerRpc = Layer.effect(
    DashboardClient,
    Effect.map(RpcClient.make(DashboardRpcs), (rpc) =>
      DashboardClient.of({
        watch: rpc.Watch().pipe(
          // A server that stops may end the stream cleanly, which is a lost connection too.
          Stream.concat(Stream.fail("closed" as const)),
          Stream.tapError(() => Query.reconnecting),
          Stream.retry(Schedule.spaced("2 seconds")),
          Stream.orDie,
        ),
        act: (action) => rpc.Act({ action }),
      }),
    ),
  );

  static readonly layerHttp = this.layerRpc.pipe(
    Layer.provide(RpcClient.layerProtocolHttp({ url: "/rpc" })),
    Layer.provide(RpcSerialization.layerNdjson),
  );
}
