import { Array as Arr, Match, Option, Predicate, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { trimmedText } from "../../harness/userRequests.ts";
import {
  BotConfig,
  BotId,
  CreateWorkTaskInput,
  DispatchWorkTaskInput,
  ProjectId,
  Role,
  SessionChoice,
  TaskId,
  type TaskRecord,
  type TaskSource,
  UpdateWorkTaskInput,
  WorkTask,
  type WorkTaskActivity,
  type WorkTaskActor,
  WorkTaskDispatchedActivity,
  WorkTaskStatus,
} from "../../orchestrator/schema.ts";
import { DispatchWorkTask } from "../ControlPlaneLogic.ts";
import { callServer, toCompletion } from "../OrchestratorClient.ts";
import { botAvatar, Button, ErrorNote, formatTimestamp, Select } from "./parts.ts";

export class UpdateWorkTask extends Command.Service<UpdateWorkTask>()(
  "clankerscode/ui/UpdateWorkTask",
  { args: { input: UpdateWorkTaskInput }, success: WorkTask, error: Schema.String },
) {
  static readonly layer = this.toLayer(
    callServer((client, { input }) => toCompletion(client.UpdateWorkTask(input))),
  );
}

const STATUSES: Record<WorkTaskStatus, { readonly label: string; readonly cls: string }> = {
  todo: { label: "Todo", cls: "badge badge-muted" },
  in_progress: { label: "In Progress", cls: "badge badge-info" },
  in_review: { label: "In Review", cls: "badge badge-warn" },
  blocked: { label: "Blocked", cls: "badge badge-danger" },
  done: { label: "Done", cls: "badge badge-ok" },
};
export const statusBadge = <M>(h: Html.H<M>, status: WorkTaskStatus) =>
  h.span.class(STATUSES[status].cls).children(STATUSES[status].label);

/** Where a task came from, unless it was made here. */
export const sourceLabel = (source: TaskSource): string | false =>
  source._tag === "External" && `${source.provider.toUpperCase()} · ${source.externalKey}`;

export const actorLabel = (actor: WorkTaskActor, bots: ReadonlyArray<BotConfig>): string =>
  Match.value(actor).pipe(
    Match.tagsExhaustive({
      User: () => "you",
      Bot: ({ botId }) => botName(botId, bots),
      System: () => "orchestrator",
    }),
  );
const botName = (botId: BotId, bots: ReadonlyArray<BotConfig>): string =>
  bots.find((b) => b.id === botId)?.name ?? botId;

/** The run working on `workTask`, if its latest dispatch hasn't finished yet. */
export const activeRunOf = (
  workTask: WorkTask,
  tasks: ReadonlyArray<TaskRecord>,
): TaskRecord | undefined => {
  const latest = Arr.findLast(
    workTask.activity,
    (entry): entry is typeof WorkTaskDispatchedActivity.Type => entry._tag === "Dispatched",
  );
  return tasks.find(
    (t) =>
      Option.exists(latest, ({ runId }) => runId === t.id) &&
      (t.state._tag === "Running" || t.state._tag === "WaitingApproval"),
  );
};

/** For the banner every page shares; null clears it. */
const Reported = { error: Schema.NullOr(Schema.String) };

const NewTaskDraft = Schema.Struct({
  title: Schema.String,
  description: Schema.String,
  /** Null = just create the task; otherwise start this bot on it right away. */
  botId: Schema.NullOr(BotId),
});
const NewTaskMessage = UiSchema.TaggedEnum({
  Changed: { draft: NewTaskDraft },
  Submitted: {},
  Cancelled: {},
});
export const NewTaskEvents = UiSchema.TaggedEnum({
  Submitted: { input: CreateWorkTaskInput, delegateTo: Schema.NullOr(BotId) },
  Cancelled: {},
  Reported,
});
const decodeNewTask = Schema.decodeUnknownOption(CreateWorkTaskInput);

/** The empty choice of a bot picker, then each bot. */
const botOptions = (
  empty: string,
  bots: ReadonlyArray<BotConfig>,
  label: (bot: BotConfig) => string,
): ReadonlyArray<readonly [BotId | "", string]> => [
  ["", empty],
  ...bots.map((b) => [b.id, label(b)] as const),
];

export const NewTaskForm = Html.component({
  name: "NewTaskForm",
  props: Schema.Struct({
    projectId: ProjectId,
    projectName: Schema.String,
    /** The project's bots. */
    bots: Schema.Array(BotConfig),
    creating: Schema.Boolean,
  }),
  model: NewTaskDraft,
  message: NewTaskMessage,
  events: NewTaskEvents,
}).make({
  init: () => ({ title: "", description: "", botId: null }),
  update: {
    Changed: ($, { draft }) => $.set(draft).emit(NewTaskEvents.Reported({ error: null })),
    Submitted: ($) =>
      $.emit(
        Option.match(
          decodeNewTask({
            projectId: $.props.projectId,
            title: $.model.title.trim(),
            description: $.model.description.trim(),
          }),
          {
            onNone: () => NewTaskEvents.Reported({ error: "Provide a non-empty task title." }),
            onSome: (input) => NewTaskEvents.Submitted({ input, delegateTo: $.model.botId }),
          },
        ),
      ),
    Cancelled: ($) => $.emit(NewTaskEvents.Cancelled()),
  },
  view: (h, draft) => {
    const change = (next: Partial<typeof draft>) =>
      NewTaskMessage.Changed({ draft: { ...draft, ...next } });
    return h.form
      .attr("aria-label", `New task in ${h.props.projectName}`)
      .class("stack gap-6 new-bot-form new-bot-inline")
      .on("submit", NewTaskMessage.Submitted())
      .children(
        h.input
          .attr("aria-label", "Task title")
          .attr("placeholder", "Task title")
          .value(draft.title)
          .on("input", ({ value }) => change({ title: value })),
        h.textarea
          .attr("aria-label", "Task description")
          .attr("placeholder", "What needs to be done? (optional)")
          .attr("rows", "3")
          .value(draft.description)
          .on("input", ({ value }) => change({ description: value })),
        Select(h, {
          label: "Start with bot",
          value: draft.botId ?? "",
          options: botOptions("Don't start yet", h.props.bots, (b) => `Start with ${b.name}`),
          onPick: (botId) => change({ botId: botId === "" ? null : botId }),
        }),
        h.div
          .class("row wrap gap-8")
          .children(
            h.button
              .attr("type", "submit")
              .class("btn btn-primary")
              .disabled(h.props.creating)
              .children("Create Task"),
            Button(h).class("btn").on("click", NewTaskMessage.Cancelled()).children("Cancel"),
          ),
      );
  },
});

const Drafts = Schema.Struct({
  /** The "Delegate to bot" bar. */
  botId: Schema.NullOr(BotId),
  note: Schema.String,
  session: SessionChoice,
  /** What to change, when sending the work back. */
  comment: Schema.String,
});
const noDrafts: typeof Drafts.Type = { botId: null, note: "", session: "resume", comment: "" };

export const WorkTaskMessage = UiSchema.TaggedEnum({
  Drafted: { drafts: Drafts },
  SubmittedDelegate: {},
  SubmittedComment: {},
  PickedStatus: { status: WorkTaskStatus },
  Dispatched: { workTask: WorkTask },
  Saved: { workTask: WorkTask },
  ClickedRun: { taskId: TaskId },
  Failed: { message: Schema.String },
});
export const WorkTaskEvents = UiSchema.TaggedEnum({
  Saved: { workTask: WorkTask },
  OpenedRun: { taskId: TaskId },
  Reported,
});
const reported = (error: string | null) => WorkTaskEvents.Reported({ error });
const onFailure = (message: string) => WorkTaskMessage.Failed({ message });

const dispatch = (input: DispatchWorkTaskInput) =>
  DispatchWorkTask.make({ input }).pipe(
    Command.match({
      onSuccess: (workTask) => WorkTaskMessage.Dispatched({ workTask }),
      onFailure,
    }),
  );

/** One work task: its report and history, with the controls to hand it on or settle it. */
export const WorkTaskView = Html.component({
  name: "WorkTaskView",
  props: Schema.Struct({
    workTask: WorkTask,
    /** Every bot, for the names in the task's history. */
    bots: Schema.Array(BotConfig),
    roles: Schema.Array(Role),
    /** The run working on it now; the task can't be settled until it ends. */
    activeRun: Schema.NullOr(TaskId),
    /** Being handed to a bot from outside this view, as "+ Task" does. */
    dispatching: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  model: Drafts,
  message: WorkTaskMessage,
  events: WorkTaskEvents,
}).make({
  init: () => noDrafts,
  update: {
    Drafted: ($, { drafts }) => $.set(drafts).emit(reported(null)),
    SubmittedDelegate: ($) => {
      const { botId, note, session } = $.model;
      if (Predicate.isNull(botId)) {
        return $.emit(reported("Pick a bot to delegate this task to."));
      }
      const workTaskId = $.props.workTask.id;
      return $.emit(reported(null)).run(
        dispatch(
          Option.match(trimmedText(note), {
            onNone: () => ({ workTaskId, botId, session }),
            onSome: (note) => ({ workTaskId, botId, session, note }),
          }),
        ),
      );
    },
    SubmittedComment: ($) => {
      const { workTask, activeRun } = $.props;
      const botId = workTask.assignedBotId;
      if (Predicate.isUndefined(botId) || Predicate.isNotNull(activeRun)) return $.model;
      return Option.match(trimmedText($.model.comment), {
        onNone: () => $.emit(reported("Add a comment before sending this task back.")),
        onSome: (note) =>
          $.emit(reported(null)).run(
            dispatch({ workTaskId: workTask.id, botId, session: "resume", note }),
          ),
      });
    },
    PickedStatus: ($, { status }) => {
      const { workTask, activeRun } = $.props;
      if (workTask.status === status || Predicate.isNotNull(activeRun)) return $.model;
      return $.emit(reported(null)).run(
        UpdateWorkTask.make({ input: { id: workTask.id, status } }).pipe(
          Command.match({
            onSuccess: (saved) => WorkTaskMessage.Saved({ workTask: saved }),
            onFailure,
          }),
        ),
      );
    },
    Dispatched: ($, { workTask }) => $.set(noDrafts).emit(WorkTaskEvents.Saved({ workTask })),
    Saved: ($, { workTask }) => $.emit(WorkTaskEvents.Saved({ workTask })),
    ClickedRun: ($, { taskId }) => $.emit(WorkTaskEvents.OpenedRun({ taskId })),
    Failed: ($, { message }) => $.emit(reported(message)),
  },
  view: (h, drafts) => {
    const { workTask, bots, activeRun, error } = h.props;
    const { status, assignedBotId } = workTask;
    const dispatching = h.props.dispatching || h.isRunning(DispatchWorkTask);
    const busy = Predicate.isNotNull(activeRun) || dispatching || h.isRunning(UpdateWorkTask);
    const source = sourceLabel(workTask.source);
    const draft = (change: Partial<typeof drafts>) =>
      WorkTaskMessage.Drafted({ drafts: { ...drafts, ...change } });
    const settle = (label: string, next: WorkTaskStatus, cls: string) =>
      Button(h)
        .class(cls)
        .disabled(busy)
        .on("click", WorkTaskMessage.PickedStatus({ status: next }))
        .children(label);
    const openRun = (taskId: TaskId, label: string) =>
      Button(h)
        .class("btn-link")
        .on("click", WorkTaskMessage.ClickedRun({ taskId }))
        .children(label);

    const header = () =>
      h.header.class("chat-header").children(
        h.div.class("split wrap gap-10").children(
          h.div
            .class("row wrap gap-8")
            .children(
              h.strong.class("chat-title").children(workTask.title),
              statusBadge(h, status),
              source && h.span.class("pill").children(source),
            ),
          h.div.class("row wrap gap-8").children(
            Select(h, {
              label: "Status",
              class: "box status-select",
              disabled: busy,
              value: status,
              options: WorkTaskStatus.literals.map((s) => [s, STATUSES[s].label] as const),
              onPick: (picked) => WorkTaskMessage.PickedStatus({ status: picked }),
            }),
            (status === "done" || status === "blocked") && settle("Reopen", "todo", "btn btn-sm"),
            Predicate.isNotNull(activeRun) && openRun(activeRun, `Run ${activeRun} active →`),
            Predicate.isNotUndefined(assignedBotId)
              ? h.span
                  .class("gap-6 assignee-chip")
                  .children(
                    botAvatar(h, h.props, assignedBotId, { size: "sm" }),
                    botName(assignedBotId, bots),
                  )
              : h.span.class("flush muted").children("Unassigned"),
          ),
        ),
      );

    const review = () =>
      h.div
        .attr("role", "group")
        .attr("aria-label", "Review actions")
        .class("row wrap gap-10 review-bar")
        .children(
          settle("Accept", "done", "btn btn-primary"),
          Predicate.isNotUndefined(assignedBotId) &&
            h.form
              .attr("aria-label", "Send back")
              .class("row gap-8 send-back-form")
              .on("submit", WorkTaskMessage.SubmittedComment())
              .children(
                h.input
                  .attr("aria-label", "Send back comment")
                  .attr("placeholder", "Comment for the bot (required to send back)")
                  .class("field send-back-input")
                  .disabled(busy)
                  .value(drafts.comment)
                  .on("input", ({ value }) => draft({ comment: value })),
                h.button
                  .attr("type", "submit")
                  .class("btn")
                  .disabled(busy || drafts.comment.trim().length === 0)
                  .children("Send back"),
              ),
        );

    const delegateBar = () =>
      h.form
        .attr("aria-label", "Delegate task")
        .class("row gap-8 delegate-bar")
        .on("submit", WorkTaskMessage.SubmittedDelegate())
        .children(
          Select(h, {
            label: "Delegate to bot",
            value: drafts.botId ?? "",
            options: botOptions(
              "Delegate to bot...",
              bots.filter((b) => b.projectId === workTask.projectId),
              (b) => `${b.name} (${b.target.model})`,
            ),
            onPick: (botId) => draft({ botId: botId === "" ? null : botId }),
          }),
          h.input
            .attr("aria-label", "Delegation note")
            .attr("placeholder", "Note for the bot (optional)")
            .class("delegate-note")
            .value(drafts.note)
            .on("input", ({ value }) => draft({ note: value })),
          Select(h, {
            label: "Conversation",
            value: drafts.session,
            options: [
              ["resume", "Resume conversation"],
              ["new", "New worker"],
            ],
            onPick: (session) => draft({ session }),
          }),
          h.button
            .attr("type", "submit")
            .class("btn btn-primary")
            .disabled(Predicate.isNull(drafts.botId) || dispatching)
            .children(Predicate.isNotUndefined(assignedBotId) ? "Re-delegate" : "Delegate"),
        );

    const activity = (entry: WorkTaskActivity, index: number) => {
      const who = actorLabel(entry.actor, bots);
      const { actor } = entry;
      return h.li
        .key(`${entry._tag}-${entry.at}-${index}`)
        .class("gap-10 activity-item", entry._tag === "Note" && "activity-note")
        .children(
          h.span.class("activity-time").children(formatTimestamp(entry.at)),
          actor._tag === "Bot" && botAvatar(h, h.props, actor.botId, { size: "sm" }),
          Match.value(entry).pipe(
            Match.tagsExhaustive({
              Created: () => h.span.children(`${who} created the task`),
              StatusChanged: ({ from, to }) =>
                h.span.children(
                  `${who} moved it `,
                  statusBadge(h, from),
                  " → ",
                  statusBadge(h, to),
                ),
              Note: ({ text }) => h.span.children(h.strong.children(`${who}: `), text),
              Dispatched: ({ botId, runId }) =>
                h.span.children(
                  `${who} handed it to ${botName(botId, bots)} · `,
                  openRun(runId, `run ${runId} →`),
                ),
            }),
          ),
        );
    };

    return h.section
      .attr("aria-label", "Task Details")
      .class("stack task-view")
      .children(
        header(),
        status === "in_review" && review(),
        delegateBar(),
        ErrorNote(h, error, "error-banner"),
        h.div.class("stack gap-16 task-view-body").children(
          workTask.description.length > 0 &&
            h.div
              .class("stack gap-4")
              .children(
                h.div.class("eyebrow").children("Description"),
                h.p.class("drawer-text").children(workTask.description),
              ),
          h.div
            .class("stack gap-4")
            .children(
              h.div.class("eyebrow").children("Report"),
              h.pre
                .class("box drawer-output")
                .children(
                  workTask.details ||
                    "No report yet. The bot's final answer is saved here when it finishes.",
                ),
            ),
          h.div.class("stack gap-4").children(
            h.div.class("eyebrow").children(`Activity (${workTask.activity.length})`),
            workTask.activity.length === 0
              ? h.p.class("flush muted").children("No activity yet.")
              : h.ol
                  .attr("aria-label", "Task activity")
                  .class("stack gap-6 plain")
                  .children([...workTask.activity].reverse().map(activity)),
          ),
        ),
      );
  },
});
