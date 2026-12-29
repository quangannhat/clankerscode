import { Layer, Match, Option, Predicate, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { DialogTrigger } from "effect/ui/kit";
import { HarnessCatalog } from "../../harness/controlsSchema.ts";
import { HarnessTarget, NonBlankString, PermissionMode } from "../../harness/schema.ts";
import { trimmedText } from "../../harness/userRequests.ts";
import { NO_GEAR } from "../../orchestrator/roles.ts";
import {
  BotConfig,
  BotOwnRole,
  BotSharedRole,
  ChatSession,
  CreateChatSessionInput,
  ProjectId,
  Role,
} from "../../orchestrator/schema.ts";
import { slugifyId } from "../ControlPlaneLogic.ts";
import { callServer } from "../OrchestratorClient.ts";
import { clankerAvatar } from "./ClankerAvatar.ts";
import { defaultTarget, ModelPicker, openCodeNote } from "./ModelPicker.ts";
import { Button, DialogFrame, ErrorNote, Select, WORKER_SETUPS } from "./parts.ts";
import { ROLES_DIALOG_ID } from "./RolesDialog.ts";

export const CREATE_DIALOG_ID = "create-dialog";

export class RegisterBot extends Command.Service<RegisterBot>()("clankerscode/ui/RegisterBot", {
  args: { bot: BotConfig },
  success: Schema.Void,
  error: Schema.String,
}) {
  static readonly layer = this.toLayer(callServer((client, { bot }) => client.RegisterBot(bot)));
}

export class CreateChatSession extends Command.Service<CreateChatSession>()(
  "clankerscode/ui/CreateChatSession",
  { args: { input: CreateChatSessionInput }, success: ChatSession, error: Schema.String },
) {
  static readonly layer = this.toLayer(
    callServer((client, { input }) => client.CreateChatSession(input)),
  );
}

export const CreateDialogLayer = Layer.mergeAll(RegisterBot.layer, CreateChatSession.layer);

/** The new bot's role: a shared one, or settings for it alone. */
const FormRole = Schema.Union([
  BotSharedRole,
  Schema.TaggedStruct("Own", {
    mode: PermissionMode,
    workerSetup: BotOwnRole.fields.workerSetup,
    systemPrompt: Schema.String,
  }),
]);
type FormRole = typeof FormRole.Type;

const BotForm = Schema.TaggedStruct("Bot", {
  name: Schema.String,
  target: HarnessTarget,
  role: FormRole,
  /** The face picked; null keeps the automatic one, seeded by the bot id. */
  avatarSeed: Schema.NullOr(NonBlankString),
  /** Unique to this opening of the form, so no two forms offer the same faces. */
  avatarNonce: NonBlankString,
  /** Which batch of faces is offered; Shuffle moves to the next. */
  avatarRound: Schema.Int,
});
type BotForm = typeof BotForm.Type;

const OneOffForm = Schema.TaggedStruct("OneOff", {
  title: Schema.String,
  target: HarnessTarget,
  mode: PermissionMode,
});
type OneOffForm = typeof OneOffForm.Type;

const ChooseType = Schema.TaggedStruct("ChooseType", {});
const Step = Schema.Union([ChooseType, BotForm, OneOffForm]);
const firstStep = ChooseType.make({});

/** A role's settings as the bot's own, to change from there. */
const ownFrom = (role: Role | undefined): FormRole => ({
  _tag: "Own",
  mode: role?.mode ?? "default",
  workerSetup: role?.workerSetup ?? "slim",
  systemPrompt: role?.systemPrompt ?? "",
});

/** A blank prompt means none; the harness's own default applies. */
const ownRoleOf = ({ mode, workerSetup, systemPrompt }: Extract<FormRole, { _tag: "Own" }>) =>
  Option.match(trimmedText(systemPrompt), {
    onNone: () => BotOwnRole.make({ mode, workerSetup }),
    onSome: (prompt) => BotOwnRole.make({ mode, workerSetup, systemPrompt: prompt }),
  });

/**
 * Faces in a picker batch, from the form's nonce and round so the view stays pure. Ids
 * never contain ".", so a picked face can't equal another bot's automatic (id-seeded) one.
 */
const facesOf = (form: BotForm): ReadonlyArray<NonBlankString> =>
  Array.from({ length: 5 }, (_, i) =>
    NonBlankString.make(`face.${form.avatarNonce}.${form.avatarRound}.${i}`),
  );

/** The id a new bot gets from its name; empty while the name has no usable characters. */
const botIdOf = (projectId: ProjectId, name: string): string => {
  const slug = slugifyId(name);
  return slug.length > 0 ? `${projectId}-${slug}` : "";
};

const automaticFace = (projectId: ProjectId, name: string): string =>
  botIdOf(projectId, name) || `${projectId}-new-bot`;

const unusedId = (base: string, taken: ReadonlyArray<string>): string => {
  if (base.length === 0 || !taken.includes(base)) return base;
  let n = 2;
  while (taken.includes(`${base}-${n}`)) n++;
  return `${base}-${n}`;
};

const decodeBot = Schema.decodeUnknownOption(BotConfig);
const decodeSession = Schema.decodeUnknownOption(CreateChatSessionInput);

export const CreateDialogMessage = UiSchema.TaggedEnum({
  Changed: { step: Step },
  Submitted: {},
  Registered: { bot: BotConfig },
  Started: { session: ChatSession },
  Failed: { message: Schema.String },
  /** Roles changed; `previous` still has what a role that's gone said. */
  ChangedRoles: { previous: Schema.Array(Role) },
  Closed: {},
  ClickedRoles: {},
  ClickedRefreshModels: {},
});

export const CreateDialogEvents = UiSchema.TaggedEnum({
  BotRegistered: { bot: BotConfig },
  SessionCreated: { session: ChatSession },
  Closed: {},
  OpenedRoles: {},
  RefreshedModels: {},
  /** For the banner every page shares; null clears it. */
  Reported: { error: Schema.NullOr(Schema.String) },
});
const reported = (error: string | null) => CreateDialogEvents.Reported({ error });
const onFailure = (message: string) => CreateDialogMessage.Failed({ message });

/** The role picker's value for "its own settings"; role ids are never this. */
const OWN_ROLE = "__own__";
const lowercaseModes = [
  ["default", "default"],
  ["auto", "auto"],
  ["plan", "plan"],
] as const;

/** Adds a bot or a one-off chat to a project. It stays mounted, so creating outlives closing it. */
export const CreateDialog = Html.component({
  name: "CreateDialog",
  props: Schema.Struct({
    /** Null while closed. */
    project: Schema.NullOr(Schema.Struct({ id: ProjectId, name: Schema.String })),
    roles: Schema.Array(Role),
    /** Ids a new bot can't have. */
    takenBotIds: Schema.Array(Schema.String),
    catalog: HarnessCatalog,
    refreshingModels: Schema.Boolean,
    rolesOpen: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  model: Step,
  message: CreateDialogMessage,
  events: CreateDialogEvents,
}).make({
  init: () => firstStep,
  onPropsChange: (props, previous) => {
    if (props.project?.id !== previous.project?.id) {
      return CreateDialogMessage.Changed({ step: firstStep });
    }
    return props.roles === previous.roles
      ? undefined
      : CreateDialogMessage.ChangedRoles({ previous: previous.roles });
  },
  update: {
    Changed: ($, { step }) => $.set(step).emit(reported(null)),
    Submitted: ($) => {
      const { project, takenBotIds } = $.props;
      if (Predicate.isNull(project)) return $.model;
      const projectId = project.id;
      return Match.value($.model).pipe(
        Match.tagsExhaustive({
          ChooseType: () => $.model,
          Bot: ({ name, target, role, avatarSeed }) => {
            const bot = decodeBot({
              id: unusedId(botIdOf(projectId, name), takenBotIds),
              projectId,
              name: name.trim(),
              target,
              role: role._tag === "Shared" ? role : ownRoleOf(role),
              avatarSeed: avatarSeed ?? automaticFace(projectId, name),
            });
            return Option.match(bot, {
              onNone: () =>
                $.emit(reported("Invalid bot configuration. Check bot name and model.")),
              onSome: (bot) =>
                $.emit(reported(null)).run(
                  RegisterBot.make({ bot }).pipe(
                    Command.match({
                      onSuccess: () => CreateDialogMessage.Registered({ bot }),
                      onFailure,
                    }),
                  ),
                ),
            });
          },
          OneOff: ({ title, target, mode }) =>
            Option.match(
              decodeSession({ projectId, title: title.trim() || "Quick chat", target, mode }),
              {
                onNone: () => $.emit(reported("Invalid session configuration.")),
                onSome: (input) =>
                  $.emit(reported(null)).run(
                    CreateChatSession.make({ input }).pipe(
                      Command.match({
                        onSuccess: (session) => CreateDialogMessage.Started({ session }),
                        onFailure,
                      }),
                    ),
                  ),
              },
            ),
        }),
      );
    },
    Registered: ($, { bot }) => $.emit(CreateDialogEvents.BotRegistered({ bot })),
    Started: ($, { session }) => $.emit(CreateDialogEvents.SessionCreated({ session })),
    Failed: ($, { message }) => $.emit(reported(message)),
    // A form whose role is gone keeps what that role said, as the bot's own
    // settings, so it never quietly becomes another role.
    ChangedRoles: ($, { previous }) => {
      const form = $.model;
      if (form._tag !== "Bot" || form.role._tag !== "Shared") return form;
      const { roleId } = form.role;
      return $.props.roles.some((r) => r.id === roleId)
        ? form
        : { ...form, role: ownFrom(previous.find((r) => r.id === roleId)) };
    },
    Closed: ($) => $.emit(CreateDialogEvents.Closed()),
    ClickedRoles: ($) => $.emit(CreateDialogEvents.OpenedRoles()),
    ClickedRefreshModels: ($) => $.emit(CreateDialogEvents.RefreshedModels()),
  },
  view: (h, model) => {
    const { project, roles, takenBotIds, catalog, error } = h.props;
    const change = (step: typeof Step.Type) => CreateDialogMessage.Changed({ step });

    const newBot = (projectId: ProjectId): BotForm => {
      const [role] = roles;
      return {
        _tag: "Bot",
        name: role?.botName ?? "",
        target: defaultTarget(catalog),
        role: role ? BotSharedRole.make({ roleId: role.id }) : ownFrom(undefined),
        avatarSeed: null,
        // Taken ids only grow, so each form gets fresh faces.
        avatarNonce: NonBlankString.make(`${projectId}.${takenBotIds.length}`),
        avatarRound: 0,
      };
    };
    const newChat = (): OneOffForm => ({
      _tag: "OneOff",
      title: "",
      target: defaultTarget(catalog),
      mode: "default",
    });

    const typeCard = (step: typeof Step.Type, title: string, chip: string, description: string) =>
      Button(h)
        .class("stack gap-6 create-type-card")
        .on("click", change(step))
        .children(
          h.div
            .class("split gap-8")
            .children(
              h.span.class("create-type-title").children(title),
              h.span.class("chip").children(chip),
            ),
          h.p.class("create-type-desc").children(description),
        );

    const modelPicker = (form: BotForm | OneOffForm, label: string) =>
      ModelPicker(h, {
        catalog,
        target: form.target,
        label,
        refreshing: h.props.refreshingModels,
        onPick: (target) => change({ ...form, target }),
        onRefresh: CreateDialogMessage.ClickedRefreshModels(),
      });

    const footer = (label: string, creating: boolean) =>
      h.footer
        .class("split gap-12 create-dialog-foot")
        .children(
          Button(h).class("btn").on("click", change(firstStep)).children("← Back"),
          h.div
            .class("row wrap gap-8")
            .children(
              Button(h).class("btn").on("click", CreateDialogMessage.Closed()).children("Cancel"),
              h.button
                .attr("type", "submit")
                .class("btn btn-primary")
                .disabled(creating)
                .children(label),
            ),
        );

    /** The automatic face (from the bot's name), or one of a shuffled batch. */
    const facePicker = (projectId: ProjectId, form: BotForm, role: Role | undefined) => {
      const faces = [null, ...facesOf(form)];
      // Native radios: one tab stop and arrow keys for free; the face is the label.
      return h.fieldset.class("stack gap-6 avatar-picker").children(
        h.div.class("split").children(
          h.legend.class("eyebrow avatar-picker-label").children("Face"),
          Button(h)
            .class("btn btn-sm")
            .attr("aria-label", "Shuffle faces")
            // A picked face from the old batch would vanish from view, so fall back to automatic.
            .on("click", change({ ...form, avatarRound: form.avatarRound + 1, avatarSeed: null }))
            .children("Shuffle"),
        ),
        h.div.class("gap-2 avatar-options").children(
          faces.map((face, i) =>
            h.label
              .key(`face-option-${i}`)
              .class("avatar-option", face === form.avatarSeed && "avatar-option-picked")
              .children(
                h.input
                  .attr("type", "radio")
                  .attr("name", `face-${form.avatarNonce}`)
                  .attr("aria-label", i === 0 ? "Automatic face" : `Face ${i}`)
                  .class("visually-hidden")
                  .checked(face === form.avatarSeed)
                  .on("change", () => change({ ...form, avatarSeed: face })),
                clankerAvatar(h, {
                  seed: face ?? automaticFace(projectId, form.name),
                  gear: role?.gear ?? NO_GEAR,
                  size: "md",
                }),
              ),
          ),
        ),
      );
    };

    const botForm = (projectId: ProjectId, form: BotForm) => {
      const { role: own } = form;
      const roleId = own._tag === "Shared" ? own.roleId : undefined;
      const role = roles.find((r) => r.id === roleId);
      const pickRole = (picked: string) => {
        const next = roles.find((r) => r.id === picked);
        if (!next) return change(own._tag === "Own" ? form : { ...form, role: ownFrom(role) });
        // A name you typed stays; one a role suggested follows the new role.
        const typed = form.name.trim();
        const suggested = typed.length === 0 || roles.some((r) => r.botName === typed);
        return change({
          ...form,
          name: suggested ? next.botName : form.name,
          role: BotSharedRole.make({ roleId: next.id }),
        });
      };
      return h.form
        .class("stack gap-10 create-dialog-form")
        .on("submit", CreateDialogMessage.Submitted())
        .children(
          h.input
            .attr("aria-label", "Bot name")
            .attr("placeholder", "Bot name (e.g. @builder)")
            .value(form.name)
            .on("input", ({ value }) => change({ ...form, name: value })),
          facePicker(projectId, form, role),
          modelPicker(form, "Model"),
          openCodeNote(h, form.target),
          h.div.class("gap-6 form-row").children(
            Select(h, {
              label: "Role",
              value: roleId ?? OWN_ROLE,
              options: [
                ...roles.map((r): readonly [string, string] => [r.id, r.name]),
                [OWN_ROLE, "Its own settings…"],
              ],
              onPick: pickRole,
            }),
            DialogTrigger(h, {
              element: h.button.class("btn btn-sm"),
              props: { open: h.props.rolesOpen, popupId: ROLES_DIALOG_ID },
              onPress: CreateDialogMessage.ClickedRoles(),
            }).children("Edit roles"),
          ),
          role &&
            h.p
              .attr("aria-label", "Role summary")
              .class("new-bot-role-summary")
              .children(
                form.target._tag === "OpenCode"
                  ? `Mode: ${role.mode}. `
                  : role.mode === "plan"
                    ? "Read-only. "
                    : "Can edit. ",
                role.systemPrompt,
              ),
          own._tag === "Own" &&
            h.div.class("stack gap-8").children(
              h.div.class("gap-6 form-row").children(
                Select(h, {
                  label: "Mode",
                  value: own.mode,
                  options: lowercaseModes,
                  onPick: (mode) => change({ ...form, role: { ...own, mode } }),
                }),
                form.target._tag === "Claude" &&
                  Select(h, {
                    label: "Workers load",
                    value: own.workerSetup,
                    options: WORKER_SETUPS.map(
                      ([value, label]) => [value, `Workers load: ${label}`] as const,
                    ),
                    onPick: (workerSetup) => change({ ...form, role: { ...own, workerSetup } }),
                  }),
              ),
              h.textarea
                .attr("aria-label", "Role instructions")
                .attr("placeholder", "Initial instructions / role (optional)...")
                .attr("rows", "3")
                .value(own.systemPrompt)
                .on("input", ({ value }) =>
                  change({ ...form, role: { ...own, systemPrompt: value } }),
                ),
            ),
          ErrorNote(h, error),
          footer("Create Bot", h.isRunning(RegisterBot)),
        );
    };

    const chatForm = (projectName: string, form: OneOffForm) =>
      h.form
        .attr("aria-label", `New one-off chat in ${projectName}`)
        .class("stack gap-10 create-dialog-form")
        .on("submit", CreateDialogMessage.Submitted())
        .children(
          h.input
            .attr("aria-label", "Chat title")
            .attr("placeholder", "One-off chat title (optional)")
            .value(form.title)
            .on("input", ({ value }) => change({ ...form, title: value })),
          modelPicker(form, "Chat model"),
          Select(h, {
            label: "Chat mode",
            value: form.mode,
            options: lowercaseModes,
            onPick: (mode) => change({ ...form, mode }),
          }),
          openCodeNote(h, form.target),
          ErrorNote(h, error),
          footer("Start Chat", h.isRunning(CreateChatSession)),
        );

    const shown =
      project &&
      Match.value(model).pipe(
        Match.tagsExhaustive({
          ChooseType: () => ({
            step: "Step 1 of 2",
            title: `New in ${project.name}`,
            note: "Pick a bot to come back to, or a one-off chat.",
            body: h.div
              .class("stack gap-10 create-type-grid")
              .children(
                typeCard(
                  newBot(project.id),
                  "Bot",
                  "Named",
                  "Keeps one ongoing conversation. Tasks you hand it continue there, or start a fresh worker.",
                ),
                typeCard(
                  newChat(),
                  "One-off chat",
                  "Standalone",
                  "Quick standalone conversation separate from your bots' context. Archive anytime.",
                ),
              ),
          }),
          Bot: (form) => ({
            step: "Step 2 of 2",
            title: "New bot",
            note: "Keeps one ongoing conversation until you reset it.",
            body: botForm(project.id, form),
          }),
          OneOff: (form) => ({
            step: "Step 2 of 2",
            title: "New one-off chat",
            note: "Standalone session separate from your bots' context.",
            body: chatForm(project.name, form),
          }),
        }),
      );
    return DialogFrame(h, {
      key: "create",
      id: CREATE_DIALOG_ID,
      class: "create-dialog",
      open: Predicate.isNotNull(project),
      step: shown?.step ?? "",
      title: shown?.title ?? "",
      note: shown?.note ?? "",
      onClose: () => CreateDialogMessage.Closed(),
      children: [shown?.body],
    });
  },
});
