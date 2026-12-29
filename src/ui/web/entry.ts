import { Effect, Layer, Predicate } from "effect";
import { FetchHttpClient } from "effect/http";
import { Router } from "effect/ui";
import { BrowserHost, BrowserRouter } from "effect/ui/html";
import { ControlPlaneCommandsLayer } from "../ControlPlaneLogic.ts";
import { OrchestratorClient } from "../OrchestratorClient.ts";
import { AppRoute } from "../routes.ts";
import { CreateDialogLayer } from "./CreateDialog.ts";
import { RolesDialogLayer } from "./RolesDialog.ts";
import { UpdateWorkTask } from "./WorkTasks.ts";
import { ControlPlaneWeb } from "./ControlPlaneWeb.ts";
import { ListSlashCommands } from "./Composer.ts";
import { BrowseDirectory } from "./NewProjectForm.ts";
import { JiraPanelLayer } from "./JiraPanel.ts";
import { Clipboard, ClipboardError, RoutinesPageLayer } from "./RoutinesPage.ts";

const BrowserClipboardLayer = Layer.succeed(
  Clipboard,
  Clipboard.of({
    writeText: (text) =>
      Effect.suspend(() => {
        const clipboard = globalThis.navigator?.clipboard;
        if (Predicate.isUndefined(clipboard)) {
          return Effect.fail(
            new ClipboardError({ message: "Clipboard API unavailable in this browser context" }),
          );
        }
        return Effect.tryPromise({
          try: () => clipboard.writeText(text),
          catch: (cause) =>
            new ClipboardError({
              message: Predicate.isError(cause) ? cause.message : String(cause),
            }),
        });
      }),
  }),
);

const rootEl = document.getElementById("app");
if (Predicate.isNotNull(rootEl)) {
  const clientLayer = OrchestratorClient.layerHttp("").pipe(Layer.provide(FetchHttpClient.layer));
  const appLayer = BrowserHost.mount(ControlPlaneWeb, Router.props(AppRoute), rootEl).pipe(
    Layer.provide(
      Layer.mergeAll(
        ControlPlaneCommandsLayer,
        JiraPanelLayer,
        RoutinesPageLayer,
        BrowseDirectory.layer,
        ListSlashCommands.layer,
        CreateDialogLayer,
        RolesDialogLayer,
        UpdateWorkTask.layer,
      ),
    ),
    // Panes scroll on their own, and moving focus would take it from what you clicked.
    Layer.provide(
      BrowserRouter.layer({
        routes: AppRoute,
        scroll: false,
        focus: false,
        announce: false,
        restore: false,
      }),
    ),
    Layer.provide(BrowserClipboardLayer),
    Layer.provide(clientLayer),
  );
  Effect.runFork(Layer.launch(appLayer));
}
