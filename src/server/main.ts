import * as Path from "node:path";
import { Cause, Effect, Fiber, Layer, Predicate, Schema } from "effect";
import { RoutingAdapterLayer } from "../harness/RoutingAdapter.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { ProjectConfig } from "../orchestrator/schema.ts";
import { OrchestratorStore } from "../orchestrator/Store.ts";
import { makeWebHandler } from "./routes.ts";

const entryPath = new URL("../ui/web/entry.ts", import.meta.url).pathname;
const stylesPath = new URL("../ui/web/styles.css", import.meta.url).pathname;

const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>clankerscode</title>
  <link rel="stylesheet" href="/app.css" />
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/app.js"></script>
</body>
</html>`;

const loadWebAssets = Effect.gen(function* () {
  const buildResult = yield* Effect.tryPromise(() =>
    Bun.build({
      entrypoints: [entryPath],
      target: "browser",
      minify: false,
    }),
  );
  if (!buildResult.success) {
    const details = buildResult.logs.map((log) => log.message).join("\n");
    return yield* Effect.fail(new Error(`Failed to bundle web UI:\n${details}`));
  }
  const bundleOutput = buildResult.outputs[0];
  if (Predicate.isUndefined(bundleOutput)) {
    return yield* Effect.fail(new Error("Failed to bundle web UI: no output produced."));
  }
  const appJs = yield* Effect.tryPromise(() => bundleOutput.text());
  const appCss = yield* Effect.tryPromise(() => Bun.file(stylesPath).text());
  return { appJs, appCss };
});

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

const program = Effect.scoped(
  Effect.gen(function* () {
    const { appJs, appCss } = yield* loadWebAssets;

    const dbPath = process.env.DB_PATH ?? Path.join(process.cwd(), ".data", "clankerscode.sqlite");
    const orchestratorLayer = Orchestrator.layer.pipe(
      Layer.tap((ctx) => seedDefaultProject.pipe(Effect.provide(ctx))),
      Layer.provide(OrchestratorStore.layerSqlite(dbPath)),
      Layer.provide(RoutingAdapterLayer),
    );

    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() => makeWebHandler(orchestratorLayer)),
      ({ dispose }) => Effect.promise(() => dispose().catch(() => undefined)),
    );

    const hostname = process.env.HOST ?? "127.0.0.1";
    const port = Number(process.env.PORT ?? 3000);

    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname,
          port,
          idleTimeout: 0,
          fetch: (req) => {
            const pathname = new URL(req.url).pathname;
            if (req.method === "GET" && pathname === "/") {
              return new Response(indexHtml, {
                headers: { "content-type": "text/html; charset=utf-8" },
              });
            }
            if (req.method === "GET" && pathname === "/app.js") {
              return new Response(appJs, {
                headers: { "content-type": "application/javascript; charset=utf-8" },
              });
            }
            if (req.method === "GET" && pathname === "/app.css") {
              return new Response(appCss, {
                headers: { "content-type": "text/css; charset=utf-8" },
              });
            }
            return handler(req);
          },
        }),
      ),
      (srv) =>
        Effect.sync(() => {
          srv.stop(true);
        }),
    );

    yield* Effect.logInfo(`clankerscode server listening on ${server.url} (sqlite: ${dbPath})`);
    yield* Effect.never;
  }),
);

// Single program edge
const mainFiber = Effect.runFork(
  program.pipe(
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logError(Cause.pretty(cause)).pipe(
            Effect.andThen(
              Effect.sync(() => {
                process.exitCode = 1;
              }),
            ),
          ),
    ),
  ),
);
const shutdown = () => {
  void Effect.runPromise(Fiber.interrupt(mainFiber));
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
