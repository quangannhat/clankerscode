import { Effect, Layer, Match, Option, Predicate, Schema, Stream } from "effect";
import { Command, Component, Head, Subscription, UiSchema } from "effect/ui";
import { ApprovalDecision, NonBlankString } from "../harness/schema.ts";
import {
  ApprovalId,
  BotConfig,
  BotId,
  OrchestratorEvent,
  TaskId,
  TaskRecord,
} from "../orchestrator/schema.ts";
import { OrchestratorClient } from "./OrchestratorClient.ts";

export const ControlPlaneMessage = UiSchema.TaggedEnum({
  SelectedBot: { botId: BotId },
  ChangedPrompt: { prompt: Schema.String },
  SubmittedPrompt: {},
  RequestedCancel: { taskId: TaskId },
  RequestedApproval: { approvalId: ApprovalId, decision: ApprovalDecision },
  LoadedSnapshot: { bots: Schema.Array(BotConfig), tasks: Schema.Array(TaskRecord) },
  ReceivedEvent: { event: OrchestratorEvent },
  CommandSucceeded: {},
  CommandFailed: { message: Schema.String },
});
export type ControlPlaneMessage = typeof ControlPlaneMessage.Type;

const mapCommand = <A>(
  effect: Effect.Effect<A, { readonly message: string }>,
  onSuccess: (value: A) => ControlPlaneMessage,
): Effect.Effect<ControlPlaneMessage> =>
  effect.pipe(
    Effect.match({
      onSuccess,
      onFailure: (err) => ControlPlaneMessage.CommandFailed({ message: err.message }),
    }),
  );

const mapUnitCommand = (
  effect: Effect.Effect<unknown, { readonly message: string }>,
): Effect.Effect<ControlPlaneMessage> =>
  mapCommand(effect, () => ControlPlaneMessage.CommandSucceeded());

export class LoadSnapshot extends Command.Service<LoadSnapshot>()("clankerscode/ui/LoadSnapshot", {
  args: {},
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return () =>
        mapCommand(Effect.all([client.listBots(), client.listTasks()]), ([bots, tasks]) =>
          ControlPlaneMessage.LoadedSnapshot({ bots, tasks }),
        );
    }),
  );
}

export class DelegateTask extends Command.Service<DelegateTask>()("clankerscode/ui/DelegateTask", {
  args: { botId: BotId, prompt: NonBlankString },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ botId, prompt }) => mapUnitCommand(client.delegateTask({ botId, prompt }));
    }),
  );
}

export class CancelTask extends Command.Service<CancelTask>()("clankerscode/ui/CancelTask", {
  args: { taskId: TaskId },
  success: ControlPlaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ taskId }) => mapUnitCommand(client.cancelTask(taskId));
    }),
  );
}

export class ResolveApproval extends Command.Service<ResolveApproval>()(
  "clankerscode/ui/ResolveApproval",
  { args: { approvalId: ApprovalId, decision: ApprovalDecision }, success: ControlPlaneMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return ({ approvalId, decision }) =>
        mapUnitCommand(client.resolveApproval(approvalId, decision));
    }),
  );
}

export const ControlPlaneCommandsLayer = Layer.mergeAll(
  LoadSnapshot.layer,
  DelegateTask.layer,
  CancelTask.layer,
  ResolveApproval.layer,
);

export const ControlPlaneModel = Schema.Struct({
  bots: Schema.Array(BotConfig),
  selectedBotId: Schema.NullOr(BotId),
  tasks: Schema.Array(TaskRecord),
  deltas: Schema.Record(TaskId, Schema.String),
  prompt: Schema.String,
  error: Schema.NullOr(Schema.String),
});
export type ControlPlaneModel = typeof ControlPlaneModel.Type;

const upsertTask = (tasks: ReadonlyArray<TaskRecord>, task: TaskRecord): Array<TaskRecord> => {
  const idx = tasks.findIndex((t) => t.id === task.id);
  if (idx === -1) return [...tasks, task];
  return tasks.map((t, i) => (i === idx ? task : t));
};

const eventSub = Subscription.make(
  "orchestrator-events",
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* OrchestratorClient;
      return client.events.pipe(
        Stream.map((event) => ControlPlaneMessage.ReceivedEvent({ event })),
        Stream.catch((err) =>
          Stream.succeed(ControlPlaneMessage.CommandFailed({ message: err.message })),
        ),
      );
    }),
  ),
);

/**
 * Host-agnostic Effect UI logic for the control plane.
 * Finish with `Html.component(ControlPlaneLogic)` for web or `OpenTui.component(ControlPlaneLogic)` for terminal.
 */
export const ControlPlaneLogic = Component.define({
  name: "ControlPlane",
  model: ControlPlaneModel,
  message: ControlPlaneMessage,
}).logic({
  init: ($) =>
    $.set({
      bots: [],
      selectedBotId: null,
      tasks: [],
      deltas: {},
      prompt: "",
      error: null,
    }).run(LoadSnapshot.make({})),
  subscriptions: () => [eventSub],
  update: {
    SelectedBot: ($, { botId }) => $.evolve({ selectedBotId: botId, error: null }),
    ChangedPrompt: ($, { prompt }) => $.evolve({ prompt }),
    SubmittedPrompt: ($) => {
      const promptOpt = Schema.decodeUnknownOption(NonBlankString)($.model.prompt.trim());
      if (Predicate.isNull($.model.selectedBotId) || Option.isNone(promptOpt)) {
        return $.model;
      }
      return $.evolve({ prompt: "", error: null }).run(
        DelegateTask.make({ botId: $.model.selectedBotId, prompt: promptOpt.value }),
      );
    },
    RequestedCancel: ($, { taskId }) => $.run(CancelTask.make({ taskId })),
    RequestedApproval: ($, { approvalId, decision }) =>
      $.run(ResolveApproval.make({ approvalId, decision })),
    LoadedSnapshot: ($, { bots, tasks }) =>
      $.evolve({
        bots: [...bots],
        tasks: [...tasks],
        selectedBotId:
          Predicate.isNull($.model.selectedBotId) && Predicate.isNotUndefined(bots[0])
            ? bots[0].id
            : $.model.selectedBotId,
      }),
    ReceivedEvent: ($, { event }) =>
      Match.type<OrchestratorEvent>().pipe(
        Match.tagsExhaustive({
          TaskUpdated: ({ task }) => $.evolve({ tasks: upsertTask($.model.tasks, task) }),
          TaskTextDelta: ({ taskId, text }) =>
            $.evolve({
              deltas: {
                ...$.model.deltas,
                [taskId]: `${$.model.deltas[taskId] ?? ""}${text}`,
              },
            }),
          TaskToolStarted: () => $.model,
          TaskToolFinished: () => $.model,
          ApprovalRequested: () => $.model,
          ApprovalResolved: () => $.model,
        }),
      )(event),
    CommandSucceeded: ($) => $.model,
    CommandFailed: ($, { message }) => $.evolve({ error: message }),
  },
  head: () => [Head.title("clankerscode")],
});
