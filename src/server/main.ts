import * as Fs from "node:fs/promises";
import { createServer } from "node:http";
import * as Path from "node:path";
import { fileURLToPath } from "node:url";
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node";
import { Config, Effect, Layer, Predicate, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { rolldown } from "rolldown";
import { RoutingAdapterLayer } from "../harness/RoutingAdapter.ts";
import { NonBlankString } from "../harness/schema.ts";
import { ORCHESTRATOR_MCP_PATH } from "../mcp/names.ts";
import { Orchestrator, OrchestratorMcpUrl } from "../orchestrator/Orchestrator.ts";
import { ProjectConfig } from "../orchestrator/schema.ts";
import { OrchestratorStore } from "../orchestrator/Store.ts";
import { ApiRoutes } from "./routes.ts";

const entryPath = fileURLToPath(new URL("../ui/web/entry.ts", import.meta.url));
const stylesPath = fileURLToPath(new URL("../ui/web/styles.css", import.meta.url));
const assetsDir = fileURLToPath(new URL("../ui/web/assets/", import.meta.url));

const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>clankerscode</title>
  <link rel="icon" type="image/svg+xml" href="/assets/favicon.svg" />
  <link rel="stylesheet" href="/app.css" />
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/app.js"></script>
</body>
</html>`;

class WebBundleError extends Schema.TaggedError<WebBundleError>()("WebBundleError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** Bundles the browser entry into a single ESM chunk, in memory. */
const loadWebAssets = Effect.gen(function* () {
  const bundle = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => rolldown({ input: entryPath, platform: "browser" }),
      catch: (cause) => new WebBundleError({ message: "Failed to bundle web UI", cause }),
    }),
    (b) => Effect.promise(() => b.close()),
  );
  const { output } = yield* Effect.tryPromise({
    try: () => bundle.generate({ format: "esm", codeSplitting: false }),
    catch: (cause) => new WebBundleError({ message: "Failed to generate web UI bundle", cause }),
  });
  const chunk = output.find((item) => item.type === "chunk");
  if (Predicate.isUndefined(chunk)) {
    return yield* new WebBundleError({ message: "Web UI bundle produced no chunk", cause: null });
  }
  const appCss = yield* Effect.tryPromise({
    try: () => Fs.readFile(stylesPath, "utf8"),
    catch: (cause) => new WebBundleError({ message: "Failed to read styles.css", cause }),
  });
  const assetNames = yield* Effect.tryPromise({
    try: () => Fs.readdir(assetsDir),
    catch: (cause) => new WebBundleError({ message: "Failed to list web assets", cause }),
  });
  const svgAssets = yield* Effect.forEach(
    assetNames.filter((name) => name.endsWith(".svg")),
    (name) =>
      Effect.tryPromise({
        try: () => Fs.readFile(Path.join(assetsDir, name), "utf8"),
        catch: (cause) => new WebBundleError({ message: `Failed to read asset ${name}`, cause }),
      }).pipe(Effect.map((body) => [name, body] as const)),
  );
  return { appJs: chunk.code, appCss, svgAssets: new Map(svgAssets) };
}).pipe(Effect.scoped);

const AssetParams = Schema.Struct({ name: Schema.String });

/** Bundles the browser app once at startup and serves it next to the API. */
const WebUiRoutes = Layer.unwrap(
  Effect.map(loadWebAssets, ({ appJs, appCss, svgAssets }) =>
    Layer.mergeAll(
      HttpRouter.add(
        "GET",
        "/assets/:name",
        Effect.gen(function* () {
          const { name } = yield* HttpRouter.schemaPathParams(AssetParams);
          const body = svgAssets.get(name);
          return Predicate.isUndefined(body)
            ? HttpServerResponse.empty({ status: 404 })
            : HttpServerResponse.text(body, { contentType: "image/svg+xml; charset=utf-8" });
        }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 404 }))),
      ),
      HttpRouter.add("GET", "/", HttpServerResponse.html(indexHtml)),
      HttpRouter.add(
        "GET",
        "/app.js",
        HttpServerResponse.text(appJs, { contentType: "application/javascript; charset=utf-8" }),
      ),
      HttpRouter.add(
        "GET",
        "/app.css",
        HttpServerResponse.text(appCss, { contentType: "text/css; charset=utf-8" }),
      ),
    ),
  ),
);

const seedDefaultProject = Effect.gen(function* () {
  const orch = yield* Orchestrator;
  const cwd = process.cwd();
  const baseName = Path.basename(cwd) || "workspace";
  const id =
    baseName
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, "-")
      .replace(/^-+|-+$/g, "") || "workspace";
  const project = yield* Schema.decodeUnknownEffect(ProjectConfig)({
    id,
    name: baseName,
    cwd,
  }).pipe(Effect.orDie);
  yield* orch.registerProject(project).pipe(Effect.ignore);
});

const ServerConfig = Config.all({
  hostname: Config.String("HOST").pipe(Config.withDefault("127.0.0.1")),
  port: Config.Port("PORT").pipe(Config.withDefault(3000)),
  dbPath: Config.String("DB_PATH").pipe(
    Config.withDefault(Path.join(process.cwd(), ".data", "clankerscode.sqlite")),
  ),
});

/**
 * The URL harness subprocesses on this machine dial to reach `/mcp`. A wildcard
 * bind address is not dialable, so use loopback; bracket IPv6 literals.
 */
const localMcpUrl = (hostname: string, port: number): string => {
  const dialable =
    hostname === "0.0.0.0"
      ? "127.0.0.1"
      : hostname === "::" || hostname === "[::]"
        ? "::1"
        : hostname;
  const host = dialable.includes(":") && !dialable.startsWith("[") ? `[${dialable}]` : dialable;
  return `http://${host}:${port}${ORCHESTRATOR_MCP_PATH}`;
};

const ServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const { hostname, port, dbPath } = yield* ServerConfig;
    const mcpUrl = yield* Schema.decodeUnknownEffect(NonBlankString)(
      localMcpUrl(hostname, port),
    ).pipe(Effect.orDie);

    const OrchestratorLive = Orchestrator.layer.pipe(
      Layer.tap((ctx) =>
        Effect.gen(function* () {
          yield* seedDefaultProject;
          yield* Effect.logInfo(`sqlite: ${dbPath} · bots' MCP endpoint: ${mcpUrl}`);
        }).pipe(Effect.provide(ctx)),
      ),
      Layer.provide(OrchestratorStore.layerSqlite(dbPath)),
      Layer.provide(RoutingAdapterLayer),
      Layer.provide(Layer.succeed(OrchestratorMcpUrl, mcpUrl)),
    );

    return HttpRouter.serve(Layer.mergeAll(ApiRoutes, WebUiRoutes)).pipe(
      Layer.provide(OrchestratorLive),
      Layer.provide(NodeHttpServer.layer(createServer, { host: hostname, port })),
    );
  }),
);

NodeRuntime.runMain(Layer.launch(ServerLive));
