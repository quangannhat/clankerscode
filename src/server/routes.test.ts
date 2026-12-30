import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { NodeHttpServer } from "@effect/platform-node";
import { Effect, Layer, Option, Stream } from "effect";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { describe, expect, it } from "vitest";
import type { Dashboard } from "../domain/dashboard.ts";
import { useTestApp } from "../testing/app.ts";
import { idleThread, issueKey, proof } from "../testing/world.ts";
import { DashboardClient } from "../ui/DashboardClient.ts";
import { ApiRoutes } from "./routes.ts";

const app = useTestApp();

const port = Effect.map(HttpServer.HttpServer, ({ address }) =>
  "port" in address ? address.port : 0,
);
const Protocol = Layer.unwrap(
  Effect.map(port, (to) => RpcClient.layerProtocolHttp({ url: `http://127.0.0.1:${to}/rpc` })),
).pipe(Layer.provide([RpcSerialization.layerNdjson, FetchHttpClient.layer]));

/** Serves the real API on a free port and talks to it with the dashboard's own client. */
const serve = <A, E>(
  effect: Effect.Effect<A, E, DashboardClient | HttpServer.HttpServer>,
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        DashboardClient.layerRpc.pipe(
          Layer.provide(Protocol),
          Layer.provideMerge(HttpRouter.serve(ApiRoutes)),
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provide(app.layer()),
        ),
      ),
    ),
  );

interface Reply {
  readonly status: number | undefined;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

/** Plain HTTP, because `fetch` would not let a test choose the Host header. */
const request = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  Effect.flatMap(port, (to) =>
    Effect.promise(
      () =>
        new Promise<Reply>((resolve, reject) => {
          http
            .request({ host: "127.0.0.1", port: to, path, method, headers }, (response) => {
              let body = "";
              response.on("data", (chunk) => (body += String(chunk)));
              response.on("end", () =>
                resolve({ status: response.statusCode, headers: response.headers, body }),
              );
            })
            .on("error", reject)
            .end();
        }),
    ),
  );

const waitFor = (condition: (dashboard: Dashboard) => boolean) =>
  Effect.flatMap(DashboardClient, ({ watch }) =>
    watch.pipe(Stream.filter(condition), Stream.runHead, Effect.map(Option.getOrThrow)),
  ).pipe(Effect.timeout("10 seconds"));

describe("API", () => {
  it("streams the dashboard while an action takes effect", async () => {
    const dashboard = await serve(
      Effect.gen(function* () {
        const { act } = yield* DashboardClient;
        const before = yield* waitFor(() => true);
        expect(before.tickets).toEqual([]);
        yield* act({ _tag: "ScanTickets" });
        return yield* waitFor(({ tickets }) => tickets[0]?.stage._tag === "AgentWorking");
      }),
    );
    expect(dashboard).toMatchObject({
      lastScan: { _tag: "ScanCompleted", started: ["EMS-7"] },
      tickets: [{ issueKey: "EMS-7", stage: { thread: { url: "https://t3.test/thread-1" } } }],
    });
  });

  it("sends back why an action was refused", async () => {
    const error = await serve(
      Effect.flatMap(DashboardClient, ({ act }) =>
        Effect.flip(act({ _tag: "CancelTicket", issueKey })),
      ),
    );
    expect(error).toMatchObject({ _tag: "ActionRejected", message: "EMS-7 has no run" });
  });

  it("pauses a schedule and cancels a ticket", async () => {
    await serve(
      Effect.gen(function* () {
        const { act } = yield* DashboardClient;
        yield* act({ _tag: "SetPaused", scheduleId: "ticket-scan", paused: true });
        yield* waitFor(({ ticketScan }) => ticketScan.state._tag === "Paused");
        yield* act({ _tag: "StartTicket", issueKey });
        yield* act({ _tag: "CancelTicket", issueKey });
        yield* waitFor(({ tickets }) => tickets[0]?.stage._tag === "Cancelled");
      }),
    );
  });

  it("answers only pages it served itself", async () => {
    const statuses = await serve(
      Effect.gen(function* () {
        const own = `127.0.0.1:${yield* port}`;
        return {
          ownOrigin: (yield* request("/none", { host: own, origin: `http://${own}` })).status,
          otherSite: (yield* request("/none", { host: own, origin: "https://evil.test" })).status,
          rebound: (yield* request("/none", { host: "evil.test" })).status,
          rpc: (yield* request("/rpc", { host: own, origin: "https://evil.test" }, "POST")).status,
        };
      }),
    );
    expect(statuses).toEqual({ ownOrigin: 404, otherSite: 403, rebound: 403, rpc: 403 });
  });

  it("serves the files a proof lists, sandboxed, and nothing else", async () => {
    mkdirSync(app.file("proof"));
    const file = app.file("proof/after.html");
    writeFileSync(file, "<script>1</script>");
    app.world.thread = idleThread("run-1", {
      ...proof,
      artifacts: [
        { kind: "replay", path: file, description: "" },
        { kind: "log", path: app.file("gone.log"), description: "" },
      ],
    });
    const [found, missing, unlisted, unknown, odd] = await serve(
      Effect.gen(function* () {
        const { act } = yield* DashboardClient;
        yield* act({ _tag: "StartTicket", issueKey });
        yield* waitFor(({ tickets }) => tickets[0]?.stage._tag === "CiRunning");
        return yield* Effect.all([
          request("/proof/EMS-7/0"),
          request("/proof/EMS-7/1"),
          request("/proof/EMS-7/2"),
          request("/proof/EMS-8/0"),
          request("/proof/EMS-7/..%2F0"),
        ]);
      }),
    );
    expect(found).toMatchObject({ status: 200, body: "<script>1</script>" });
    expect(found.headers["content-security-policy"]).toBe("sandbox");
    expect([missing, unlisted, unknown, odd].map(({ status }) => status)).toEqual([
      404, 404, 404, 404,
    ]);
  });
});
