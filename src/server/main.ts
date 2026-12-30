import { createServer } from "node:http";
import { NodeHttpServer, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Config, Effect, Layer, Path } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { AppConfig } from "../config.ts";
import { HeadlessLlm } from "../harness/HeadlessLlm.ts";
import { AzureDevOpsClient } from "../integrations/AzureDevOpsClient.ts";
import { CommandRunner } from "../integrations/CommandRunner.ts";
import { GitClient } from "../integrations/GitClient.ts";
import { JiraClient } from "../integrations/JiraClient.ts";
import { Notifier } from "../integrations/Notifier.ts";
import { T3ThreadClient } from "../integrations/T3ThreadClient.ts";
import { databaseLayer } from "../runtime/Database.ts";
import { ReadModel } from "../runtime/ReadModel.ts";
import { workflowRuntimeLayer } from "../runtime/WorkflowRuntime.ts";
import { JiraTicketWorkflowLayer } from "../workflows/JiraTicketWorkflow.ts";
import { RecapWorkflowLayer } from "../workflows/RecapWorkflow.ts";
import { SchedulesLayer } from "../workflows/Schedules.ts";
import { Tickets } from "../workflows/Tickets.ts";
import { Workbench } from "../workflows/Workbench.ts";
import { ApiRoutes } from "./routes.ts";
import { WebUiRoutes } from "./webUi.ts";

const Server = Layer.unwrap(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { port, dataDir, configFile } = yield* Config.all({
      port: Config.Port("PORT").pipe(Config.withDefault(3000)),
      dataDir: Config.String("DATA_DIR").pipe(Config.withDefault(".data")),
      configFile: Config.String("CONFIG_FILE").pipe(Config.withDefault("local/config.json")),
    });

    const Http = NodeHttpServer.layer(createServer, {
      host: "127.0.0.1",
      port,
      // The dashboard's stream never ends by itself, so waiting longer only delays a restart.
      gracefulShutdownTimeout: "2 seconds",
    });
    const Integrations = Layer.mergeAll(
      JiraClient.layer,
      AzureDevOpsClient.layer,
      GitClient.layer,
      T3ThreadClient.layer(dataDir),
      Notifier.layer,
      HeadlessLlm.layerClaude,
    ).pipe(Layer.provide(CommandRunner.layer), Layer.provideMerge(AppConfig.layerFile(configFile)));
    const Storage = ReadModel.layer.pipe(
      Layer.provideMerge(databaseLayer(path.join(dataDir, "workflows.sqlite"))),
    );
    // Holding the port first is what keeps a second process off this database.
    const Runtime = Layer.unwrap(Effect.as(HttpServer.HttpServer, workflowRuntimeLayer()));
    const Workflows = Layer.mergeAll(
      JiraTicketWorkflowLayer,
      RecapWorkflowLayer,
      SchedulesLayer,
      Workbench.layer,
    ).pipe(Layer.provideMerge(Tickets.layer));

    return HttpRouter.serve(Layer.mergeAll(ApiRoutes, WebUiRoutes)).pipe(
      Layer.provide(Workflows),
      Layer.provide(Runtime),
      Layer.provide(Storage),
      Layer.provide(Integrations),
      Layer.provide(Http),
    );
  }),
);

NodeRuntime.runMain(Layer.launch(Server.pipe(Layer.provide(NodeServices.layer))));
