import { Effect, FileSystem, Layer, Path, Predicate, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { rolldown } from "rolldown";

const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>clankerscode</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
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
const failed = (message: string) => (cause: unknown) => new WebBundleError({ message, cause });

const loadAssets = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const uiDir = yield* path.fromFileUrl(new URL("../ui/", import.meta.url));
  const bundle = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => rolldown({ input: path.join(uiDir, "entry.ts"), platform: "browser" }),
      catch: failed("Failed to bundle the web UI"),
    }),
    (open) => Effect.promise(() => open.close()),
  );
  const { output } = yield* Effect.tryPromise({
    try: () => bundle.generate({ format: "esm", codeSplitting: false }),
    catch: failed("Failed to generate the web UI bundle"),
  });
  const chunk = output.find((item) => item.type === "chunk");
  if (Predicate.isUndefined(chunk)) {
    return yield* new WebBundleError({ message: "The web UI bundle is empty", cause: null });
  }
  return {
    script: chunk.code,
    styles: yield* fs.readFileString(path.join(uiDir, "styles.css")),
    favicon: yield* fs.readFileString(path.join(uiDir, "assets/favicon.svg")),
  };
}).pipe(Effect.scoped);

/** Bundles the browser app once, at startup, and serves it from memory. */
export const WebUiRoutes = Layer.unwrap(
  Effect.map(loadAssets, ({ script, styles, favicon }) => {
    const asset = (route: `/${string}`, body: string, type: string) =>
      HttpRouter.add(
        "GET",
        route,
        HttpServerResponse.text(body, { contentType: `${type}; charset=utf-8` }),
      );
    return Layer.mergeAll(
      asset("/", indexHtml, "text/html"),
      asset("/pipeline", indexHtml, "text/html"),
      asset("/notifications", indexHtml, "text/html"),
      asset("/recaps", indexHtml, "text/html"),
      asset("/app.js", script, "application/javascript"),
      asset("/app.css", styles, "text/css"),
      asset("/favicon.svg", favicon, "image/svg+xml"),
    );
  }),
);
