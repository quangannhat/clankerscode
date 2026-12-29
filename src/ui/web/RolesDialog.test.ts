import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Dialog, DialogEvents } from "effect/ui/kit";
import { describe, expect, it } from "vitest";
import { STARTER_ROLES } from "../../orchestrator/roles.ts";
import { type Role, RoleId } from "../../orchestrator/schema.ts";
import { botOf, button, claudeBot, textWithin } from "../../testing/controlPlane.ts";
import {
  CreateRole,
  RemoveRole,
  RolesDialog,
  RolesDialogEvents,
  UpdateRole,
} from "./RolesDialog.ts";

const { role } = HtmlLocator;
const field = (name: string) => role("textbox", { name });
const [lead, builder] = STARTER_ROLES;
const cleared = RolesDialogEvents.Reported({ error: null });

const props = {
  open: true,
  roles: STARTER_ROLES,
  bots: [botOf({ ...claudeBot, name: "@builder", role: { _tag: "Shared", roleId: "builder" } })],
  error: null,
};

describe("RolesDialog", () => {
  it("edits, makes and removes shared roles, and keeps roles bots still have", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        if (!lead || !builder) return yield* Effect.die("roles");
        const s = yield* HtmlScene.make(RolesDialog, props);
        const nameIs = (name: string) => expect(HtmlLocator.value(s.get(field("Name")))).toBe(name);
        expect(textWithin(s.get(role("navigation", { name: "All roles" })))).toContain(
          "Builder / Implementer1 bot",
        );

        // A role a bot has can't be deleted; it says who has it
        s.click(button(/Builder \/ Implementer/)).emitted(cleared);
        s.expect(button("Delete role")).toBeAbsent();
        expect(textWithin(s.get(role("form", { name: "Role" })))).toContain("Held by @builder");

        // Edits change only the draft until saved, as the whole role
        s.click(button(/Lead \/ Coordinator/))
          .emitted(cleared)
          .expect(button("Delete role"))
          .toExist();
        s.type(field("Name"), " Boss ")
          .change(role("combobox", { name: "Hat" }), "hardhat")
          .change(role("combobox", { name: "Hat" }), "sombrero")
          .expectIgnored()
          .change(role("combobox", { name: "Mode" }), "plan")
          .click(button("Save role"));
        const boss: Role = {
          ...lead,
          name: lead.name,
          mode: "plan",
          gear: { ...lead.gear, hat: "hardhat" },
        };
        expect(s.pending[0]?.command.args).toEqual({ role: { ...boss, name: "Boss" } });
        s.expectExact(UpdateRole)
          .emitted(cleared)
          .fail(UpdateRole, "offline")
          .emitted(RolesDialogEvents.Reported({ error: "offline" }));
        nameIs(" Boss ");

        // A new role needs its text filled in before it's made
        s.click(button("+ New role")).emitted(cleared).expect(button("Create role")).toBeDisabled();
        s.type(field("Name"), "Docs writer")
          .type(field("Short name"), "Docs")
          .type(field("Bot name"), "@docs")
          .type(field("Instructions"), "Write the docs.")
          .click(button("Create role"))
          .expectExact(CreateRole)
          .emitted(cleared);
        const docs: Role = {
          ...builder,
          id: RoleId.make("role-1"),
          name: lead.name,
        };
        // Once made, saving again updates it rather than making another
        s.resolve(CreateRole, docs)
          .emitted(RolesDialogEvents.Saved({ role: docs }))
          .props({ ...props, roles: [...STARTER_ROLES, docs] })
          .expect(button("Save role"))
          .toExist();
        nameIs("Docs writer");

        // One that's gone falls back to the first
        s.click(button("Delete role"))
          .expectExact(RemoveRole)
          .resolve(RemoveRole, undefined)
          .emitted(RolesDialogEvents.Removed({ roleId: docs.id }))
          .props(props);
        nameIs(lead.name);

        // Reopening starts over
        s.type(field("Name"), "Half-typed")
          .childEmit(Dialog, "roles", DialogEvents.RequestedClose({ reason: "escape-key" }))
          .emitted(RolesDialogEvents.Closed())
          .props({ ...props, open: false })
          .props(props);
        nameIs(lead.name);
      }).pipe(Effect.scoped),
    ));
});
