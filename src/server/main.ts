import { createServer } from "node:http";
import { NodeHttpServer, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Config, Effect, FileSystem, Layer, Path, Predicate, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { rolldown } from "rolldown";
import { HarnessInfo } from "../harness/HarnessInfo.ts";
import { RoutingAdapterLayer } from "../harness/RoutingAdapter.ts";
import { NonBlankString } from "../harness/schema.ts";
import { ORCHESTRATOR_MCP_PATH } from "../mcp/names.ts";
import { Orchestrator, OrchestratorMcpUrl } from "../orchestrator/Orchestrator.ts";
import { ProjectConfig } from "../orchestrator/schema.ts";
import { OrchestratorStore, sqliteDatabase } from "../orchestrator/Store.ts";
import { Routines } from "../routines/Routines.ts";
import { JiraCli } from "./JiraCli.ts";
import { JiraMirror } from "./JiraMirror.ts";
import { ApiRoutes } from "./routes.ts";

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
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const local = (relative: string) =>
    path
      .fromFileUrl(new URL(relative, import.meta.url))
      .pipe(Effect.mapError((cause) => new WebBundleError({ message: cause.message, cause })));
  const entryPath = yield* local("../ui/web/entry.ts");
  const stylesPath = yield* local("../ui/web/styles.css");
  const assetsDir = yield* local("../ui/web/assets/");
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
  const appCss = yield* fs
    .readFileString(stylesPath)
    .pipe(
      Effect.mapError(
        (cause) => new WebBundleError({ message: "Failed to read styles.css", cause }),
      ),
    );
  const assetNames = yield* fs
    .readDirectory(assetsDir)
    .pipe(
      Effect.mapError(
        (cause) => new WebBundleError({ message: "Failed to list web assets", cause }),
      ),
    );
  const svgAssets = yield* Effect.forEach(
    assetNames.filter((name) => name.endsWith(".svg")),
    (name) =>
      fs.readFileString(path.join(assetsDir, name)).pipe(
        Effect.mapError(
          (cause) => new WebBundleError({ message: `Failed to read asset ${name}`, cause }),
        ),
        Effect.map((body) => [name, body] as const),
      ),
  );
  return { appJs: chunk.code, appCss, svgAssets: new Map(svgAssets) };
}).pipe(Effect.scoped);

const AssetParams = Schema.Struct({ name: Schema.String });

const PAGES = ["/", "/new-project", "/usage", "/routines", "/projects/:projectId"] as const;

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
      // The app's pages; `routes.ts` in the UI reads the rest of the URL.
      ...PAGES.map((path) => HttpRouter.add("GET", path, HttpServerResponse.html(indexHtml))),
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
  const path = yield* Path.Path;
  const cwd = process.cwd();
  const baseName = path.basename(cwd) || "workspace";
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

const ServerConfig = Effect.gen(function* () {
  const path = yield* Path.Path;
  return yield* Config.all({
    hostname: Config.String("HOST").pipe(Config.withDefault("127.0.0.1")),
    port: Config.Port("PORT").pipe(Config.withDefault(3000)),
    dbPath: Config.String("DB_PATH").pipe(
      Config.withDefault(path.join(process.cwd(), ".data", "clankerscode.sqlite")),
    ),
  });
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

    // One database for everything that persists.
    const Database = sqliteDatabase(dbPath);
    const HarnessInfoLive = HarnessInfo.layerLive(process.cwd());
    const AdapterLive = RoutingAdapterLayer.pipe(Layer.provide(HarnessInfoLive));
    const OrchestratorLive = Orchestrator.layer.pipe(
      Layer.tap((ctx) =>
        Effect.gen(function* () {
          yield* seedDefaultProject;
          yield* Effect.logInfo(`sqlite: ${dbPath} · bots' MCP endpoint: ${mcpUrl}`);
        }).pipe(Effect.provide(ctx)),
      ),
      Layer.provide(OrchestratorStore.layerSql.pipe(Layer.provide(Database))),
      Layer.provide(AdapterLive),
      Layer.provide(HarnessInfoLive),
      Layer.provide(Layer.succeed(OrchestratorMcpUrl, mcpUrl)),
    );

    const JiraLive = JiraMirror.layer.pipe(Layer.provide(JiraCli.layer), Layer.provide(Database));
    const RoutinesLive = Routines.layer().pipe(Layer.provide(Database), Layer.provide(AdapterLive));

    return HttpRouter.serve(Layer.mergeAll(ApiRoutes, WebUiRoutes)).pipe(
      Layer.provide(RoutinesLive),
      Layer.provide(JiraLive),
      Layer.provide(HarnessInfoLive),
      Layer.provide(OrchestratorLive),
      Layer.provide(
        NodeHttpServer.layer(createServer, {
          host: hostname,
          port,
          // The UI's event stream never ends on its own and reconnects within 2s, so
          // waiting the default 20s for it only stalls `node --watch` restarts.
          gracefulShutdownTimeout: "2 seconds",
        }),
      ),
    );
  }),
);

NodeRuntime.runMain(Layer.launch(ServerLive.pipe(Layer.provide(NodeServices.layer))));
