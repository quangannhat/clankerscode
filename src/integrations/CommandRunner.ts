import { Context, type Duration, Effect, Layer, Predicate, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** An outside tool failed, with the message a person needs to act on it. */
export class IntegrationError extends Schema.TaggedError<IntegrationError>()("IntegrationError", {
  tool: Schema.String,
  message: Schema.String,
}) {}

export interface CommandRequest {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly stdin?: string;
  readonly timeout?: Duration.Input;
}

const MAX_ERROR_CHARS = 2000;

/** Azure CLI prints `WARNING:` lines and acli nags about updates; neither is the error. */
const errorText = (stderr: string, stdout: string): string => {
  const clean = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("WARNING:") && !line.includes("outdated version"))
      .join("\n")
      .trim();
  return (clean(stderr) || clean(stdout)).slice(-MAX_ERROR_CHARS);
};

/** Runs a program without a shell and returns its stdout. A non-zero exit is a failure. */
export class CommandRunner extends Context.Service<
  CommandRunner,
  { readonly run: (request: CommandRequest) => Effect.Effect<string, IntegrationError> }
>()("clankerscode/integrations/CommandRunner") {
  static readonly layer = Layer.effect(
    CommandRunner,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
        stream.pipe(Stream.decodeText(), Stream.mkString);

      const run = Effect.fn("CommandRunner.run")(function* (request: CommandRequest) {
        const tool = request.command;
        const timeout = request.timeout ?? "1 minute";
        const [stdout, stderr, exitCode] = yield* Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(tool, request.args, {
              cwd: request.cwd,
              // Without input, stdin is closed so no tool can sit on a prompt.
              stdin: Predicate.isUndefined(request.stdin)
                ? "ignore"
                : Stream.make(request.stdin).pipe(Stream.encodeText),
              forceKillAfter: "3 seconds",
            }),
          );
          return yield* Effect.all(
            [collect(handle.stdout), collect(handle.stderr), handle.exitCode],
            { concurrency: "unbounded" },
          );
        }).pipe(
          Effect.scoped,
          Effect.mapError(
            (cause) => new IntegrationError({ tool, message: `Couldn't run: ${cause.message}` }),
          ),
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () =>
              Effect.fail(new IntegrationError({ tool, message: "Took too long and was stopped" })),
          }),
        );
        if (exitCode !== 0) {
          return yield* new IntegrationError({
            tool,
            message: errorText(stderr, stdout) || `Exited with code ${exitCode}`,
          });
        }
        return stdout;
      });

      return CommandRunner.of({ run });
    }),
  );

  static readonly layerTest = (
    run: (request: CommandRequest) => Effect.Effect<string, IntegrationError>,
  ) => Layer.succeed(CommandRunner, { run });
}

/** Decodes a tool's JSON output, blaming the tool when its shape is not the one we read. */
export const decodeOutput = <S extends Schema.Constraint>(tool: string, schema: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
  return (stdout: string) =>
    decode(stdout).pipe(
      Effect.mapError(
        (cause) => new IntegrationError({ tool, message: `Unexpected output: ${cause.message}` }),
      ),
    );
};
