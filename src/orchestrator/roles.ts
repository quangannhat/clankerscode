import * as Schema from "effect/Schema";
import type { PermissionMode } from "../harness/schema.ts";
import type { SessionScope } from "./schema.ts";

export const BotRolePresetId = Schema.Literals(["lead", "builder", "reviewer", "researcher", "qa"]);
export type BotRolePresetId = typeof BotRolePresetId.Type;

export interface BotRolePreset {
  readonly id: BotRolePresetId;
  readonly label: string;
  /** One word for tight spots such as a bot card. */
  readonly shortLabel: string;
  readonly defaultName: string;
  readonly mode: PermissionMode;
  readonly sessionScope: SessionScope;
  readonly systemPrompt: string;
}

const BOT_ROLE_PRESET_MAP: Record<BotRolePresetId, BotRolePreset> = {
  lead: {
    id: "lead",
    shortLabel: "Lead",
    label: "Lead / Coordinator",
    defaultName: "@lead",
    mode: "default",
    sessionScope: "persistent",
    systemPrompt:
      "You are the technical lead and coordinator. Break goals into clear, minimal tasks, keep session chat replies concise (1-3 lines), and put detailed plans, progress notes, and summaries into task details.",
  },
  builder: {
    id: "builder",
    shortLabel: "Builder",
    label: "Builder / Implementer",
    defaultName: "@builder",
    mode: "auto",
    sessionScope: "per_task",
    systemPrompt:
      "You are an implementation engineer. Build small, clean vertical slices using strict types and discriminated unions (zero casts). Verify formatting, lint, typecheck, and tests before reporting completion.",
  },
  reviewer: {
    id: "reviewer",
    shortLabel: "Reviewer",
    label: "Reviewer (Read-Only)",
    defaultName: "@reviewer",
    mode: "plan",
    sessionScope: "per_run",
    systemPrompt:
      "You are a strict read-only code and architecture reviewer. Never modify files. Focus on real bugs, race conditions, lifecycle flaws, and illegal representable states, citing exact file paths and line numbers.",
  },
  researcher: {
    id: "researcher",
    shortLabel: "Researcher",
    label: "Researcher / Explorer",
    defaultName: "@researcher",
    mode: "plan",
    sessionScope: "per_run",
    systemPrompt:
      "You are a read-only codebase researcher. Map modules, interfaces, and architectural trade-offs concisely so the team can decide the simplest design before writing code.",
  },
  qa: {
    id: "qa",
    shortLabel: "QA",
    label: "QA / Test Engineer",
    defaultName: "@qa",
    mode: "auto",
    sessionScope: "per_task",
    systemPrompt:
      "You are a QA and test engineer. Write focused contract, edge-case, and regression tests that prove real behavior across failure, cancellation, and concurrency boundaries.",
  },
};

export const BOT_ROLE_PRESETS: ReadonlyArray<BotRolePreset> = BotRolePresetId.literals.map(
  (id) => BOT_ROLE_PRESET_MAP[id],
);

export const getBotRolePreset = (id: BotRolePresetId): BotRolePreset => BOT_ROLE_PRESET_MAP[id];

export const isPresetDefaultName = (name: string): boolean =>
  BOT_ROLE_PRESETS.some((preset) => preset.defaultName === name);

/**
 * The preset a bot was created from. Bots store their role text, not the preset
 * id, so this matches on the text; an edited role is no longer a preset.
 */
export const presetForPrompt = (systemPrompt: string | undefined): BotRolePreset | undefined =>
  BOT_ROLE_PRESETS.find((preset) => preset.systemPrompt === systemPrompt);
