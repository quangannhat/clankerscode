import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { describe, expect, it } from "vitest";
import { fallbackCatalog } from "../../harness/controlsSchema.ts";
import { STARTER_ROLES } from "../../orchestrator/roles.ts";
import { botOf, button, chatOf, mainProject, textWithin } from "../../testing/controlPlane.ts";
import {
  CreateChatSession,
  CreateDialog,
  CreateDialogEvents,
  RegisterBot,
} from "./CreateDialog.ts";

const { role } = HtmlLocator;
const name = role("textbox", { name: "Bot name" });
const rolePicker = role("combobox", { name: "Role" });
const instructions = role("textbox", { name: "Role instructions" });
const bot = button(/ongoing conversation/);
const cleared = CreateDialogEvents.Reported({ error: null });

const props = {
  project: { id: mainProject.id, name: mainProject.name },
  roles: STARTER_ROLES,
  takenBotIds: ["proj-main-old"],
  catalog: fallbackCatalog(),
  refreshingModels: false,
  rolesOpen: false,
  error: null,
};
const claude = { _tag: "Claude", model: "claude-sonnet-5-6" };

const scene = Effect.gen(function* () {
  const s = yield* HtmlScene.make(CreateDialog, props);
  const nameIs = (value: string) => expect(HtmlLocator.value(s.get(name))).toBe(value);
  /** Submits, and checks the bot that gets registered. */
  const registers = (expected: object) => {
    s.click(button("Create Bot")).expectExact(RegisterBot).emitted(cleared);
    expect(s.pending[0]?.command.args).toMatchObject({ bot: expected });
    return s;
  };
  return { s, nameIs, registers };
});

describe("CreateDialog", () => {
  it("makes a bot in a role, with a face to pick", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, nameIs, registers } = yield* scene;
        // Starts in the first role, named as that role suggests
        s.click(bot).emitted(cleared).click(button("← Back")).emitted(cleared);
        s.click(bot).emitted(cleared);
        nameIs("@lead");
        s.type(name, " ")
          .emitted(cleared)
          .click(button("Create Bot"))
          .emitted(
            CreateDialogEvents.Reported({
              error: "Invalid bot configuration. Check bot name and model.",
            }),
          );
        expect(s.pending).toHaveLength(0);

        // A role renames the bot, and its settings are shown rather than edited here
        s.change(rolePicker, "reviewer").emitted(cleared).expect(instructions).toBeAbsent();
        nameIs("@reviewer");
        expect(textWithin(s.get(role("paragraph", { name: "Role summary" })))).toContain(
          "Read-only",
        );

        // Shuffling drops a face picked from the old batch
        const checked = (face: string) => HtmlLocator.checked(s.get(role("radio", { name: face })));
        expect(checked("Automatic face")).toBe(true);
        s.click(role("radio", { name: "Face 2" })).emitted(cleared);
        expect([checked("Face 2"), checked("Automatic face")]).toEqual([true, false]);
        s.click(button("Shuffle faces")).emitted(cleared);
        expect(checked("Automatic face")).toBe(true);
        s.click(role("radio", { name: "Face 1" })).emitted(cleared);

        // Faces are unique to this form (project + ids taken), one shuffle in: round 1
        const reviewer = botOf({
          id: "proj-main-reviewer",
          projectId: mainProject.id,
          name: "@reviewer",
          target: claude,
          role: { _tag: "Shared", roleId: "reviewer" },
          avatarSeed: "face.proj-main.1.1.0",
        });
        registers(reviewer)
          .resolve(RegisterBot, undefined)
          .emitted(CreateDialogEvents.BotRegistered({ bot: reviewer }));
      }).pipe(Effect.scoped),
    ));

  it("gives a bot its own settings, starting from a role's, and an id nothing has used", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, nameIs, registers } = yield* scene;
        s.click(bot).emitted(cleared).change(rolePicker, "reviewer").emitted(cleared);
        s.change(rolePicker, "__own__").emitted(cleared);
        nameIs("@reviewer");
        s.expect(role("combobox", { name: "Mode" })).toHaveValue("plan");
        s.change(role("combobox", { name: "Model" }), "Gemini/gemini-4-neon")
          .emitted(cleared)
          .type(instructions, " Review strictly. ")
          .emitted(cleared)
          .type(name, "old")
          .emitted(cleared);
        // The face is the one seeded by the id in the bot's name
        registers({
          id: "proj-main-old-2",
          name: "old",
          target: { _tag: "Gemini", model: "gemini-4-neon" },
          role: { _tag: "Own", mode: "plan", systemPrompt: "Review strictly." },
          avatarSeed: "proj-main-old",
        })
          .fail(RegisterBot, "offline")
          .emitted(CreateDialogEvents.Reported({ error: "offline" }));

        // Closing and reopening starts over
        s.props({ ...props, project: null })
          .emitted(cleared)
          .props(props)
          .emitted(cleared);
        s.expect(bot).toExist();
      }).pipe(Effect.scoped),
    ));

  it("keeps what a role said when it's removed under the form", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s, nameIs } = yield* scene;
        const [lead, ...rest] = STARTER_ROLES;
        s.click(bot)
          .emitted(cleared)
          .props({ ...props, roles: rest });
        nameIs("@lead");
        s.expect(instructions).toHaveValue(lead?.systemPrompt ?? "");
      }).pipe(Effect.scoped),
    ));

  it("starts a one-off chat", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { s } = yield* scene;
        const session = chatOf("sess-1", "Quick triage");
        s.click(button(/One-off chat/))
          .emitted(cleared)
          .type(role("textbox", { name: "Chat title" }), "Quick triage")
          .emitted(cleared)
          .click(button("Start Chat"))
          .expectExact(CreateChatSession);
        expect(s.pending[0]?.command.args).toMatchObject({
          input: { projectId: mainProject.id, title: "Quick triage", mode: "default" },
        });
        s.emitted(cleared)
          .resolve(CreateChatSession, session)
          .emitted(CreateDialogEvents.SessionCreated({ session }));
      }).pipe(Effect.scoped),
    ));
});
