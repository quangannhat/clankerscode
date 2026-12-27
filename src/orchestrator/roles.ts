import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  type BotConfig,
  type BotOwnRole,
  type BotRole,
  type BotSettings,
  Role,
  type RoleGear,
  type RoleId,
} from "./schema.ts";

/**
 * The roles a fresh database starts with. They are ordinary roles once
 * stored: edit or delete them like any other.
 */
export const STARTER_ROLES: ReadonlyArray<Role> = Schema.decodeUnknownSync(Schema.Array(Role))([
  {
    id: "lead",
    name: "Lead / Coordinator",
    shortName: "Lead",
    botName: "@lead",
    mode: "default",
    sessionScope: "persistent",
    systemPrompt:
      "You are the technical lead and coordinator. Break goals into clear, minimal tasks, keep session chat replies concise (1-3 lines), and put detailed plans, progress notes, and summaries into task details.",
    gear: { hat: "crown", face: "none", prop: "pointer", back: "none" },
  },
  {
    id: "builder",
    name: "Builder / Implementer",
    shortName: "Builder",
    botName: "@builder",
    mode: "auto",
    sessionScope: "per_task",
    systemPrompt:
      "You are an implementation engineer. Build small, clean vertical slices using strict types and discriminated unions (zero casts). Verify formatting, lint, typecheck, and tests before reporting completion.",
    gear: { hat: "hardhat", face: "none", prop: "hammer", back: "none" },
  },
  {
    id: "reviewer",
    name: "Reviewer (Read-Only)",
    shortName: "Reviewer",
    botName: "@reviewer",
    mode: "plan",
    sessionScope: "per_run",
    systemPrompt:
      "You are a strict read-only code and architecture reviewer. Never modify files. Focus on real bugs, race conditions, lifecycle flaws, and illegal representable states, citing exact file paths and line numbers.",
    gear: { hat: "none", face: "monocle", prop: "magnifier", back: "none" },
  },
  {
    id: "researcher",
    name: "Researcher / Explorer",
    shortName: "Researcher",
    botName: "@researcher",
    mode: "plan",
    sessionScope: "per_run",
    systemPrompt:
      "You are a read-only codebase researcher. Map modules, interfaces, and architectural trade-offs concisely so the team can decide the simplest design before writing code.",
    gear: { hat: "mortarboard", face: "none", prop: "flask", back: "none" },
  },
  {
    id: "qa",
    name: "QA / Test Engineer",
    shortName: "QA",
    botName: "@qa",
    mode: "auto",
    sessionScope: "per_task",
    systemPrompt:
      "You are a QA and test engineer. Write focused contract, edge-case, and regression tests that prove real behavior across failure, cancellation, and concurrency boundaries.",
    gear: { hat: "none", face: "none", prop: "clipboard", back: "net" },
  },
]);

export const NO_GEAR: RoleGear = { hat: "none", face: "none", prop: "none", back: "none" };

/** The shared role a bot has, if it has one and it still exists. */
export const sharedRoleOf = (
  bot: { readonly role: BotRole },
  roles: ReadonlyMap<RoleId, Role>,
): Option.Option<Role> =>
  Match.value(bot.role).pipe(
    Match.tagsExhaustive({
      Shared: ({ roleId }) => Option.fromUndefinedOr(roles.get(roleId)),
      Own: () => Option.none(),
    }),
  );

export const settingsOfRole = (role: Role | typeof BotOwnRole.Type): BotSettings => ({
  mode: role.mode,
  sessionScope: role.sessionScope,
  systemPrompt: role.systemPrompt,
});

/** How a bot runs: its shared role's settings as they are now, or its own. None if its role is gone. */
export const botSettings = (
  bot: BotConfig,
  roles: ReadonlyMap<RoleId, Role>,
): Option.Option<BotSettings> =>
  Match.value(bot.role).pipe(
    Match.tagsExhaustive({
      Own: (own) => Option.some(settingsOfRole(own)),
      Shared: ({ roleId }) => Option.map(Option.fromUndefinedOr(roles.get(roleId)), settingsOfRole),
    }),
  );

/** What a bot wears: its shared role's gear; a bot with its own settings wears none. */
export const botGear = (bot: BotConfig, roles: ReadonlyMap<RoleId, Role>): RoleGear =>
  Option.match(sharedRoleOf(bot, roles), { onNone: () => NO_GEAR, onSome: (role) => role.gear });
