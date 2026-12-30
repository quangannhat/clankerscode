import { Context, Effect, FileSystem, Layer, Schema } from "effect";
import { CommandRunner, decodeOutput, IntegrationError } from "../integrations/CommandRunner.ts";

const ClaudeResult = Schema.Struct({ is_error: Schema.Boolean, result: Schema.String });
const decodeResult = decodeOutput("claude", ClaudeResult);

/** One text-in, text-out completion that leaves no thread, session or tool use behind. */
export class HeadlessLlm extends Context.Service<
  HeadlessLlm,
  {
    readonly complete: (request: {
      readonly model: string;
      readonly instructions: string;
      readonly input: string;
    }) => Effect.Effect<string, IntegrationError>;
  }
>()("clankerscode/harness/HeadlessLlm") {
  /** Uses the user's Claude Code subscription through `claude --print`. */
  static readonly layerClaude = Layer.effect(
    HeadlessLlm,
    Effect.gen(function* () {
      const runner = yield* CommandRunner;
      const fs = yield* FileSystem.FileSystem;
      const complete = Effect.fn("HeadlessLlm.complete")(function* (request: {
        readonly model: string;
        readonly instructions: string;
        readonly input: string;
      }) {
        // An empty folder, so no project instructions reach the prompt.
        const cwd = yield* fs
          .makeTempDirectoryScoped({ prefix: "clankerscode-llm-" })
          .pipe(
            Effect.mapError(
              (cause) => new IntegrationError({ tool: "claude", message: cause.message }),
            ),
          );
        const { is_error, result } = yield* runner
          .run({
            command: "claude",
            args: [
              "--print",
              "--output-format",
              "json",
              "--model",
              request.model,
              "--system-prompt",
              request.instructions,
              "--safe-mode",
              "--tools",
              "",
              "--no-session-persistence",
            ],
            cwd,
            stdin: request.input,
            timeout: "10 minutes",
          })
          .pipe(Effect.flatMap(decodeResult));
        return is_error ? yield* new IntegrationError({ tool: "claude", message: result }) : result;
      }, Effect.scoped);
      return HeadlessLlm.of({ complete });
    }),
  );
}
