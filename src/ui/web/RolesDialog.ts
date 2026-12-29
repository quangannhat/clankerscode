import { Layer, Option, Predicate, Schema } from "effect";
import { Command, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { PermissionMode, SessionSetup } from "../../harness/schema.ts";
import { BotConfig, Role, RoleGear, RoleId, RoleInput } from "../../orchestrator/schema.ts";
import { callServer } from "../OrchestratorClient.ts";
import { clankerAvatar } from "./ClankerAvatar.ts";
import { Button, DialogFrame, ErrorNote, MODES, Select, WORKER_SETUPS } from "./parts.ts";

export const ROLES_DIALOG_ID = "roles-dialog";

export class CreateRole extends Command.Service<CreateRole>()("clankerscode/ui/CreateRole", {
  args: { role: RoleInput },
  success: Role,
  error: Schema.String,
}) {
  static readonly layer = this.toLayer(callServer((client, args) => client.CreateRole(args)));
}

export class UpdateRole extends Command.Service<UpdateRole>()("clankerscode/ui/UpdateRole", {
  args: { role: Role },
  success: Schema.Void,
  error: Schema.String,
}) {
  static readonly layer = this.toLayer(callServer((client, args) => client.UpdateRole(args)));
}

export class RemoveRole extends Command.Service<RemoveRole>()("clankerscode/ui/RemoveRole", {
  args: { roleId: RoleId },
  success: Schema.Void,
  error: Schema.String,
}) {
  static readonly layer = this.toLayer(callServer((client, args) => client.RemoveRole(args)));
}

export const RolesDialogLayer = Layer.mergeAll(
  CreateRole.layer,
  UpdateRole.layer,
  RemoveRole.layer,
);

/** A role as typed; it becomes a `RoleInput` once saved. */
const RoleDraft = Schema.Struct({
  name: Schema.String,
  shortName: Schema.String,
  botName: Schema.String,
  systemPrompt: Schema.String,
  mode: PermissionMode,
  workerSetup: SessionSetup,
  gear: RoleGear,
});

const Editing = Schema.Struct({
  /** Null while the role is new. */
  roleId: Schema.NullOr(RoleId),
  draft: RoleDraft,
});
type Editing = typeof Editing.Type;

const newRole: Editing = {
  roleId: null,
  draft: {
    name: "",
    shortName: "",
    botName: "",
    systemPrompt: "",
    mode: "default",
    workerSetup: "slim",
    gear: { hat: "none", face: "none", prop: "none", back: "none" },
  },
};

/** What's being edited while its role exists, else the first role, else a new one. */
const shownIn = (editing: Editing | null, roles: ReadonlyArray<Role>): Editing => {
  if (editing && (editing.roleId === null || roles.some((r) => r.id === editing.roleId))) {
    return editing;
  }
  const [first] = roles;
  return first ? { roleId: first.id, draft: first } : newRole;
};

const decodeRoleInput = Schema.decodeUnknownOption(RoleInput);
/** The draft as a role to save, once its text is filled in. */
const inputOf = ({ name, shortName, botName, systemPrompt, ...rest }: Editing["draft"]) =>
  decodeRoleInput({
    ...rest,
    name: name.trim(),
    shortName: shortName.trim(),
    botName: botName.trim(),
    systemPrompt: systemPrompt.trim(),
  });

export const RolesDialogMessage = UiSchema.TaggedEnum({
  Edited: { editing: Editing },
  Submitted: {},
  Created: { role: Role },
  Updated: { role: Role },
  ClickedDelete: { roleId: RoleId },
  Deleted: { roleId: RoleId },
  Failed: { message: Schema.String },
  Closed: {},
  /** The parent closed it, or opened it again. */
  Reset: {},
});

export const RolesDialogEvents = UiSchema.TaggedEnum({
  Saved: { role: Role },
  Removed: { roleId: RoleId },
  Closed: {},
  /** For the banner every page shares; null clears it. */
  Reported: { error: Schema.NullOr(Schema.String) },
});
const cleared = RolesDialogEvents.Reported({ error: null });
const onFailure = (message: string) => RolesDialogMessage.Failed({ message });

const HATS = [
  ["none", "No hat"],
  ["crown", "Crown"],
  ["hardhat", "Hard hat"],
  ["mortarboard", "Mortarboard"],
] as const;
const FACES = [
  ["none", "Nothing"],
  ["monocle", "Monocle"],
] as const;
const PROPS = [
  ["none", "Empty-handed"],
  ["pointer", "Pointer"],
  ["hammer", "Hammer"],
  ["magnifier", "Magnifier"],
  ["flask", "Flask"],
  ["clipboard", "Clipboard"],
] as const;
const BACKS = [
  ["none", "Nothing"],
  ["net", "Bug net"],
] as const;

/** Every role, shared by all projects, and an editor for one. It stays mounted, so a save outlives closing it. */
export const RolesDialog = Html.component({
  name: "RolesDialog",
  props: Schema.Struct({
    open: Schema.Boolean,
    roles: Schema.Array(Role),
    bots: Schema.Array(BotConfig),
    error: Schema.NullOr(Schema.String),
  }),
  /** Null until something is picked or typed. */
  model: Schema.NullOr(Editing),
  message: RolesDialogMessage,
  events: RolesDialogEvents,
}).make({
  init: () => null,
  onPropsChange: (props, previous) =>
    props.open === previous.open ? undefined : RolesDialogMessage.Reset(),
  update: {
    // An error is about the role it happened to.
    Edited: ($, { editing }) =>
      editing.roleId === shownIn($.model, $.props.roles).roleId
        ? editing
        : $.set(editing).emit(cleared),
    Submitted: ($) => {
      const { roleId, draft } = shownIn($.model, $.props.roles);
      return Option.match(inputOf(draft), {
        onNone: () =>
          $.emit(
            RolesDialogEvents.Reported({
              error: "A role needs a name, a short name, a bot name and a prompt.",
            }),
          ),
        onSome: (input) => {
          if (Predicate.isNull(roleId)) {
            return $.emit(cleared).run(
              CreateRole.make({ role: input }).pipe(
                Command.match({
                  onSuccess: (role) => RolesDialogMessage.Created({ role }),
                  onFailure,
                }),
              ),
            );
          }
          const role = Role.make({ ...input, id: roleId });
          return $.emit(cleared).run(
            UpdateRole.make({ role }).pipe(
              Command.match({ onSuccess: () => RolesDialogMessage.Updated({ role }), onFailure }),
            ),
          );
        },
      });
    },
    // Still on the new draft: it now edits the role it made (keeping what was typed
    // meanwhile), so saving again updates it rather than making another.
    Created: ($, { role }) =>
      $.set($.model?.roleId === null ? { ...$.model, roleId: role.id } : $.model).emit(
        RolesDialogEvents.Saved({ role }),
      ),
    Updated: ($, { role }) => $.emit(RolesDialogEvents.Saved({ role })),
    ClickedDelete: ($, { roleId }) =>
      $.run(
        RemoveRole.make({ roleId }).pipe(
          Command.match({ onSuccess: () => RolesDialogMessage.Deleted({ roleId }), onFailure }),
        ),
      ),
    Deleted: ($, { roleId }) => $.emit(RolesDialogEvents.Removed({ roleId })),
    Failed: ($, { message }) => $.emit(RolesDialogEvents.Reported({ error: message })),
    Closed: ($) => $.emit(RolesDialogEvents.Closed()),
    Reset: () => null,
  },
  view: (h, model) => {
    const { open, roles, bots, error } = h.props;
    const { roleId, draft } = shownIn(model, roles);
    const edit = (change: Partial<typeof draft>) =>
      RolesDialogMessage.Edited({ editing: { roleId, draft: { ...draft, ...change } } });
    const botsWith = (id: RoleId | null) =>
      bots.filter((b) => b.role._tag === "Shared" && b.role.roleId === id);
    const holders = botsWith(roleId);

    const field = <C extends View.Children<typeof RolesDialogMessage.Type>>(
      label: string,
      id: string,
      control: C,
    ) =>
      h.div
        .class("stack gap-4 role-field")
        .children(h.label.class("eyebrow").attr("for", id).children(label), control);
    const text = (
      label: string,
      id: string,
      key: "name" | "shortName" | "botName",
      placeholder: string,
    ) =>
      field(label, id, [
        h.input
          .id(id)
          .attr("placeholder", placeholder)
          .attr("autocomplete", "off")
          .value(draft[key])
          .on("input", ({ value }) => edit({ [key]: value })),
      ]);
    const choice = <V extends string>(
      label: string,
      id: string,
      value: V,
      options: ReadonlyArray<readonly [V, string]>,
      change: (value: V) => Partial<typeof draft>,
    ) =>
      field(label, id, [
        Select(h, { id, value, options, onPick: (picked) => edit(change(picked)) }),
      ]);
    const { gear } = draft;

    const editor = () =>
      h.form
        .attr("aria-label", "Role")
        .class("stack gap-12 role-editor")
        .on("submit", RolesDialogMessage.Submitted())
        .children(
          h.div
            .class("row gap-16")
            .children(
              h.div
                .class("role-preview")
                .children(
                  clankerAvatar(h, { seed: draft.botName || "new-role", gear, size: "xl" }),
                ),
              h.div
                .class("stack gap-8 role-editor-names")
                .children(
                  text("Name", "role-name", "name", "e.g. Reviewer (Read-Only)"),
                  h.div
                    .class("gap-6 form-row")
                    .children(
                      text("Short name", "role-short", "shortName", "Reviewer"),
                      text("Bot name", "role-bot-name", "botName", "@reviewer"),
                    ),
                ),
            ),
          h.div.class("gap-6 form-row").children(
            choice("Mode", "role-mode", draft.mode, MODES, (mode) => ({ mode })),
            choice(
              "Workers load (Claude only)",
              "role-worker-setup",
              draft.workerSetup,
              WORKER_SETUPS,
              (workerSetup) => ({ workerSetup }),
            ),
          ),
          h.fieldset.class("stack gap-6 role-gear").children(
            h.legend.class("eyebrow").children("Gear"),
            h.div.class("gap-6 form-row").children(
              choice("Hat", "role-hat", gear.hat, HATS, (hat) => ({ gear: { ...gear, hat } })),
              choice("Face", "role-face", gear.face, FACES, (face) => ({
                gear: { ...gear, face },
              })),
              choice("Holds", "role-prop", gear.prop, PROPS, (prop) => ({
                gear: { ...gear, prop },
              })),
              choice("Back", "role-back", gear.back, BACKS, (back) => ({
                gear: { ...gear, back },
              })),
            ),
          ),
          field("Instructions", "role-prompt", [
            h.textarea
              .id("role-prompt")
              .attr("rows", "6")
              .attr("placeholder", "What a bot in this role does, and how.")
              .value(draft.systemPrompt)
              .on("input", ({ value }) => edit({ systemPrompt: value })),
          ]),
          // The app's error banner sits behind the dialog; say it here too.
          ErrorNote(h, error),
          h.footer.class("split gap-12 role-editor-foot").children(
            Predicate.isNull(roleId)
              ? h.span.class("role-note").children("Not saved yet")
              : holders.length > 0
                ? h.span
                    .class("role-note")
                    .children(
                      `Held by ${holders.map((b) => b.name).join(", ")}; changes apply from their next run.`,
                    )
                : Button(h)
                    .class("btn btn-danger")
                    .disabled(h.isRunning(RemoveRole))
                    .on("click", RolesDialogMessage.ClickedDelete({ roleId }))
                    .children("Delete role"),
            h.button
              .attr("type", "submit")
              .class("btn btn-primary")
              .disabled(
                h.isRunning(CreateRole) || h.isRunning(UpdateRole) || Option.isNone(inputOf(draft)),
              )
              .children(Predicate.isNull(roleId) ? "Create role" : "Save role"),
          ),
        );

    const list = () =>
      h.nav
        .attr("aria-label", "All roles")
        .class("stack gap-8 roles-list")
        .children(
          h.ul.children(
            roles.map((role) => {
              const count = botsWith(role.id).length;
              return h.li.key(role.id).children(
                Button(h)
                  .attr("aria-current", role.id === roleId ? "true" : undefined)
                  .class("gap-8 role-item", role.id === roleId && "role-item-active")
                  .on(
                    "click",
                    RolesDialogMessage.Edited({ editing: { roleId: role.id, draft: role } }),
                  )
                  .children(
                    clankerAvatar(h, { seed: role.botName, gear: role.gear, size: "sm" }),
                    h.span.class("clip").children(role.name),
                    h.span
                      .class("role-item-count")
                      .children(count === 1 ? "1 bot" : `${count} bots`),
                  ),
              );
            }),
          ),
          Button(h)
            .class("btn btn-sm", Predicate.isNull(roleId) && "role-new-active")
            .on("click", RolesDialogMessage.Edited({ editing: newRole }))
            .children("+ New role"),
        );

    return DialogFrame(h, {
      key: "roles",
      id: ROLES_DIALOG_ID,
      class: "roles-dialog",
      open,
      title: "Roles",
      note: "Shared by every project. A bot with a role works as the role says now.",
      onClose: () => RolesDialogMessage.Closed(),
      children: [open && h.div.class("roles-body").children(list(), editor())],
    });
  },
});
