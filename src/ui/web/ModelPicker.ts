import { Match, Option, Predicate, Schema, Struct } from "effect";
import type { Html } from "effect/ui/html";
import {
  clampThinkingLevel,
  DEFAULT_CLAUDE_MODEL,
  GEMINI_THINKING_LEVELS,
  type HarnessCatalog,
  isSavedModelMissing,
  resolveEffectiveThinking,
  SUBSCRIPTION_LABELS,
  supportedThinkingForTarget,
} from "../../harness/controlsSchema.ts";
import {
  ClaudeModel,
  ClaudeTarget,
  DEFAULT_THINKING_LEVEL,
  GeminiTarget,
  HarnessTarget,
  OpenCodeTarget,
  ThinkingLevel,
} from "../../harness/schema.ts";
import { Button, Select } from "./parts.ts";

export const THINKING_LABELS: Readonly<Record<ThinkingLevel, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/** What a new bot or chat starts on: our usual Claude model while it's offered, else the first. */
export const defaultTarget = (catalog: HarnessCatalog): HarnessTarget => {
  const { models } = catalog.claude;
  const id = models.some((m) => m.id === DEFAULT_CLAUDE_MODEL) ? undefined : models[0]?.id;
  return ClaudeTarget.make({
    model: Predicate.isUndefined(id) ? DEFAULT_CLAUDE_MODEL : ClaudeModel.make(id),
  });
};

/** `target` with another thinking level; the harness's nearest if it lacks that one. */
const withThinking = (target: HarnessTarget, thinkingLevel: ThinkingLevel): HarnessTarget =>
  Match.value(target).pipe(
    Match.tagsExhaustive({
      Claude: (t) => ClaudeTarget.make({ ...t, thinkingLevel }),
      Gemini: (t) => {
        const level = clampThinkingLevel(thinkingLevel, GEMINI_THINKING_LEVELS);
        const base = Struct.omit(t, ["thinkingLevel"]);
        return Predicate.isUndefined(level)
          ? GeminiTarget.make(base)
          : GeminiTarget.make({ ...base, thinkingLevel: level });
      },
      OpenCode: (t) => OpenCodeTarget.make({ ...t, thinkingLevel }),
    }),
  );

const choiceOf = (tag: HarnessTarget["_tag"], model: string) => `${tag}/${model}`;
const decodeTarget = Schema.decodeUnknownOption(HarnessTarget);

/** The target a choice names, keeping `previous`'s thinking level where it fits. */
const targetOfChoice = (
  value: string,
  catalog: HarnessCatalog,
  previous: HarnessTarget,
): Option.Option<HarnessTarget> => {
  const slash = value.indexOf("/");
  return Option.map(
    decodeTarget({ _tag: value.slice(0, slash), model: value.slice(slash + 1) }),
    (next) => {
      const level = clampThinkingLevel(
        previous.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
        supportedThinkingForTarget(catalog, next),
      );
      return Predicate.isUndefined(level) ||
        (Predicate.isUndefined(previous.thinkingLevel) && level === DEFAULT_THINKING_LEVEL)
        ? next
        : withThinking(next, level);
    },
  );
};

const HARNESSES = [
  { tag: "Claude", harness: "claude" },
  { tag: "Gemini", harness: "gemini" },
  { tag: "OpenCode", harness: "opencode" },
] as const;

/** Picks a model and how hard it thinks. */
export const ModelPicker = <M>(
  h: Html.H<M>,
  options: {
    readonly catalog: HarnessCatalog;
    readonly target: HarnessTarget;
    readonly label: string;
    readonly refreshing: boolean;
    readonly compact?: boolean;
    readonly onPick: (target: HarnessTarget) => M;
    readonly onRefresh: M;
  },
) => {
  const { catalog, target, refreshing, onPick } = options;
  const thinking = resolveEffectiveThinking(catalog, target);
  const option = (value: string, label: string) =>
    h.option.key(value).attr("value", value).children(label);
  return h.div.class(options.compact ? "model-picker-inline" : "model-picker-block").children(
    h.div.class("gap-6 form-row model-picker-row").children(
      h.select
        .attr("aria-label", options.label)
        .value(choiceOf(target._tag, target.model))
        .on("change", ({ value }) =>
          Option.getOrUndefined(Option.map(targetOfChoice(value, catalog, target), onPick)),
        )
        .children(
          HARNESSES.map(({ tag, harness }) => {
            const { _tag, models } = catalog[harness];
            return h.optgroup
              .key(tag)
              .attr("label", SUBSCRIPTION_LABELS[harness])
              .children(
                models.map((m) => option(choiceOf(tag, m.id), m.displayName)),
                target._tag === tag &&
                  !models.some((m) => m.id === target.model) &&
                  option(
                    choiceOf(tag, target.model),
                    _tag === "Ready" ? `${target.model} (no longer offered)` : target.model,
                  ),
              );
          }),
        ),
      thinking.supported.length > 0
        ? Select(h, {
            label: "Thinking",
            value: thinking.effective ?? thinking.saved,
            options: thinking.supported.map(
              (level) => [level, `Thinking: ${THINKING_LABELS[level]}`] as const,
            ),
            onPick: (level) => onPick(withThinking(target, level)),
          })
        : h.select
            .attr("aria-label", "Thinking")
            .disabled(true)
            .value("")
            .children(option("", "Thinking: Off")),
      Button(h)
        .class("btn btn-sm")
        .attr("aria-label", "Refresh models")
        .attr("title", "Refresh model lists from harnesses")
        .disabled(refreshing)
        .on("click", options.onRefresh)
        .children(refreshing ? "…" : "↻"),
    ),
    isSavedModelMissing(catalog, target) &&
      h.p
        .class("model-warn-note")
        .children(`Saved model "${target.model}" is no longer offered by this harness.`),
    thinking.clamped &&
      Predicate.isNotUndefined(thinking.effective) &&
      h.p
        .class("model-hint-note")
        .children(
          `Using ${THINKING_LABELS[thinking.effective]} thinking (${THINKING_LABELS[thinking.saved]} is not supported by this model).`,
        ),
    HARNESSES.map(({ harness }) => {
      const status = catalog[harness];
      return (
        status._tag === "Fallback" &&
        status.fetchedAt > 0 &&
        h.p
          .key(harness)
          .class("model-hint-note")
          .children(`${SUBSCRIPTION_LABELS[harness]}: ${status.reason} (using defaults)`)
      );
    }),
  );
};

/** OpenCode decides on its own which tools need a yes. */
export const openCodeNote = <M>(h: Html.H<M>, target: HarnessTarget) =>
  target._tag === "OpenCode" &&
  h.p
    .class("new-bot-role-summary")
    .children("OpenCode settings control which tools ask for approval.");
