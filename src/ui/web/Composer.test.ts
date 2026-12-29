import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { describe, expect, it } from "vitest";
import { SlashCommandOption } from "../../harness/controlsSchema.ts";
import { NonBlankString } from "../../harness/schema.ts";
import { Composer, ComposerEvents } from "./Composer.ts";

const { role } = HtmlLocator;
const textbox = role("textbox", { name: "Prompt" });
const combo = role("combobox", { name: "Prompt" });
const menu = role("listbox", { name: "Slash commands" });

const props = {
  prompt: "",
  placeholder: "Message",
  target: { harness: "claude" as const, cwd: NonBlankString.make("/tmp/project") },
  sending: false,
};
const commands = [
  SlashCommandOption.make({
    name: NonBlankString.make("compact"),
    description: "Summarize context",
  }),
  SlashCommandOption.make({
    name: NonBlankString.make("code-review"),
    description: "Review current diff",
    argumentHint: "[target]",
  }),
];

const scene = Effect.gen(function* () {
  const s = yield* HtmlScene.make(Composer, props);
  /** The parent hands every change back as the prompt. */
  const accept = (prompt: string) =>
    s.emitted(ComposerEvents.Changed({ prompt })).props({ ...props, prompt });
  const type = (prompt: string) => {
    s.type(s.query(combo) ? combo : textbox, prompt);
    return accept(prompt);
  };
  return { s, accept, type };
});

describe("Composer", () => {
  it("offers slash commands by keyboard and mouse, and never steals Enter once complete", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, accept, type } = yield* scene;
        type("hello world").keydown(textbox, "Enter").expectIgnored();

        type("/").loaded("commands", commands);
        s.expect(menu).toExist();
        s.expect(combo).toHaveAttributes({
          "aria-expanded": "true",
          "aria-activedescendant": "slash-command-opt-compact",
        });
        s.expect(role("option", { name: /\/compact/ })).toHaveAttribute("aria-selected", "true");

        s.keydown(combo, "ArrowDown").expectDefaultPrevented();
        s.expect(combo).toHaveAttribute("aria-activedescendant", "slash-command-opt-code-review");
        s.keydown(combo, "Enter").expectDefaultPrevented();
        accept("/code-review ").expect(menu).toBeAbsent();
        s.keydown(textbox, "Enter").expectIgnored();

        // Shift+Tab still moves focus back; Tab picks, Escape closes, a click picks
        type("/com").keydown(combo, "Tab", { shift: true }).expectIgnored();
        s.keydown(combo, "Tab").expectDefaultPrevented();
        accept("/compact ");
        type("/c").keydown(combo, "Escape").expectDefaultPrevented();
        s.expect(menu).toBeAbsent();
        type("/co").click(role("option", { name: /\/code-review/ }));
        accept("/code-review ")
          .click(role("button", { name: "Send" }))
          .emitted(ComposerEvents.Submitted());
      }).pipe(Effect.scoped),
    ));

  it("says why commands are missing, and can't send with nobody selected", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, type } = yield* scene;
        type("/").expect(role("status")).toHaveText("Loading slash commands…");
        s.loadFailed("commands", "Not supported")
          .expect(role("status"))
          .toHaveText("Not supported");
        s.props({ ...props, prompt: "/", target: null })
          .expect(role("button", { name: "Send" }))
          .toBeDisabled();
        expect(s.query(menu)).toBeUndefined();
      }).pipe(Effect.scoped),
    ));
});
