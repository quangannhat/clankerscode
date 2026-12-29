import {
  Data,
  Effect,
  Fiber,
  Option,
  Predicate,
  Queue,
  Ref,
  Schema,
  Scope,
  Stream,
  type Cause,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type * as PlatformError from "effect/PlatformError";
import { failTurnOf, messageOf, startupFailed, type FailTurn } from "./failures.ts";
import type { HarnessError } from "./schema.ts";

/** Minimal process seam for an ACP newline-delimited JSON-RPC transport. */
export interface AcpProcess {
  readonly lines: Stream.Stream<string, unknown>;
  readonly send: (message: Record<string, unknown>) => Effect.Effect<void>;
  readonly getStderr?: Effect.Effect<string>;
}

export type AcpSpawnFn = (cwd: string) => Effect.Effect<AcpProcess, unknown, Scope.Scope>;

export type AcpHarness =
  | { readonly tag: "Gemini"; readonly id: "gemini"; readonly command: "agy acp" }
  | { readonly tag: "OpenCode"; readonly id: "opencode"; readonly command: "opencode acp" };

const MAX_STDERR_BYTES = 8192;

const JsonRpcId = Schema.Union([Schema.Number, Schema.String]);
type JsonRpcId = typeof JsonRpcId.Type;

const Params = Schema.Record(Schema.String, Schema.Unknown);
type Params = typeof Params.Type;

const RawFrame = Schema.Struct({
  id: Schema.optionalKey(JsonRpcId),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Params),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.optionalKey(Schema.Number),
      message: Schema.optionalKey(Schema.String),
    }),
  ),
});

export type JsonRpcFrame = Data.TaggedEnum<{
  Request: { readonly id: JsonRpcId; readonly method: string; readonly params: Params };
  Notification: { readonly method: string; readonly params: Params };
  ErrorResponse: { readonly id: JsonRpcId; readonly message: string | undefined };
  SuccessResponse: { readonly id: JsonRpcId; readonly result: unknown };
  Unknown: {};
}>;
const JsonRpcFrame = Data.taggedEnum<JsonRpcFrame>();

const decodeRawFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(RawFrame));
const encodeMessage = Schema.encodeUnknownEffect(Schema.fromJsonString(Params));

const classifyFrame = ({
  id,
  method,
  params = {},
  result,
  error,
}: typeof RawFrame.Type): JsonRpcFrame => {
  if (Predicate.isNotUndefined(method)) {
    return Predicate.isNotUndefined(id)
      ? JsonRpcFrame.Request({ id, method, params })
      : JsonRpcFrame.Notification({ method, params });
  }
  if (Predicate.isUndefined(id)) return JsonRpcFrame.Unknown();
  return Predicate.isNotUndefined(error)
    ? JsonRpcFrame.ErrorResponse({ id, message: error.message })
    : JsonRpcFrame.SuccessResponse({ id, result });
};

export const spawnAcpCommand = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
): Effect.Effect<AcpProcess, PlatformError.PlatformError, Scope.Scope> =>
  Effect.gen(function* () {
    const handle = yield* spawner.spawn(
      ChildProcess.make(command, [...args], {
        cwd,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        // Signal only the agent, so background processes it started outlive the turn.
        detached: false,
        // Without this, closing waits forever on an agent that ignores SIGTERM.
        forceKillAfter: "3 seconds",
      }),
    );

    const stderrRef = yield* Ref.make("");
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Ref.update(stderrRef, (prev) => (prev + chunk).slice(-MAX_STDERR_BYTES)),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );

    const stdinQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    yield* Effect.acquireRelease(
      Stream.fromQueue(stdinQueue).pipe(Stream.run(handle.stdin), Effect.ignore, Effect.forkDetach),
      (writerFiber) =>
        Queue.end(stdinQueue).pipe(
          Effect.andThen(Fiber.await(writerFiber).pipe(Effect.timeoutOption("250 millis"))),
          Effect.andThen(Fiber.interrupt(writerFiber)),
        ),
    );

    const encoder = new TextEncoder();
    return {
      lines: handle.stdout.pipe(Stream.decodeText(), Stream.splitLines),
      send: (message) =>
        encodeMessage(message).pipe(
          Effect.flatMap((line) => Queue.offer(stdinQueue, encoder.encode(`${line}\n`))),
          Effect.ignore,
        ),
      getStderr: Ref.get(stderrRef).pipe(Effect.map((s) => s.trim())),
    };
  });

const Capability = Schema.optionalKey(Schema.Unknown);
const decodeCapabilities = Schema.decodeUnknownOption(
  Schema.Struct({
    agentCapabilities: Schema.Struct({
      loadSession: Schema.optionalKey(Schema.Boolean),
      sessionCapabilities: Schema.optionalKey(
        Schema.Struct({ resume: Capability, fork: Capability, delete: Capability }),
      ),
    }),
  }),
);

const isAdvertised = (capability: unknown): boolean =>
  Predicate.isNotNullish(capability) && capability !== false;

/** How `agy` says it can append a role to its own system prompt. */
const advertisesSystemPrompt = Schema.is(
  Schema.Struct({
    agentCapabilities: Schema.Struct({
      _meta: Schema.Struct({
        antigravity: Schema.Struct({
          systemPrompt: Schema.Struct({ append: Schema.Literal(true) }),
        }),
      }),
    }),
  }),
);

export interface AcpConnection {
  readonly harness: AcpHarness;
  readonly failTurn: FailTurn;
  readonly can: Readonly<
    Record<"load" | "resume" | "fork" | "delete" | "takeSystemPrompt", boolean>
  >;
  /** What the agent sends that no `request` has read yet. */
  readonly frames: Queue.Dequeue<JsonRpcFrame, HarnessError | Cause.Done>;
  /** Sends a request without waiting, and returns its id. */
  readonly start: (method: string, params: Params) => Effect.Effect<number>;
  /** Sends a request and waits for its answer, showing `onFrame` everything read meanwhile. */
  readonly request: (
    method: string,
    params: Params,
    onFrame?: (frame: JsonRpcFrame) => void,
  ) => Effect.Effect<unknown, HarnessError>;
  readonly notify: (method: string, params: Params) => Effect.Effect<void>;
  /** Answers a request the agent made. */
  readonly reply: (
    id: JsonRpcId,
    answer: { readonly result: unknown } | { readonly error: unknown },
  ) => Effect.Effect<void>;
  /** Fails because the agent's output ended, adding what it wrote to stderr. */
  readonly failEnded: (message: string) => Effect.Effect<never, HarnessError>;
}

/** Starts the agent for the surrounding scope and completes the ACP `initialize` handshake. */
export const connectAcp = Effect.fnUntraced(function* (
  harness: AcpHarness,
  spawnFn: AcpSpawnFn,
  cwd: string,
): Effect.fn.Return<AcpConnection, HarnessError, Scope.Scope> {
  const failTurn = failTurnOf(harness.id);
  const failStartup = startupFailed(harness.id, harness.command);
  const proc = yield* Effect.try({ try: () => spawnFn(cwd), catch: failStartup }).pipe(
    Effect.flatMap(Effect.mapError(failStartup)),
  );

  const frames = yield* proc.lines.pipe(
    Stream.mapError((cause) => failTurn(messageOf(cause))),
    Stream.map((line) => line.trim()),
    Stream.filter((line) => line.length > 0),
    Stream.mapEffect((line) =>
      decodeRawFrame(line).pipe(
        Effect.mapBoth({
          onFailure: (err) => failTurn(`Invalid ACP JSON-RPC frame: ${String(err)}`),
          onSuccess: classifyFrame,
        }),
      ),
    ),
    Stream.toQueue({ capacity: "unbounded" }),
  );

  const failEnded = (message: string) =>
    Effect.flatMap(proc.getStderr ?? Effect.succeed(""), (stderr) =>
      Effect.fail(failTurn(stderr.length > 0 ? `${message} (stderr: ${stderr})` : message)),
    );

  let lastId = 0;
  const start = (method: string, params: Params) =>
    Effect.suspend(() => {
      const id = ++lastId;
      return Effect.as(proc.send({ jsonrpc: "2.0", id, method, params }), id);
    });

  const request = Effect.fnUntraced(function* (
    method: string,
    params: Params,
    onFrame?: (frame: JsonRpcFrame) => void,
  ): Effect.fn.Return<unknown, HarnessError> {
    const id = yield* start(method, params);
    while (true) {
      const frame = yield* Queue.take(frames).pipe(
        Effect.catchTag("Done", () =>
          failEnded(`ACP stream ended before response for request ${id}`),
        ),
      );
      onFrame?.(frame);
      if (frame._tag === "SuccessResponse" && frame.id === id) return frame.result;
      if (frame._tag === "ErrorResponse" && frame.id === id) {
        return yield* failTurn(frame.message ?? `ACP request ${id} failed`);
      }
    }
  });

  const initialized = yield* request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { elicitation: { form: {} } },
  });
  const capabilities = Option.getOrUndefined(decodeCapabilities(initialized))?.agentCapabilities;
  const session = capabilities?.sessionCapabilities;

  return {
    harness,
    failTurn,
    can: {
      load: capabilities?.loadSession === true,
      resume: isAdvertised(session?.resume),
      fork: isAdvertised(session?.fork),
      delete: isAdvertised(session?.delete),
      takeSystemPrompt: advertisesSystemPrompt(initialized),
    },
    frames,
    start,
    request,
    notify: (method, params) => proc.send({ jsonrpc: "2.0", method, params }),
    reply: (id, answer) => proc.send({ jsonrpc: "2.0", id, ...answer }),
    failEnded,
  };
});
