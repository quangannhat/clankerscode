import { Context, Effect, Layer } from "effect";
import { AppConfig } from "../config.ts";
import { CommandRunner } from "./CommandRunner.ts";

export interface Notification {
  readonly title: string;
  readonly body: string;
}

/** Notification daemons read the body as markup. */
const escapeMarkup = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Tells the user something happened. Never fails: the log always has the message. */
export class Notifier extends Context.Service<
  Notifier,
  { readonly notify: (notification: Notification) => Effect.Effect<void> }
>()("clankerscode/integrations/Notifier") {
  static readonly layer = Layer.effect(
    Notifier,
    Effect.gen(function* () {
      const { desktopNotifications } = yield* AppConfig;
      const runner = yield* CommandRunner;
      const notify = Effect.fn("Notifier.notify")(function* ({ title, body }: Notification) {
        yield* Effect.logInfo(`${title}\n${body}`);
        if (!desktopNotifications) return;
        yield* runner
          .run({
            command: "notify-send",
            args: ["--app-name=clankerscode", "--", title, escapeMarkup(body)],
            timeout: "10 seconds",
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning(`Desktop notification failed: ${error.message}`),
            ),
          );
      });
      return Notifier.of({ notify });
    }),
  );
}
