import * as Schema from "effect/Schema";

export const NonBlankString = Schema.Trimmed.check(Schema.isNonEmpty());
export type NonBlankString = typeof NonBlankString.Type;

export const SessionId = Schema.NonEmptyString.pipe(Schema.brand("SessionId"));
export type SessionId = typeof SessionId.Type;

export const ToolCallId = Schema.NonEmptyString.pipe(Schema.brand("ToolCallId"));
export type ToolCallId = typeof ToolCallId.Type;

export const SubagentId = Schema.NonEmptyString.pipe(Schema.brand("SubagentId"));
export type SubagentId = typeof SubagentId.Type;

export const HarnessId = Schema.Literals(["claude", "gemini", "opencode"]);
export type HarnessId = typeof HarnessId.Type;

/** Harnesses that report how much of a subscription is used. OpenCode doesn't. */
export const UsageHarnessId = Schema.Literals(["claude", "gemini"]);
export type UsageHarnessId = typeof UsageHarnessId.Type;

export const ClaudeModel = NonBlankString.pipe(Schema.brand("ClaudeModel"));
export type ClaudeModel = typeof ClaudeModel.Type;

export const GeminiModel = NonBlankString.pipe(Schema.brand("GeminiModel"));
export type GeminiModel = typeof GeminiModel.Type;

export const ClaudeThinkingLevel = Schema.Literals(["low", "medium", "high", "xhigh", "max"]);
export type ClaudeThinkingLevel = typeof ClaudeThinkingLevel.Type;

export const GeminiThinkingLevel = Schema.Literals(["low", "medium", "high", "xhigh"]);
export type GeminiThinkingLevel = typeof GeminiThinkingLevel.Type;

export const ThinkingLevel = Schema.Literals(["low", "medium", "high", "xhigh", "max"]);
export type ThinkingLevel = typeof ThinkingLevel.Type;

export const DEFAULT_THINKING_LEVEL: GeminiThinkingLevel = "medium";

export const ClaudeTarget = Schema.TaggedStruct("Claude", {
  model: ClaudeModel,
  thinkingLevel: Schema.optionalKey(ClaudeThinkingLevel),
  sessionId: Schema.optionalKey(SessionId),
});
export type ClaudeTarget = typeof ClaudeTarget.Type;

export const GeminiTarget = Schema.TaggedStruct("Gemini", {
  model: GeminiModel,
  thinkingLevel: Schema.optionalKey(GeminiThinkingLevel),
  sessionId: Schema.optionalKey(SessionId),
});
export type GeminiTarget = typeof GeminiTarget.Type;

export const OpenCodeModel = Schema.Union([
  Schema.Literal("default"),
  NonBlankString.check(Schema.isPattern(/^[^/\s]+\/[^/\s]+(?:\/[^/\s]+)*$/)),
]);

export const OpenCodeTarget = Schema.TaggedStruct("OpenCode", {
  model: OpenCodeModel,
  thinkingLevel: Schema.optionalKey(ThinkingLevel),
  sessionId: Schema.optionalKey(SessionId),
});
export type OpenCodeTarget = typeof OpenCodeTarget.Type;

export const HarnessTarget = Schema.Union([ClaudeTarget, GeminiTarget, OpenCodeTarget]);
export type HarnessTarget = typeof HarnessTarget.Type;

export const PermissionMode = Schema.Literals(["plan", "default", "auto"]);
export type PermissionMode = typeof PermissionMode.Type;

export const ApprovalDecision = Schema.Literals(["allow", "deny"]);
export type ApprovalDecision = typeof ApprovalDecision.Type;

export const ApprovalPrompt = Schema.Struct({
  toolName: NonBlankString,
  input: Schema.Unknown,
});
export type ApprovalPrompt = typeof ApprovalPrompt.Type;

/**
 * A Streamable-HTTP MCP server attached to a single turn. Tools listed in
 * `trustedTools` are auto-approved by adapters, even in `plan` mode, because
 * they are the orchestrator's own control-plane tools (status reports, delegation).
 */
export const McpServerSpec = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]*$/)),
  url: NonBlankString,
  headers: Schema.Record(Schema.String, Schema.String),
  trustedTools: Schema.Array(NonBlankString),
});
export type McpServerSpec = typeof McpServerSpec.Type;

/**
 * How much a session loads at startup. Settings, permission rules and project
 * instructions always apply.
 * - `slim`: core coding tools only and no personal connectors, for delegated workers.
 * - `full`: every tool and connector the user has.
 *
 * Only Claude honours it; `agy` and OpenCode have no equivalent.
 */
export const SessionSetup = Schema.Literals(["slim", "full"]);
export type SessionSetup = typeof SessionSetup.Type;

export const TurnRequest = Schema.Struct({
  target: HarnessTarget,
  prompt: NonBlankString,
  cwd: NonBlankString,
  mode: PermissionMode,
  setup: SessionSetup,
  systemPrompt: Schema.optionalKey(NonBlankString),
  /** Empty when the turn gets no MCP servers. */
  mcpServers: Schema.Array(McpServerSpec),
});
export type TurnRequest = typeof TurnRequest.Type;

export const ClaudeForkRequest = Schema.TaggedStruct("Claude", {
  sessionId: SessionId,
  cwd: NonBlankString,
  title: Schema.optionalKey(NonBlankString),
});
export type ClaudeForkRequest = typeof ClaudeForkRequest.Type;

export const GeminiForkRequest = Schema.TaggedStruct("Gemini", {
  sessionId: SessionId,
  cwd: NonBlankString,
  systemPrompt: Schema.optionalKey(NonBlankString),
});
export type GeminiForkRequest = typeof GeminiForkRequest.Type;

export const OpenCodeForkRequest = Schema.TaggedStruct("OpenCode", {
  sessionId: SessionId,
  cwd: NonBlankString,
});
export type OpenCodeForkRequest = typeof OpenCodeForkRequest.Type;

export const ForkRequest = Schema.Union([
  ClaudeForkRequest,
  GeminiForkRequest,
  OpenCodeForkRequest,
]);
export type ForkRequest = typeof ForkRequest.Type;

export const SessionReady = Schema.TaggedStruct("SessionReady", {
  sessionId: SessionId,
});
export type SessionReady = typeof SessionReady.Type;

export const TextDelta = Schema.TaggedStruct("TextDelta", {
  text: Schema.String,
});
export type TextDelta = typeof TextDelta.Type;

export const ToolStarted = Schema.TaggedStruct("ToolStarted", {
  toolCallId: ToolCallId,
  name: Schema.NonEmptyString,
  input: Schema.Unknown,
});
export type ToolStarted = typeof ToolStarted.Type;

export const ToolSucceeded = Schema.TaggedStruct("ToolSucceeded", {
  toolCallId: ToolCallId,
  detail: Schema.optionalKey(Schema.String),
});
export type ToolSucceeded = typeof ToolSucceeded.Type;

export const ToolFailed = Schema.TaggedStruct("ToolFailed", {
  toolCallId: ToolCallId,
  error: Schema.String,
});
export type ToolFailed = typeof ToolFailed.Type;

/** A helper the harness runs natively inside a turn, as last reported by the harness. */
export const Subagent = Schema.Struct({
  id: SubagentId,
  description: Schema.NonEmptyString,
  status: Schema.Literals(["running", "completed", "failed", "stopped"]),
  totalTokens: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type Subagent = typeof Subagent.Type;

export const SubagentUpdated = Schema.TaggedStruct("SubagentUpdated", { subagent: Subagent });
export type SubagentUpdated = typeof SubagentUpdated.Type;

export const ContextUsage = Schema.Struct({
  usedTokens: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  maxTokens: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
});
export type ContextUsage = typeof ContextUsage.Type;

export const ContextUsageUpdated = Schema.TaggedStruct("ContextUsageUpdated", {
  usage: ContextUsage,
});
export type ContextUsageUpdated = typeof ContextUsageUpdated.Type;

/** The harness summarised its history to save space, so earlier messages may be lost. */
export const ContextCompacted = Schema.TaggedStruct("ContextCompacted", {});
export type ContextCompacted = typeof ContextCompacted.Type;

/** Live rate-limit window reported by a harness during a run. */
export const UsageWindow = Schema.Struct({
  id: NonBlankString,
  label: NonBlankString,
  /** Percentage of the window used, 0 to 100. */
  usedPercent: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  /** Epoch milliseconds when this window resets, if known. */
  resetsAt: Schema.optionalKey(Schema.Finite),
  /** True when the harness explicitly reported this window as rejected / hit. */
  limitHit: Schema.Boolean,
});
export type UsageWindow = typeof UsageWindow.Type;

export const RateLimitUpdated = Schema.TaggedStruct("RateLimitUpdated", {
  harness: UsageHarnessId,
  window: UsageWindow,
});
export type RateLimitUpdated = typeof RateLimitUpdated.Type;

/** The last event of a turn, once any background subagents have reported back too. */
export const TurnCompleted = Schema.TaggedStruct("TurnCompleted", {
  sessionId: SessionId,
  costUsd: Schema.optionalKey(Schema.Finite),
});
export type TurnCompleted = typeof TurnCompleted.Type;

export const HarnessEvent = Schema.Union([
  SessionReady,
  TextDelta,
  ToolStarted,
  ToolSucceeded,
  ToolFailed,
  SubagentUpdated,
  ContextUsageUpdated,
  ContextCompacted,
  RateLimitUpdated,
  TurnCompleted,
]);
export type HarnessEvent = typeof HarnessEvent.Type;

export class StartupFailed extends Schema.TaggedError<StartupFailed>()("StartupFailed", {
  harness: HarnessId,
  message: Schema.String,
}) {}

export class TurnFailed extends Schema.TaggedError<TurnFailed>()("TurnFailed", {
  harness: HarnessId,
  message: Schema.String,
}) {}

export class InvalidConfig extends Schema.TaggedError<InvalidConfig>()("InvalidConfig", {
  harness: HarnessId,
  message: Schema.String,
}) {}

export class HarnessError extends Schema.TaggedError<HarnessError>()("HarnessError", {
  reason: Schema.Union([StartupFailed, TurnFailed, InvalidConfig]),
}) {}
