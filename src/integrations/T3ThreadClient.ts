import { Context, Effect, FileSystem, Layer, Option, Path, Predicate, Schema } from "effect";
import { AppConfig } from "../config.ts";
import { NonBlankString } from "../domain/common.ts";
import { Proof, RunId, ThreadId, type ThreadRef } from "../domain/ticket.ts";
import { CommandRunner, decodeOutput, IntegrationError } from "./CommandRunner.ts";

/** What the thread is doing, with T3 Code's run statuses folded into the cases we act on. */
export type ThreadActivity =
  | { readonly _tag: "Busy" }
  | { readonly _tag: "NeedsAnswer" }
  | { readonly _tag: "Stopped"; readonly reason: string }
  | { readonly _tag: "Idle"; readonly runId: RunId };

export interface ThreadMessage {
  readonly role: string;
  readonly runId: RunId | null;
  readonly text: string;
}

export interface ThreadView {
  readonly activity: ThreadActivity;
  readonly branch: string | null;
  readonly url: string | null;
  /** Newest last. */
  readonly messages: ReadonlyArray<ThreadMessage>;
}

const LaunchedThread = Schema.Struct({ threadId: ThreadId });
const ListedThread = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  link: Schema.optionalKey(Schema.NullOr(NonBlankString)),
});
const ShownThread = Schema.Struct({
  thread: Schema.Struct({
    status: Schema.String,
    latestRunId: Schema.NullOr(RunId),
    branch: Schema.NullOr(Schema.String),
    link: Schema.optionalKey(Schema.NullOr(NonBlankString)),
    pendingRequestCount: Schema.Int,
    pendingQuestionRequestIds: Schema.optionalKey(Schema.Array(Schema.String)),
    pendingBackgroundTasks: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  }),
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      runId: Schema.optionalKey(Schema.NullOr(RunId)),
      text: Schema.String,
    }),
  ),
  error: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
type ShownThread = typeof ShownThread.Type;

const decodeLaunched = decodeOutput("t3", LaunchedThread);
const decodeListed = decodeOutput("t3", Schema.Array(ListedThread));
const decodeShown = decodeOutput("t3", ShownThread);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const threadActivity = ({ thread, error }: ShownThread): ThreadActivity => {
  if (thread.pendingRequestCount > 0 || (thread.pendingQuestionRequestIds?.length ?? 0) > 0) {
    return { _tag: "NeedsAnswer" };
  }
  switch (thread.status) {
    case "failed":
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return { _tag: "Stopped", reason: error ?? `The run was ${thread.status}` };
    case "completed":
    case "idle":
      return Predicate.isNull(thread.latestRunId) ||
        (thread.pendingBackgroundTasks?.length ?? 0) > 0
        ? { _tag: "Busy" }
        : { _tag: "Idle", runId: thread.latestRunId };
    default:
      return { _tag: "Busy" };
  }
};

/** Threads in the user's T3 Code, through its CLI. */
export class T3ThreadClient extends Context.Service<
  T3ThreadClient,
  {
    /**
     * Starts a thread in a new worktree. `title` identifies it: when a thread of that title
     * exists (we crashed before saving its id), that thread is returned instead.
     */
    readonly start: (options: {
      readonly projectPath: string;
      readonly baseBranch: string;
      readonly branch: string;
      readonly title: string;
      readonly prompt: string;
    }) => Effect.Effect<ThreadRef, IntegrationError>;
    readonly show: (threadId: ThreadId) => Effect.Effect<ThreadView, IntegrationError>;
    /** Sends a turn that must end with a proof. */
    readonly send: (threadId: ThreadId, message: string) => Effect.Effect<void, IntegrationError>;
  }
>()("clankerscode/integrations/T3ThreadClient") {
  /** `dataDir` holds the proof's JSON Schema, which the CLI reads from a file. */
  static readonly layer = (dataDir: string) =>
    Layer.effect(
      T3ThreadClient,
      Effect.gen(function* () {
        const { t3Command } = yield* AppConfig;
        const runner = yield* CommandRunner;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const proofSchemaPath = path.resolve(dataDir, "proof.schema.json");
        yield* fs.makeDirectory(path.dirname(proofSchemaPath), { recursive: true });
        yield* fs.writeFileString(
          proofSchemaPath,
          yield* encodeJson(Schema.toJsonSchemaDocument(Proof).schema).pipe(Effect.orDie),
        );

        const [command, ...prefix] = t3Command;
        const thread = (args: ReadonlyArray<string>, stdin?: string) => {
          const request = { command, args: [...prefix, "thread", ...args, "--json"] };
          return runner
            .run(
              Predicate.isUndefined(stdin) ? request : { ...request, stdin, timeout: "5 minutes" },
            )
            .pipe(Effect.mapError(({ message }) => new IntegrationError({ tool: "t3", message })));
        };

        const start = Effect.fn("T3ThreadClient.start")(function* (options: {
          readonly projectPath: string;
          readonly baseBranch: string;
          readonly branch: string;
          readonly title: string;
          readonly prompt: string;
        }) {
          const find = thread(["list", "--project", options.projectPath]).pipe(
            Effect.flatMap(decodeListed),
            Effect.map((threads) =>
              Option.fromUndefinedOr(threads.find(({ title }) => title === options.title)),
            ),
          );
          const existing = yield* find;
          if (Option.isSome(existing)) {
            return { threadId: existing.value.threadId, url: existing.value.link ?? null };
          }
          const { threadId } = yield* thread(
            [
              "start",
              options.projectPath,
              "-",
              "--title",
              options.title,
              "--worktree",
              options.baseBranch,
              "--branch",
              options.branch,
              "--output-schema",
              proofSchemaPath,
            ],
            options.prompt,
          ).pipe(Effect.flatMap(decodeLaunched));
          // `start` prints no link. It is a convenience, so failing to read it loses nothing.
          const url = yield* show(threadId).pipe(
            Effect.map((view) => view.url),
            Effect.orElseSucceed(() => null),
          );
          return { threadId, url };
        });

        const show = Effect.fn("T3ThreadClient.show")(function* (threadId: ThreadId) {
          const shown = yield* thread(["show", threadId, "--messages", "10"]).pipe(
            Effect.flatMap(decodeShown),
          );
          return {
            activity: threadActivity(shown),
            branch: shown.thread.branch,
            url: shown.thread.link ?? null,
            messages: shown.messages.map((message) => ({
              role: message.role,
              runId: message.runId ?? null,
              text: message.text,
            })),
          };
        });

        const send = Effect.fn("T3ThreadClient.send")(function* (
          threadId: ThreadId,
          message: string,
        ) {
          yield* thread(["send", threadId, "-", "--output-schema", proofSchemaPath], message);
        });

        return T3ThreadClient.of({ start, show, send });
      }),
    );
}
