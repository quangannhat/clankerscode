import * as Schema from "effect/Schema";
import type { PermissionMode } from "../harness/schema.ts";

export const BotRolePresetId = Schema.Literals(["lead", "builder", "reviewer", "researcher", "qa"]);
export type BotRolePresetId = typeof BotRolePresetId.Type;

export interface BotRolePreset {
  readonly id: BotRolePresetId;
  readonly label: string;
  readonly defaultName: string;
  readonly mode: PermissionMode;
  readonly systemPrompt: string;
}

const BOT_ROLE_PRESET_MAP: Record<BotRolePresetId, BotRolePreset> = {
  lead: {
    id: "lead",
    label: "Lead / Coordinator",
    defaultName: "@lead",
    mode: "default",
    systemPrompt:
      "You are the technical lead and coordinator. Break goals into clear, minimal tasks, keep session chat replies concise (1-3 lines), and put detailed plans, progress notes, and summaries into task details.",
  },
  builder: {
    id: "builder",
    label: "Builder / Implementer",
    defaultName: "@builder",
    mode: "default",
    systemPrompt:
      "You are an implementation engineer. Build small, clean vertical slices using strict types and discriminated unions (zero casts). Verify formatting, lint, typecheck, and tests before reporting completion.",
  },
  reviewer: {
    id: "reviewer",
    label: "Reviewer (Read-Only)",
    defaultName: "@reviewer",
    mode: "plan",
    systemPrompt:
      "You are a strict read-only code and architecture reviewer. Never modify files. Focus on real bugs, race conditions, lifecycle flaws, and illegal representable states, citing exact file paths and line numbers.",
  },
  researcher: {
    id: "researcher",
    label: "Researcher / Explorer",
    defaultName: "@researcher",
    mode: "plan",
    systemPrompt:
      "You are a read-only codebase researcher. Map modules, interfaces, and architectural trade-offs concisely so the team can decide the simplest design before writing code.",
  },
  qa: {
    id: "qa",
    label: "QA / Test Engineer",
    defaultName: "@qa",
    mode: "default",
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
