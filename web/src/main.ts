import "./styles.css";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { BrowserHost } from "effect/ui/html";
import { App, CommandsLayer } from "./App.ts";

const container = document.getElementById("app");
if (!container) throw new Error("Missing #app mount container");

const MainLayer = BrowserHost.mount(App, {}, container).pipe(Layer.provide(CommandsLayer));

Effect.runFork(Layer.launch(MainLayer) as Effect.Effect<never, never, never>);
