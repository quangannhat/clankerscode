import { Context, Effect, Layer, Option, Predicate, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Query, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { describeCron, formatTimeUntil } from "../../routines/describeCron.ts";
import {
  RoutineId,
  RoutineListResult,
  RoutineRun,
  RoutineRunId,
  type RoutineSummary,
} from "../../routines/schema.ts";
import { callServer, liveFeed, toCompletion } from "../OrchestratorClient.ts";
import { Button, formatDurationMs, formatTimestamp, pathText, TabBar } from "./parts.ts";

export class ListRoutines extends Query.Service<ListRoutines>()("clankerscode/ui/ListRoutines", {
  success: RoutineListResult,
  error: Schema.String,
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(callServer((client) => client.ListRoutines()));
}

export class ListRoutineRuns extends Query.Service<ListRoutineRuns>()(
  "clankerscode/ui/ListRoutineRuns",
  {
    args: { routineId: RoutineId },
    success: Schema.Array(RoutineRun),
    error: Schema.String,
    staleTime: 0,
  },
) {
  static readonly layer = this.toLayer(callServer((client, args) => client.ListRoutineRuns(args)));
}

const invalidates = () => [ListRoutines, ListRoutineRuns];

export class RefreshRoutines extends Command.Service<RefreshRoutines>()(
  "clankerscode/ui/RefreshRoutines",
  { invalidates },
) {
  static readonly layer = this.toLayer(() => Effect.void);
}

export class RunRoutine extends Command.Service<RunRoutine>()("clankerscode/ui/RunRoutine", {
  args: { routineId: RoutineId },
  success: RoutineRun,
  error: Schema.String,
  invalidates,
}) {
  static readonly layer = this.toLayer(
    callServer((client, args) => toCompletion(client.RunRoutine(args))),
  );
}

export class SetRoutinePaused extends Command.Service<SetRoutinePaused>()(
  "clankerscode/ui/SetRoutinePaused",
  {
    args: { routineId: RoutineId, paused: Schema.Boolean },
    success: Schema.Void,
    error: Schema.String,
    invalidates,
  },
) {
  static readonly layer = this.toLayer(
    callServer((client, args) => toCompletion(client.SetRoutinePaused(args))),
  );
}

export class ClipboardError extends Schema.TaggedError<ClipboardError>()("ClipboardError", {
  message: Schema.String,
}) {}

/** Host-provided clipboard seam (browser provides `navigator.clipboard`, tests/TUI provide their own). */
export class Clipboard extends Context.Service<
  Clipboard,
  { readonly writeText: (text: string) => Effect.Effect<void, ClipboardError> }
>()("clankerscode/ui/Clipboard") {}

export class CopyText extends Command.Service<CopyText>()("clankerscode/ui/CopyText", {
  args: { text: Schema.String },
  success: Schema.Void,
  error: ClipboardError,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Clipboard,
      (clipboard) =>
        ({ text }) =>
          clipboard.writeText(text),
    ),
  );
}

export const RoutinesPageLayer = Layer.mergeAll(
  ListRoutines.layer,
  ListRoutineRuns.layer,
  RefreshRoutines.layer,
  RunRoutine.layer,
  SetRoutinePaused.layer,
  CopyText.layer,
);

const OutputTab = Schema.Literals(["output", "raw"]);

export const RoutinesPageMessage = UiSchema.TaggedEnum({
  PickedRoutine: { routineId: RoutineId },
  PickedRun: { runId: RoutineRunId },
  PickedTab: { tab: OutputTab },
  ClickedRefresh: {},
  /** A routine ran or changed on the server. */
  ChangedOnServer: {},
  Loaded: {},
  ClickedRun: { routineId: RoutineId },
  Ran: { run: RoutineRun },
  ClickedPause: { routineId: RoutineId, paused: Schema.Boolean },
  Paused: {},
  ClickedCopy: { runId: RoutineRunId, text: Schema.String },
  Copied: { runId: RoutineRunId },
  Failed: { message: Schema.String },
});

export const RoutinesPageEvents = UiSchema.TaggedEnum({
  Selected: { routineId: RoutineId },
  /** For the banner every page shares; null clears it. */
  Reported: { error: Schema.NullOr(Schema.String) },
});

const failed = (message: string) => RoutinesPageMessage.Failed({ message });
const cleared = RoutinesPageEvents.Reported({ error: null });

const settled = (result: AsyncResult.AsyncResult<unknown, string>) =>
  result.waiting
    ? undefined
    : Option.match(AsyncResult.error(result), {
        onNone: () => RoutinesPageMessage.Loaded(),
        onSome: failed,
      });

/** The picked routine while it exists, else the first. */
const shownRoutine = (
  list: AsyncResult.AsyncResult<RoutineListResult, string>,
  selected: RoutineId | null,
): RoutineSummary | undefined => {
  const routines = Option.match(AsyncResult.value(list), {
    onNone: () => [],
    onSome: (l) => l.routines,
  });
  return routines.find((r) => r.id === selected) ?? routines[0];
};

const badgeOf = (run: RoutineRun | null, paused: boolean) => {
  if (paused) return { label: "Paused", cls: "badge badge-muted" };
  if (Predicate.isNull(run)) return { label: "Idle", cls: "badge badge-muted" };
  const cls = { Running: "badge badge-info", Done: "badge badge-ok", Failed: "badge badge-danger" };
  return { label: run.state._tag, cls: cls[run.state._tag] };
};

/** What a run left behind: its output, or what it read when the raw tab is open. */
const textOf = ({ state }: RoutineRun, tab: typeof OutputTab.Type): string | undefined => {
  if (state._tag === "Running") return undefined;
  if (state._tag === "Failed") return state.error;
  return tab === "raw" ? (state.rawInput ?? state.output) : state.output;
};

/** Scheduled routines: the list, and the runs of the one picked. */
export const RoutinesPage = Html.component({
  name: "RoutinesPage",
  props: Schema.Struct({
    selected: Schema.NullOr(RoutineId),
    error: Schema.NullOr(Schema.String),
  }),
  model: Schema.Struct({
    /** Null until runs load; the latest then, and it stays put when newer ones start. */
    runId: Schema.NullOr(RoutineRunId),
    tab: OutputTab,
    copied: Schema.NullOr(RoutineRunId),
  }),
  message: RoutinesPageMessage,
  events: RoutinesPageEvents,
  queries: {
    list: { query: ListRoutines, args: () => ({}), onChange: settled },
    runs: {
      query: ListRoutineRuns,
      dropPrevious: true,
      args: ({ props, queries }) => {
        const routine = shownRoutine(queries.list, props.selected);
        return routine && { routineId: routine.id };
      },
      onChange: settled,
    },
  },
}).make({
  init: () => ({ runId: null, tab: "output", copied: null }),
  subscriptions: () => [
    Subscription.make(
      "routines-changed",
      liveFeed((client) => client.RoutinesChanged()).pipe(
        Stream.map(() => RoutinesPageMessage.ChangedOnServer()),
      ),
    ),
  ],
  update: {
    PickedRoutine: ($, { routineId }) =>
      $.set({ runId: null, tab: "output", copied: null }).emit(
        RoutinesPageEvents.Selected({ routineId }),
      ),
    PickedRun: (_, { runId }) => ({ runId, tab: "output", copied: null }),
    PickedTab: ($, { tab }) => $.evolve({ tab, copied: null }),
    ClickedRefresh: ($) => $.emit(cleared).run(RefreshRoutines.make()),
    ChangedOnServer: ($) => $.run(RefreshRoutines.make()),
    // Holds on to what's shown, so a new run or routine doesn't replace it.
    Loaded: ($) => {
      const shown = shownRoutine($.queries.list, $.props.selected);
      const runs = Option.getOrElse(AsyncResult.value($.queries.runs), () => []);
      const { runId } = $.model;
      const next = $.evolve({
        runId: runs.some((r) => r.id === runId) ? runId : (runs[0]?.id ?? runId),
      });
      return Predicate.isUndefined(shown) || shown.id === $.props.selected
        ? next
        : next.emit(RoutinesPageEvents.Selected({ routineId: shown.id }));
    },
    ClickedRun: ($, { routineId }) =>
      $.evolve({ copied: null })
        .emit(cleared)
        .run(
          RunRoutine.make({ routineId }).pipe(
            Command.match({
              onSuccess: (run) => RoutinesPageMessage.Ran({ run }),
              onFailure: failed,
            }),
          ),
        ),
    Ran: ($, { run }) => $.evolve({ runId: run.id }).emit(cleared),
    ClickedPause: ($, args) =>
      $.emit(cleared).run(
        SetRoutinePaused.make({ routineId: args.routineId, paused: args.paused }).pipe(
          Command.match({ onSuccess: () => RoutinesPageMessage.Paused(), onFailure: failed }),
        ),
      ),
    Paused: ($) => $.emit(cleared),
    ClickedCopy: ($, { runId, text }) =>
      $.emit(cleared).run(
        CopyText.make({ text }).pipe(
          Command.match({
            onSuccess: () => RoutinesPageMessage.Copied({ runId }),
            onFailure: ({ message }) => failed(message),
          }),
        ),
      ),
    Copied: ($, { runId }) => $.evolve({ copied: runId }),
    Failed: ($, { message }) => $.emit(RoutinesPageEvents.Reported({ error: message })),
  },
  view: (h, model) => {
    const { list } = h.queries;
    const { routinesDir, routines, loadErrors } = Option.getOrElse(AsyncResult.value(list), () => ({
      routinesDir: "",
      routines: [],
      loadErrors: [],
    }));
    const shown = shownRoutine(list, h.props.selected);

    const row = (routine: RoutineSummary) => {
      const badge = badgeOf(routine.latestRun, routine.paused);
      return Button(h)
        .key(routine.id)
        .attr("aria-pressed", routine.id === shown?.id ? "true" : "false")
        .class("stack gap-3 bot-item", routine.id === shown?.id && "bot-item-active")
        .on("click", RoutinesPageMessage.PickedRoutine({ routineId: routine.id }))
        .children(
          h.div
            .class("split gap-6")
            .children(
              h.span.class("clip bot-name").children(routine.name),
              h.span.class(badge.cls).children(badge.label),
            ),
          h.div.class("mono muted text-xs routine-schedule-lines").children(
            h.span.class("chip").attr("title", routine.cron).children(describeCron(routine.cron)),
            !routine.paused &&
              Predicate.isNotNull(routine.nextRunAt) &&
              h.span
                .class("routine-next-line")
                .attr("title", formatTimestamp(routine.nextRunAt))
                .children(`Next ${formatTimeUntil(routine.nextRunAt)}`),
          ),
        );
    };

    const sidebar = h.aside
      .attr("aria-label", "Routines")
      .class("sidebar")
      .children(
        h.div.class("stack project-pane").children(
          h.header.class("stack gap-2 project-head").children(
            h.div.class("split gap-8").children(
              h.h2.class("project-title").children("Routines"),
              Button(h)
                .class("btn btn-sm")
                .disabled(list.waiting)
                .on("click", RoutinesPageMessage.ClickedRefresh())
                .children(list.waiting ? "Loading…" : "Refresh"),
            ),
            routinesDir.length > 0 &&
              h.span
                .class("project-path")
                .attr("title", routinesDir)
                .children(pathText(routinesDir)),
          ),
          h.div.class("stack gap-10 sidebar-list").children(
            loadErrors.map((err) =>
              h.div
                .key(err.filePath)
                .class("routine-load-error")
                .children(
                  h.strong.children(err.filePath.split("/").at(-1) ?? err.filePath),
                  h.p.children(err.message),
                ),
            ),
            routines.length === 0 &&
              loadErrors.length === 0 &&
              h.p
                .class("project-empty")
                .children("No routines yet. Add *.ts files in local/routines/."),
            routines.map(row),
          ),
        ),
      );

    const page = () => h.section.attr("aria-label", "Routines").class("stack task-view");
    const banner =
      Predicate.isNotNull(h.props.error) &&
      h.p.attr("role", "alert").class("error-banner").children(h.props.error);

    if (Predicate.isUndefined(shown)) {
      return h.div
        .class("contents")
        .children(
          sidebar,
          page().children(
            h.header
              .class("chat-header")
              .children(
                h.div
                  .class("split wrap gap-10")
                  .children(h.strong.class("chat-title").children("Routines")),
              ),
            banner,
            h.div
              .class("stack gap-12 empty-chat routine-empty")
              .children(
                h.img.class("mascot").attrs({ src: "/assets/clanker-mascot.svg", alt: "" }),
                h.p.children(
                  "Drop gitignored Effect-TS routines into local/routines/*.ts (exporting defineRoutine). Run `bun run generate-cron` to export OS crontab entries.",
                ),
              ),
          ),
        );
    }

    const runs = Option.getOrElse(AsyncResult.value(h.queries.runs), () => []);
    const run = runs.find((r) => r.id === model.runId) ?? runs[0] ?? shown.latestRun;
    const isRunning = h.isRunning(RunRoutine) || shown.latestRun?.state._tag === "Running";

    const runPanel = (run: RoutineRun) => {
      const { state } = run;
      const text = textOf(run, model.tab);
      const badge = badgeOf(run, false);
      const hasRawInput = state._tag === "Done" && (state.rawInput ?? "").length > 0;
      return h.div.class("stack gap-10").children(
        h.div.class("split wrap gap-8").children(
          TabBar(h, {
            key: "output",
            value: model.tab,
            tabs: hasRawInput
              ? [
                  ["output", "Output"],
                  ["raw", "Raw input"],
                ]
              : [["output", "Output"]],
            onSelect: (tab) => RoutinesPageMessage.PickedTab({ tab }),
          }),
          h.div.class("row wrap gap-8").children(
            h.span.class(badge.cls).children(badge.label),
            h.span.class("chip").children(run.trigger),
            h.span.class("flush muted").children(formatTimestamp(state.startedAt)),
            state._tag !== "Running" &&
              h.span
                .class("flush muted")
                .children(formatDurationMs(state.startedAt, state.finishedAt)),
            Predicate.isNotUndefined(text) &&
              Button(h)
                .class("btn btn-sm")
                .disabled(h.isRunning(CopyText))
                .on("click", RoutinesPageMessage.ClickedCopy({ runId: run.id, text }))
                .children(model.copied === run.id ? "Copied ✓" : "Copy"),
          ),
        ),
        h.pre
          .class("routine-output", state._tag === "Failed" && "routine-output-error")
          .children(text ?? "Routine is currently running…"),
      );
    };

    return h.div.class("contents").children(
      sidebar,
      page().children(
        h.header.class("chat-header").children(
          h.div.class("split wrap gap-10").children(
            h.div
              .class("stack gap-4")
              .children(
                h.strong.class("chat-title").children(shown.name),
                h.div
                  .class("routine-schedule-lines")
                  .children(
                    h.span
                      .class("chip")
                      .attr("title", shown.cron)
                      .children(describeCron(shown.cron)),
                    shown.paused
                      ? h.span.class("badge badge-muted").children("Paused")
                      : Predicate.isNotNull(shown.nextRunAt) &&
                          h.span
                            .class("flush muted routine-next-line")
                            .children(
                              `Next: ${formatTimeUntil(shown.nextRunAt)} (${formatTimestamp(shown.nextRunAt)})`,
                            ),
                  ),
              ),
            h.div.class("row wrap gap-8").children(
              Button(h)
                .class("btn btn-sm btn-primary")
                .disabled(isRunning)
                .on("click", RoutinesPageMessage.ClickedRun({ routineId: shown.id }))
                .children(isRunning ? "Running…" : "Run now"),
              Button(h)
                .class("btn btn-sm")
                .disabled(h.isRunning(SetRoutinePaused))
                .on(
                  "click",
                  RoutinesPageMessage.ClickedPause({ routineId: shown.id, paused: !shown.paused }),
                )
                .children(shown.paused ? "Resume" : "Pause"),
            ),
          ),
        ),
        banner,
        h.div.class("stack gap-16 routine-body").children(
          h.div
            .class("stack gap-4")
            .children(
              shown.description && h.p.class("routine-desc").children(shown.description),
              h.span
                .class("flush muted routine-file")
                .attr("title", shown.filePath)
                .children(shown.filePath),
            ),
          Predicate.isNull(run)
            ? h.div
                .class("stack gap-12 empty-chat")
                .children(h.p.children("No runs yet. Click Run now to test this routine."))
            : runPanel(run),
          runs.length > 1 &&
            h.div.class("stack gap-8").children(
              h.h3.class("routine-history-title").children("Recent runs"),
              h.div.class("wrap gap-6").children(
                runs.map((r) => {
                  const badge = badgeOf(r, false);
                  return Button(h)
                    .key(r.id)
                    .class(
                      "gap-6 routine-history-pill",
                      r.id === run?.id && "routine-history-pill-active",
                    )
                    .on("click", RoutinesPageMessage.PickedRun({ runId: r.id }))
                    .children(
                      h.span.class(badge.cls).children(badge.label),
                      h.span.children(formatTimestamp(r.state.startedAt)),
                    );
                }),
              ),
            ),
        ),
      ),
    );
  },
});
