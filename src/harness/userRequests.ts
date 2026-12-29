import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const NonBlankString = Schema.Trimmed.check(Schema.isNonEmpty());
export type NonBlankString = typeof NonBlankString.Type;

const decodeNonBlank = Schema.decodeUnknownOption(NonBlankString);

/** `text` without surrounding whitespace, or none when nothing is left. */
export const trimmedText = (text: string): Option.Option<NonBlankString> =>
  decodeNonBlank(text.trim());

export const ClaudePermissionRule = Schema.Struct({
  toolName: NonBlankString,
  ruleContent: Schema.optionalKey(Schema.String),
});
export type ClaudePermissionRule = typeof ClaudePermissionRule.Type;

export const ClaudeAllowRulesGrant = Schema.TaggedStruct("ClaudeAllowRules", {
  rules: Schema.NonEmptyArray(ClaudePermissionRule),
});
export type ClaudeAllowRulesGrant = typeof ClaudeAllowRulesGrant.Type;

export const ClaudeAddDirectoriesGrant = Schema.TaggedStruct("ClaudeAddDirectories", {
  directories: Schema.NonEmptyArray(NonBlankString),
});
export type ClaudeAddDirectoriesGrant = typeof ClaudeAddDirectoriesGrant.Type;

export const ClaudeAcceptEditsGrant = Schema.TaggedStruct("ClaudeAcceptEdits", {});
export type ClaudeAcceptEditsGrant = typeof ClaudeAcceptEditsGrant.Type;

/**
 * Allows repeats of one ACP call. `subject` identifies it: a shell command with its folder, the
 * file an edit changes, or any other tool with its exact input.
 */
export const AcpAllowCallGrant = Schema.TaggedStruct("AcpAllowCall", {
  kind: NonBlankString,
  subject: NonBlankString,
});
export type AcpAllowCallGrant = typeof AcpAllowCallGrant.Type;

/** Session-scoped permission grant persisted on a `ChatSession` and re-applied on later turns. */
export const SessionGrant = Schema.Union([
  ClaudeAllowRulesGrant,
  ClaudeAddDirectoriesGrant,
  ClaudeAcceptEditsGrant,
  AcpAllowCallGrant,
]);
export type SessionGrant = typeof SessionGrant.Type;

/** Plain-English offer for "Always allow" paired with the exact grants to persist and apply. */
export const AlwaysAllowOffer = Schema.Struct({
  label: NonBlankString,
  grants: Schema.NonEmptyArray(SessionGrant),
});
export type AlwaysAllowOffer = typeof AlwaysAllowOffer.Type;

export const QuestionOption = Schema.Struct({
  label: NonBlankString,
  description: Schema.optionalKey(Schema.String),
});
export type QuestionOption = typeof QuestionOption.Type;

export const QuestionItem = Schema.Struct({
  id: NonBlankString,
  header: Schema.optionalKey(NonBlankString),
  question: NonBlankString,
  options: Schema.Array(QuestionOption),
  multiSelect: Schema.Boolean,
  allowFreeText: Schema.Boolean,
  /** Whether the bot needs an answer; the others can be left empty. */
  required: Schema.Boolean.pipe(
    Schema.withConstructorDefault(Effect.succeed(true)),
    Schema.withDecodingDefaultKey(Effect.succeed(true)),
  ),
});
export type QuestionItem = typeof QuestionItem.Type;

export const DefaultFalse = Schema.Boolean.pipe(
  Schema.withConstructorDefault(Effect.succeed(false)),
  Schema.withDecodingDefaultKey(Effect.succeed(false)),
);

export const ApprovalPrompt = Schema.TaggedStruct("Approval", {
  toolName: NonBlankString,
  input: Schema.Unknown,
  alwaysAllow: Schema.optionalKey(AlwaysAllowOffer),
  /** Whether a reason for denying reaches the bot; ACP has no field for one. */
  takesDenyReason: DefaultFalse,
});
export type ApprovalPrompt = typeof ApprovalPrompt.Type;

export const QuestionPrompt = Schema.TaggedStruct("Question", {
  questions: Schema.NonEmptyArray(QuestionItem),
});
export type QuestionPrompt = typeof QuestionPrompt.Type;

export const PlanPrompt = Schema.TaggedStruct("Plan", {
  plan: NonBlankString,
  /** True only when the user can leave plan mode for this conversation; false for shared read-only roles. */
  canApprove: Schema.Boolean,
});
export type PlanPrompt = typeof PlanPrompt.Type;

/** Discriminated union of every interactive request a running harness can pause for. */
export const HarnessPrompt = Schema.Union([ApprovalPrompt, QuestionPrompt, PlanPrompt]);
export type HarnessPrompt = typeof HarnessPrompt.Type;

export const ApprovalAllow = Schema.TaggedStruct("Allow", {});
export type ApprovalAllow = typeof ApprovalAllow.Type;

export const ApprovalAllowAlways = Schema.TaggedStruct("AllowAlways", {});
export type ApprovalAllowAlways = typeof ApprovalAllowAlways.Type;

export const ApprovalDeny = Schema.TaggedStruct("Deny", {
  reason: Schema.optionalKey(NonBlankString),
});
export type ApprovalDeny = typeof ApprovalDeny.Type;

export const QuestionAnswer = Schema.Struct({
  questionId: NonBlankString,
  selectedLabels: Schema.Array(NonBlankString),
  freeText: Schema.optionalKey(Schema.String),
});
export type QuestionAnswer = typeof QuestionAnswer.Type;

export const QuestionAnswered = Schema.TaggedStruct("Answered", {
  answers: Schema.Array(QuestionAnswer),
});
export type QuestionAnswered = typeof QuestionAnswered.Type;

export const QuestionDismissed = Schema.TaggedStruct("Dismissed", {});
export type QuestionDismissed = typeof QuestionDismissed.Type;

export const PlanApprove = Schema.TaggedStruct("ApprovePlan", {});
export type PlanApprove = typeof PlanApprove.Type;

export const PlanKeepPlanning = Schema.TaggedStruct("KeepPlanning", {
  feedback: Schema.optionalKey(NonBlankString),
});
export type PlanKeepPlanning = typeof PlanKeepPlanning.Type;

export const PlanFinishReadOnly = Schema.TaggedStruct("FinishReadOnly", {});
export type PlanFinishReadOnly = typeof PlanFinishReadOnly.Type;

/** Discriminated union of user resolutions for any `HarnessPrompt`. */
export const UserResponse = Schema.Union([
  ApprovalAllow,
  ApprovalAllowAlways,
  ApprovalDeny,
  QuestionAnswered,
  QuestionDismissed,
  PlanApprove,
  PlanKeepPlanning,
  PlanFinishReadOnly,
]);
export type UserResponse = typeof UserResponse.Type;

/** The same labels, with repeated ones numbered so an answer names exactly one option. */
export const distinctLabels = (
  labels: ReadonlyArray<NonBlankString>,
): ReadonlyArray<NonBlankString> => {
  const isRepeated = (label: string) => labels.filter((other) => other === label).length > 1;
  const used = new Set<string>(labels.filter((label) => !isRepeated(label)));
  return labels.map((label, index) => {
    if (!isRepeated(label)) return label;
    let suffix = index + 1;
    while (used.has(`${label} (${suffix})`)) suffix += 1;
    const numbered = NonBlankString.make(`${label} (${suffix})`);
    used.add(numbered);
    return numbered;
  });
};

const grantKey = (grant: SessionGrant): string => JSON.stringify(grant);

/** Appends `added` grants to `existing`, preserving order and dropping exact duplicates. */
export const mergeSessionGrants = (
  existing: ReadonlyArray<SessionGrant>,
  added: ReadonlyArray<SessionGrant>,
): Array<SessionGrant> => {
  const seen = new Set(existing.map(grantKey));
  const merged = [...existing];
  for (const grant of added) {
    const key = grantKey(grant);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(grant);
    }
  }
  return merged;
};
