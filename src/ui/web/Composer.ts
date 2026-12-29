import { Effect, Option, Predicate, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  filterSlashCommands,
  slashQueryOf,
  SlashCommandOption,
} from "../../harness/controlsSchema.ts";
import { HarnessId, NonBlankString } from "../../harness/schema.ts";
import { callServer } from "../OrchestratorClient.ts";

/** Commands stay cached; a harness that couldn't list them is asked again next time. */
export class ListSlashCommands extends Query.Service<ListSlashCommands>()(
  "clankerscode/ui/ListSlashCommands",
  {
    args: { harness: HarnessId, cwd: NonBlankString },
    success: Schema.Array(SlashCommandOption),
    error: Schema.String,
    staleTime: "Infinity",
    idleTimeToLive: "Infinity",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      callServer((client, args: { harness: HarnessId; cwd: NonBlankString }) =>
        client.GetSlashCommands({ ...args, refresh: false }),
      ),
      (ask) => (args) =>
        Effect.flatMap(ask(args), (list) =>
          list._tag === "Ready" ? Effect.succeed(list.commands) : Effect.fail(list.reason),
        ),
    ),
  );
}

const MENU_ID = "slash-command-listbox";
const optionId = (name: string): string => `slash-command-opt-${name}`;

export const ComposerMessage = UiSchema.TaggedEnum({
  Typed: { prompt: Schema.String },
  Highlighted: { index: Schema.Int },
  PickedCommand: { name: Schema.String },
  DismissedMenu: {},
  Submitted: {},
});

export const ComposerEvents = UiSchema.TaggedEnum({
  Changed: { prompt: Schema.String },
  Submitted: {},
});

/** Where a message goes, with a menu of the harness's slash commands. */
export const Composer = Html.component({
  name: "Composer",
  props: Schema.Struct({
    /** The parent's, so a draft survives leaving the chat. */
    prompt: Schema.String,
    placeholder: Schema.String,
    /** Who answers, and where; null with nobody selected. */
    target: Schema.NullOr(Schema.Struct({ harness: HarnessId, cwd: NonBlankString })),
    sending: Schema.Boolean,
  }),
  model: Schema.Struct({ highlighted: Schema.Int, dismissed: Schema.Boolean }),
  message: ComposerMessage,
  events: ComposerEvents,
  queries: {
    commands: {
      query: ListSlashCommands,
      dropPrevious: true,
      args: ({ model, props }) =>
        model.dismissed || Option.isNone(slashQueryOf(props.prompt))
          ? undefined
          : (props.target ?? undefined),
    },
  },
}).make({
  // A draft brought along from another chat doesn't pop the menu open.
  init: ({ props }) => ({ highlighted: 0, dismissed: props.prompt.startsWith("/") }),
  update: {
    Typed: ($, { prompt }) =>
      $.set({ highlighted: 0, dismissed: false }).emit(ComposerEvents.Changed({ prompt })),
    Highlighted: ($, { index }) => $.evolve({ highlighted: index }),
    PickedCommand: ($, { name }) =>
      $.set({ highlighted: 0, dismissed: false }).emit(
        ComposerEvents.Changed({ prompt: `/${name} ` }),
      ),
    DismissedMenu: ($) => $.evolve({ dismissed: true }),
    Submitted: ($) => $.set({ highlighted: 0, dismissed: false }).emit(ComposerEvents.Submitted()),
  },
  view: (h, model) => {
    const { prompt, placeholder, target, sending } = h.props;
    const { commands } = h.queries;
    const query = slashQueryOf(prompt);
    const open = !model.dismissed && Option.isSome(query) && Predicate.isNotNull(target);
    const matches =
      open && AsyncResult.isSuccess(commands)
        ? filterSlashCommands(commands.value, query.value)
        : [];
    const active = matches[model.highlighted];
    const note = (text: string) =>
      h.p.attr("role", "status").class("slash-menu-note").children(text);

    const menu = () => {
      if (AsyncResult.isInitial(commands) || (commands.waiting && matches.length === 0)) {
        return note("Loading slash commands…");
      }
      if (AsyncResult.isFailure(commands)) {
        return note(
          Option.getOrElse(AsyncResult.error(commands), () => "Failed to load slash commands."),
        );
      }
      if (matches.length === 0) return note("No matching commands");
      return h.ul
        .id(MENU_ID)
        .attr("role", "listbox")
        .attr("aria-label", "Slash commands")
        .class("stack gap-2 slash-menu-list")
        .children(
          matches.map((command) =>
            h.li
              .key(command.name)
              .id(optionId(command.name))
              .attr("role", "option")
              .attr("aria-selected", command === active ? "true" : "false")
              .class("stack gap-2 slash-option", command === active && "slash-option-active")
              .on("click", ComposerMessage.PickedCommand({ name: command.name }))
              .children(
                h.span
                  .class("gap-8 slash-option-head")
                  .children(
                    h.span.class("slash-option-name").children(`/${command.name}`),
                    command.argumentHint &&
                      h.span.class("mono muted text-xs").children(command.argumentHint),
                  ),
                command.description.length > 0 &&
                  h.span.class("slash-option-desc").children(command.description),
              ),
          ),
        );
    };

    const move = (delta: number) =>
      matches.length === 0
        ? undefined
        : ComposerMessage.Highlighted({
            index: (model.highlighted + delta + matches.length) % matches.length,
          });

    return h.div.class("stack composer-wrap").children(
      open && h.div.class("slash-menu").children(menu()),
      h.form
        .class("gap-8 composer")
        .on("submit", ComposerMessage.Submitted())
        .children(
          h.input
            .attr("aria-label", "Prompt")
            .attr("role", open ? "combobox" : undefined)
            .attr("aria-haspopup", open ? "listbox" : undefined)
            .attr("aria-autocomplete", open ? "list" : undefined)
            .attr("aria-expanded", open ? "true" : undefined)
            .attr("aria-controls", active && MENU_ID)
            .attr("aria-activedescendant", active && optionId(active.name))
            .attr("placeholder", placeholder)
            .class("field composer-input")
            .value(prompt)
            .on("input", ({ value }) => ComposerMessage.Typed({ prompt: value }))
            .on(
              "keydown",
              ({ key, alt, ctrl, meta, shift, composing }) => {
                if (!open || composing || alt || ctrl || meta) return undefined;
                if (key === "ArrowDown") return move(1);
                if (key === "ArrowUp") return move(-1);
                if (key === "Escape") return ComposerMessage.DismissedMenu();
                return (key === "Enter" || key === "Tab") && !shift && active
                  ? ComposerMessage.PickedCommand({ name: active.name })
                  : undefined;
              },
              { preventDefault: true },
            ),
          h.button
            .attr("type", "submit")
            .class("btn btn-primary")
            .disabled(Predicate.isNull(target) || sending)
            .children("Send"),
        ),
    );
  },
});
