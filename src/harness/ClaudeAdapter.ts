import {
  forkSession as sdkForkSession,
  query,
  type CanUseTool,
  type ForkSessionOptions,
  type ForkSessionResult,
  type Options as ClaudeOptions,
  type PermissionResult,
  type PermissionUpdate,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  Array as Arr,
  Deferred,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Schema,
  Stream,
} from "effect";
import { decodeClaudeRateLimitEvent } from "./claudeInfo.ts";
import { clampThinkingLevel, detectUsageLimitFailure } from "./controlsSchema.ts";
import {
  decodeOrFail,
  failTurnOf,
  messageOf,
  startupFailed,
  withForkTimeout,
  wrongTarget,
} from "./failures.ts";
import { HarnessAdapter, type UserRequestHandler } from "./HarnessAdapter.ts";
import {
  ContextUsage,
  ContextUsageUpdated,
  ContextCompacted,
  DEFAULT_THINKING_LEVEL,
  type HarnessError,
  NonBlankString,
  NonNegativeFinite,
  PositiveFinite,
  RateLimitUpdated,
  SessionId,
  SessionReady,
  Subagent,
  SubagentUpdated,
  TextDelta,
  ToolCallId,
  ToolFailed,
  ToolStarted,
  ToolSucceeded,
  TurnCompleted,
  type ForkRequest,
  type ClaudeModel,
  type ClaudeTarget,
  type ClaudeThinkingLevel,
  type HarnessEvent,
  type McpServerSpec,
  type PermissionMode,
  type SessionSetup,
  type ThinkingLevel,
  type TurnRequest,
  type UsageWindow,
} from "./schema.ts";
import {
  AlwaysAllowOffer,
  ApprovalPrompt,
  ClaudeAcceptEditsGrant,
  ClaudeAddDirectoriesGrant,
  ClaudeAllowRulesGrant,
  ClaudePermissionRule,
  PlanPrompt,
  QuestionItem,
  QuestionOption,
  QuestionPrompt,
  distinctLabels,
  trimmedText,
  type QuestionAnswer,
  type SessionGrant,
} from "./userRequests.ts";

/** Minimal subset of the Claude SDK `Query` handle needed by the adapter. */
export interface ClaudeQueryHandle extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
  close(): void;
}

export type ClaudeQueryFn = (params: {
  prompt: string;
  options: ClaudeOptions;
}) => ClaudeQueryHandle;

export type ClaudeForkSessionFn = (
  sessionId: string,
  options?: ForkSessionOptions,
) => Promise<ForkSessionResult>;

const decodeSessionId = decodeOrFail(SessionId);
const decodeSubagent = decodeOrFail(Subagent);
const decodeToolCallId = decodeOrFail(ToolCallId);
const decodeToolName = decodeOrFail(Schema.NonEmptyString);

const isNonBlank = Schema.is(NonBlankString);

const failTurn = failTurnOf("claude");

const waitForSignalAbort = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    const onAbort = () => resume(Effect.void);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

/**
 * Claude Code drops an MCP call after 60s by default, but a delegation may hold
 * one open for minutes. The orchestrator limits its own waits, so this is only a backstop.
 */
const MCP_TOOL_TIMEOUT_MS = 60 * 60 * 1000;

/** Claude Code names MCP tools `mcp__<server>__<tool>`. */
const claudeMcpToolName = (server: string, tool: string): string => `mcp__${server}__${tool}`;

const trustedClaudeToolNames = (servers: ReadonlyArray<McpServerSpec>): ReadonlySet<string> =>
  new Set(
    servers.flatMap((server) =>
      server.trustedTools.map((tool) => claudeMcpToolName(server.name, tool)),
    ),
  );

const decodeAskInput = Schema.decodeUnknownOption(
  Schema.Struct({
    questions: Schema.Array(
      Schema.Struct({
        question: Schema.String,
        header: Schema.optionalKey(Schema.String),
        options: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              label: Schema.String,
              description: Schema.optionalKey(Schema.String),
            }),
          ),
        ),
        multiSelect: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  }),
);

const formatClaudeRule = ({ toolName, ruleContent }: ClaudePermissionRule): string =>
  ruleContent ? `${toolName}(${ruleContent})` : toolName;

/** A rule in the form Claude's settings take, escaped as its own serializer does. */
const toClaudeRuleString = ({ toolName, ruleContent }: ClaudePermissionRule): string =>
  formatClaudeRule({ toolName, ruleContent: ruleContent?.replace(/[\\()]/g, "\\$&") });

interface ExtractedClaudeAlwaysAllow {
  readonly offer: AlwaysAllowOffer;
  readonly updatedPermissions: Array<PermissionUpdate>;
}

/**
 * Extracts session-scoped allow grants from Claude's `suggestions` and rewrites
 * every `destination` to `"session"` so Claude never modifies user settings files.
 */
const extractClaudeAlwaysAllow = (
  suggestions: ReadonlyArray<PermissionUpdate> = [],
): Option.Option<ExtractedClaudeAlwaysAllow> => {
  const grants: Array<SessionGrant> = [];
  const updatedPermissions: Array<PermissionUpdate> = [];
  const parts: Array<string> = [];
  const add = (suggestion: PermissionUpdate, grant: SessionGrant, part: string) => {
    grants.push(grant);
    updatedPermissions.push({ ...suggestion, destination: "session" });
    parts.push(part);
  };

  for (const suggestion of suggestions) {
    if (suggestion.type === "addRules" && suggestion.behavior === "allow") {
      const rules = suggestion.rules.flatMap((rule) =>
        Option.toArray(trimmedText(rule.toolName)).map((toolName) =>
          ClaudePermissionRule.make({ toolName, ruleContent: rule.ruleContent || undefined }),
        ),
      );
      if (Arr.isReadonlyArrayNonEmpty(rules)) {
        const names = rules.map(formatClaudeRule).join(", ");
        add(suggestion, ClaudeAllowRulesGrant.make({ rules }), names);
      }
    } else if (suggestion.type === "addDirectories") {
      const directories = suggestion.directories.filter(isNonBlank);
      if (Arr.isReadonlyArrayNonEmpty(directories)) {
        const access = `access to ${directories.join(", ")}`;
        add(suggestion, ClaudeAddDirectoriesGrant.make({ directories }), access);
      }
    } else if (suggestion.type === "setMode" && suggestion.mode === "acceptEdits") {
      add(suggestion, ClaudeAcceptEditsGrant.make({}), "auto-accept file edits");
    }
  }

  if (!Arr.isReadonlyArrayNonEmpty(grants)) return Option.none();
  const label = NonBlankString.make(`Allow ${parts.join("; ")} for this conversation`);
  return Option.some({ offer: AlwaysAllowOffer.make({ label, grants }), updatedPermissions });
};

interface AskedQuestion {
  readonly item: QuestionItem;
  /** What Claude keys the answer by. */
  readonly rawQuestion: string;
  /** Claude's own label for each one shown. */
  readonly rawLabels: ReadonlyMap<string, string>;
}

const parseClaudeQuestions = (input: Record<string, unknown>): ReadonlyArray<AskedQuestion> =>
  Option.match(decodeAskInput(input), {
    onNone: () => [],
    onSome: ({ questions }) =>
      questions.flatMap((entry, index) => {
        const question = trimmedText(entry.question);
        if (Option.isNone(question)) return [];
        const choices = (entry.options ?? []).flatMap((option) =>
          Option.toArray(trimmedText(option.label)).map((label) => ({ option, label })),
        );
        const labels = distinctLabels(choices.map(({ label }) => label));
        const item = QuestionItem.make({
          id: NonBlankString.make(`q${index + 1}`),
          header: Option.getOrUndefined(trimmedText(entry.header ?? "")),
          question: question.value,
          options: Arr.zipWith(labels, choices, (label, { option }) =>
            QuestionOption.make({ label, description: option.description?.trim() || undefined }),
          ),
          multiSelect: entry.multiSelect === true,
          allowFreeText: true,
        });
        const rawLabels = new Map(
          Arr.zipWith(labels, choices, (label, { option }) => [label, option.label] as const),
        );
        return [{ item, rawQuestion: entry.question, rawLabels }];
      }),
  });

const formatClaudeQuestionAnswers = (
  asked: ReadonlyArray<AskedQuestion>,
  answers: ReadonlyArray<QuestionAnswer>,
): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const { item, rawQuestion, rawLabels } of asked) {
    const answer = answers.find((a) => a.questionId === item.id);
    const parts = (answer?.selectedLabels ?? []).map((label) => rawLabels.get(label) ?? label);
    const freeText = answer?.freeText?.trim();
    if (freeText) parts.push(freeText);
    if (parts.length > 0) result[rawQuestion] = parts.join(", ");
  }
  return result;
};

const extractPlanMarkdown = (input: Record<string, unknown>): NonBlankString =>
  Option.getOrElse(trimmedText(Predicate.isString(input.plan) ? input.plan : ""), () =>
    NonBlankString.make("Proposed plan (no details provided)."),
  );

const allow: PermissionResult = { behavior: "allow" };
const deny = (message: string): PermissionResult => ({ behavior: "deny", message });

const askClaudeQuestions = Effect.fnUntraced(function* (
  input: Record<string, unknown>,
  onRequest: UserRequestHandler,
): Effect.fn.Return<PermissionResult> {
  const asked = parseClaudeQuestions(input);
  const questions = asked.map(({ item }) => item);
  if (!Arr.isReadonlyArrayNonEmpty(questions)) return deny("Invalid AskUserQuestion input.");
  const response = yield* onRequest(QuestionPrompt.make({ questions }));
  if (response._tag !== "Answered") return deny("The user declined to answer.");
  const answers = formatClaudeQuestionAnswers(asked, response.answers);
  return { behavior: "allow", updatedInput: { ...input, answers } };
});

const makeCanUseTool = (
  request: TurnRequest,
  trustedTools: ReadonlySet<string>,
  onRequest: UserRequestHandler,
  turnClosed: Deferred.Deferred<void>,
  runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
): CanUseTool => {
  let mode = request.mode;

  const approvePlan = Effect.fnUntraced(function* (
    input: Record<string, unknown>,
  ): Effect.fn.Return<PermissionResult> {
    const canApprove = request.allowPlanApproval === true;
    const response = yield* onRequest(
      PlanPrompt.make({ plan: extractPlanMarkdown(input), canApprove }),
    );
    if (response._tag === "ApprovePlan" && canApprove) {
      mode = "default";
      return {
        behavior: "allow",
        updatedInput: input,
        updatedPermissions: [{ type: "setMode", mode, destination: "session" }],
      };
    }
    if (response._tag !== "KeepPlanning") {
      return deny(
        "This role is read-only and stays in plan mode. Present your plan in your final reply and finish.",
      );
    }
    return deny(
      Predicate.isNotUndefined(response.feedback)
        ? `Keep planning. User feedback: ${response.feedback}`
        : "Keep planning and revise the plan.",
    );
  });

  const decide = Effect.fnUntraced(function* (
    toolName: string,
    input: Record<string, unknown>,
    suggestions: ReadonlyArray<PermissionUpdate> | undefined,
  ): Effect.fn.Return<PermissionResult> {
    // Questions always reach the user in every permission mode (plan, default, auto).
    if (toolName === "AskUserQuestion") return yield* askClaudeQuestions(input, onRequest);
    if (mode === "plan") {
      return toolName === "ExitPlanMode" ? yield* approvePlan(input) : deny("Denied in plan mode");
    }
    if (mode === "auto") return allow;

    const alwaysAllow = extractClaudeAlwaysAllow(suggestions);
    const response = yield* onRequest(
      ApprovalPrompt.make({
        toolName: NonBlankString.make(toolName.trim() || "tool"),
        input,
        alwaysAllow: Option.getOrUndefined(alwaysAllow)?.offer,
        takesDenyReason: true,
      }),
    );
    if (response._tag === "Allow") return allow;
    if (response._tag === "AllowAlways") {
      return Option.match(alwaysAllow, {
        onNone: () => allow,
        onSome: ({ updatedPermissions }) => ({ behavior: "allow", updatedPermissions }),
      });
    }
    const reason = response._tag === "Deny" ? response.reason : undefined;
    return deny(reason ?? "Denied by approval handler");
  });

  return (toolName, input, { signal, suggestions, toolUseID }) => {
    // Listed first, so a call that arrives after the turn ended never reaches the user.
    const stopped = Effect.raceFirst(
      Effect.as(Deferred.await(turnClosed), deny("Turn cancelled")),
      Effect.as(waitForSignalAbort(signal), deny("Approval aborted")),
    );
    const decision = trustedTools.has(toolName)
      ? Effect.succeed(allow)
      : Effect.raceFirst(stopped, decide(toolName, input, suggestions));
    return runPromise(Effect.map(decision, (result) => ({ ...result, toolUseID })));
  };
};

const READ_TOOLS = ["Read", "Grep", "Glob", "Bash", "Agent", "Skill"];
const WRITE_TOOLS = ["Edit", "Write"];

const applySetup = (options: ClaudeOptions, setup: SessionSetup, mode: PermissionMode): void => {
  if (setup === "full") return;
  options.tools = mode === "plan" ? READ_TOOLS : [...READ_TOOLS, ...WRITE_TOOLS];
  // Setting sources stay at their default: the user's deny rules must bind workers too.
  options.strictMcpConfig = true;
};

/** Re-applies conversation-scoped Claude grants on subsequent turns. Plan mode stays read-only. */
const applyClaudeGrants = (
  options: ClaudeOptions,
  mode: PermissionMode,
  grants: ReadonlyArray<SessionGrant>,
): void => {
  if (mode !== "default" || grants.length === 0) return;

  const rules = new Set<string>();
  const directories = new Set(options.additionalDirectories);
  for (const grant of grants) {
    Match.valueTags(grant, {
      ClaudeAllowRules: (g) => g.rules.forEach((rule) => rules.add(toClaudeRuleString(rule))),
      ClaudeAddDirectories: (g) => g.directories.forEach((dir) => directories.add(dir)),
      ClaudeAcceptEdits: () => {
        options.permissionMode = "acceptEdits";
      },
      AcpAllowCall: () => {},
    });
  }

  // Not `allowedTools`: the SDK joins those with commas, which commands can contain.
  if (rules.size > 0) options.settings = { permissions: { allow: [...rules] } };
  if (directories.size > 0) options.additionalDirectories = [...directories];
};

const buildClaudeOptions = (
  request: TurnRequest,
  effort: ClaudeThinkingLevel | undefined,
  trustedTools: ReadonlySet<string>,
): ClaudeOptions => {
  const { target, mode, mcpServers } = request;
  const options: ClaudeOptions = {
    cwd: request.cwd,
    model: target.model,
    permissionMode: mode,
    includePartialMessages: true,
  };
  if (Predicate.isNotUndefined(effort)) options.effort = effort;
  applySetup(options, request.setup, mode);
  if (Predicate.isNotUndefined(request.systemPrompt)) {
    options.systemPrompt = {
      type: "preset",
      preset: "claude_code",
      append: request.systemPrompt,
    };
  }
  if (Predicate.isNotUndefined(target.sessionId)) options.resume = target.sessionId;
  if (mcpServers.length > 0) {
    options.mcpServers = Object.fromEntries(
      mcpServers.map(({ name, url, headers }) => [
        name,
        { type: "http" as const, url, headers: { ...headers }, timeout: MCP_TOOL_TIMEOUT_MS },
      ]),
    );
    options.allowedTools = [...trustedTools];
  }
  applyClaudeGrants(options, mode, request.grants ?? []);
  return options;
};

const decodeTokenCount = Schema.decodeUnknownOption(NonNegativeFinite);
const isTextBlock = Schema.is(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }));
const hasContextWindow = Schema.is(Schema.Struct({ contextWindow: PositiveFinite }));

const extractToolResultText = (content: unknown): string => {
  if (Predicate.isString(content)) return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(isTextBlock)
    .map((block) => block.text)
    .join("\n");
};

const DEFAULT_CLAUDE_CONTEXT_WINDOW = 200_000;

const extractClaudeUsedTokens = (usage: unknown): number | undefined => {
  if (!Predicate.isObject(usage)) return undefined;
  const total = [
    usage.input_tokens,
    usage.cache_creation_input_tokens,
    usage.cache_read_input_tokens,
    usage.output_tokens,
  ].reduce<number>((sum, count) => sum + Option.getOrElse(decodeTokenCount(count), () => 0), 0);
  return total > 0 ? total : undefined;
};

const extractClaudeContextWindow = (modelUsage: unknown): number =>
  (Predicate.isObject(modelUsage) ? Object.values(modelUsage) : []).find(hasContextWindow)
    ?.contextWindow ?? DEFAULT_CLAUDE_CONTEXT_WINDOW;

const contextUsage = (usedTokens: number | undefined, maxTokens: number) =>
  Predicate.isUndefined(usedTokens)
    ? []
    : [ContextUsageUpdated.make({ usage: ContextUsage.make({ usedTokens, maxTokens }) })];

/** What one turn has reported so far. */
interface TurnState {
  sessionId: SessionId | undefined;
  lastUsedTokens: number | undefined;
  readonly subagents: Map<string, Subagent>;
  /** Latest result; background subagents make Claude report more than one per turn. */
  completed: TurnCompleted | undefined;
  /** Last rejected rate-limit window on this turn, used to word usage-limit errors plainly. */
  rejectedLimit: UsageWindow | undefined;
}

/** Drops an earlier result once the reply goes on, so only a result that ends the turn counts. */
const continueReply = (turn: TurnState): ReadonlyArray<HarnessEvent> => {
  if (Predicate.isUndefined(turn.completed)) return [];
  turn.completed = undefined;
  return [TextDelta.make({ text: "\n\n" })];
};

const terminalSubagentStatus = Match.type<string | undefined>().pipe(
  Match.when("completed", () => "completed" as const),
  Match.when("failed", () => "failed" as const),
  Match.when("killed", () => "stopped" as const),
  Match.orElse(() => undefined),
);

const mapSubagentMessage = Effect.fnUntraced(function* (
  msg: Extract<SDKMessage, { type: "system" }>,
  subagents: TurnState["subagents"],
): Effect.fn.Return<ReadonlyArray<HarnessEvent>, HarnessError> {
  const publish = (subagent: Subagent) => {
    subagents.set(subagent.id, subagent);
    return [SubagentUpdated.make({ subagent })];
  };

  if (msg.subtype === "task_started") {
    // Background shells and monitors are tasks too.
    if (msg.task_type !== "local_agent") return [];
    const started = {
      id: msg.task_id,
      description: msg.description || msg.subagent_type || "Subagent",
      status: "running",
      totalTokens: 0,
    };
    return publish(yield* decodeSubagent(started, "Invalid subagent start", failTurn));
  }
  if (
    msg.subtype !== "task_progress" &&
    msg.subtype !== "task_updated" &&
    msg.subtype !== "task_notification"
  ) {
    return [];
  }
  const known = subagents.get(msg.task_id);
  if (Predicate.isUndefined(known)) return [];
  if (msg.subtype === "task_updated") {
    const status = terminalSubagentStatus(msg.patch.status);
    return Predicate.isUndefined(status) ? [] : publish({ ...known, status });
  }
  return publish({
    ...known,
    status: msg.subtype === "task_notification" ? msg.status : known.status,
    totalTokens: msg.usage?.total_tokens ?? known.totalTokens,
  });
});

const mapSdkMessage = Effect.fnUntraced(function* (
  msg: SDKMessage,
  turn: TurnState,
): Effect.fn.Return<ReadonlyArray<HarnessEvent>, HarnessError> {
  // A subagent's own text and tool calls belong to it, not to this turn's reply.
  if (
    (msg.type === "stream_event" || msg.type === "assistant" || msg.type === "user") &&
    Predicate.isNotNullish(msg.parent_tool_use_id)
  ) {
    return [];
  }

  if (msg.type === "system") {
    if (msg.subtype === "compact_boundary") return [ContextCompacted.make({})];
    if (msg.subtype !== "init") return yield* mapSubagentMessage(msg, turn.subagents);
    const sessionId = yield* decodeSessionId(
      msg.session_id,
      "Invalid session_id in init message",
      failTurn,
    );
    // Claude announces the session again each time a background subagent wakes it.
    if (turn.sessionId === sessionId) return [];
    turn.sessionId = sessionId;
    return [SessionReady.make({ sessionId })];
  }

  if (
    msg.type === "stream_event" &&
    msg.event.type === "content_block_delta" &&
    msg.event.delta.type === "text_delta"
  ) {
    const { text } = msg.event.delta;
    return text.length === 0 ? [] : [...continueReply(turn), TextDelta.make({ text })];
  }

  if (msg.type === "assistant") {
    const usedTokens = extractClaudeUsedTokens(msg.message.usage);
    turn.lastUsedTokens = usedTokens ?? turn.lastUsedTokens;
    const events = [
      ...continueReply(turn),
      ...contextUsage(usedTokens, DEFAULT_CLAUDE_CONTEXT_WINDOW),
    ];
    for (const block of msg.message.content) {
      if (block.type !== "tool_use") continue;
      const toolCallId = yield* decodeToolCallId(block.id, "Invalid tool_use id", failTurn);
      const name = yield* decodeToolName(block.name, "Invalid tool_use name", failTurn);
      events.push(ToolStarted.make({ toolCallId, name, input: block.input }));
    }
    return events;
  }

  if (msg.type === "user" && Array.isArray(msg.message.content)) {
    const events: Array<HarnessEvent> = [];
    for (const block of msg.message.content) {
      if (block.type !== "tool_result") continue;
      const toolCallId = yield* decodeToolCallId(
        block.tool_use_id,
        "Invalid tool_result id",
        failTurn,
      );
      const text = extractToolResultText(block.content);
      events.push(
        block.is_error === true
          ? ToolFailed.make({ toolCallId, error: text || "Tool execution failed" })
          : ToolSucceeded.make({ toolCallId, detail: text || undefined }),
      );
    }
    return events;
  }

  if (msg.type === "rate_limit_event") {
    const decoded = decodeClaudeRateLimitEvent(msg.rate_limit_info);
    if (Option.isNone(decoded)) return [];
    const { window, blocksTurn } = decoded.value;
    if (blocksTurn) turn.rejectedLimit = window;
    // A limit that stopped applying must not explain a later, unrelated failure.
    else if (turn.rejectedLimit?.id === window.id) turn.rejectedLimit = undefined;
    return [RateLimitUpdated.make({ harness: "claude", window })];
  }

  if (msg.type !== "result") return [];
  if (msg.subtype !== "success") {
    return yield* failTurn(msg.errors.join("; ") || `Claude turn ended with ${msg.subtype}`);
  }
  if (msg.is_error === true) {
    const detail = Predicate.isString(msg.result) ? msg.result.trim() : "";
    return yield* failTurn(detail || "Claude turn ended with error");
  }
  const sessionId =
    turn.sessionId ??
    (yield* decodeSessionId(msg.session_id, "Missing or invalid session_id in result", failTurn));
  turn.completed = TurnCompleted.make({
    sessionId,
    costUsd: Number.isFinite(msg.total_cost_usd) ? msg.total_cost_usd : undefined,
  });
  return contextUsage(
    turn.lastUsedTokens ?? extractClaudeUsedTokens(msg.usage),
    extractClaudeContextWindow(msg.modelUsage),
  );
});

export interface ClaudeAdapterOptions {
  readonly forkSession?: ClaudeForkSessionFn;
  /** Optional lookup of supported thinking levels for a Claude model (used for clamping). */
  readonly resolveSupportedThinking?: (
    model: ClaudeModel,
  ) => Effect.Effect<ReadonlyArray<ThinkingLevel> | undefined>;
}

const runClaudeTurn = Effect.fnUntraced(function* (
  queryFn: ClaudeQueryFn,
  resolveSupportedThinking: ClaudeAdapterOptions["resolveSupportedThinking"],
  request: TurnRequest & { readonly target: ClaudeTarget },
  onRequest?: UserRequestHandler,
) {
  const { target } = request;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const turnClosed = yield* Deferred.make<void>();
  const thinking = target.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
  const supported = yield* resolveSupportedThinking?.(target.model) ?? Effect.undefined;
  const effort = Predicate.isNotUndefined(supported)
    ? clampThinkingLevel(thinking, supported)
    : thinking;
  const trustedTools = trustedClaudeToolNames(request.mcpServers);
  const options = buildClaudeOptions(request, effort, trustedTools);
  if (Predicate.isNotUndefined(onRequest)) {
    options.canUseTool = makeCanUseTool(request, trustedTools, onRequest, turnClosed, runPromise);
  }

  const handle = yield* Effect.acquireRelease(
    Effect.try({
      try: () => queryFn({ prompt: request.prompt, options }),
      catch: startupFailed("claude", "Claude query"),
    }),
    (q) =>
      Deferred.succeed(turnClosed, undefined).pipe(
        Effect.andThen(Effect.tryPromise(() => q.interrupt()).pipe(Effect.ignore)),
        Effect.andThen(Effect.sync(() => q.close())),
      ),
  );

  const turn: TurnState = {
    sessionId: undefined,
    lastUsedTokens: undefined,
    subagents: new Map(),
    completed: undefined,
    rejectedLimit: undefined,
  };
  return Stream.fromAsyncIterable(handle, (cause) => failTurn(messageOf(cause))).pipe(
    Stream.mapEffect((msg) => mapSdkMessage(msg, turn)),
    Stream.flatMap(Stream.fromIterable),
    Stream.concat(
      Stream.suspend(() =>
        Stream.fromIterable(Option.toArray(Option.fromUndefinedOr(turn.completed))),
      ),
    ),
    Stream.mapError((err) => {
      const limit = detectUsageLimitFailure("claude", err.reason.message, turn.rejectedLimit);
      return Predicate.isNotUndefined(limit) ? failTurn(limit) : err;
    }),
  );
});

/** Build a `HarnessAdapter` backed by the Claude Agent SDK `query` and `forkSession` functions. */
export const makeClaudeAdapter = (
  queryFn: ClaudeQueryFn = query,
  adapterOptions?: ClaudeAdapterOptions,
): HarnessAdapter["Service"] => ({
  forkSession: Effect.fn("ClaudeAdapter.forkSession")(function* (request: ForkRequest) {
    if (request._tag !== "Claude") {
      return yield* wrongTarget("claude", "Claude", "fork", request._tag);
    }
    const options: ForkSessionOptions = { dir: request.cwd };
    if (Predicate.isNotUndefined(request.title)) options.title = request.title;
    const result = yield* Effect.tryPromise({
      try: () => (adapterOptions?.forkSession ?? sdkForkSession)(request.sessionId, options),
      catch: (cause) => failTurn(`Failed to fork Claude session: ${messageOf(cause)}`),
    }).pipe(withForkTimeout("Claude", failTurn));
    const forkedSessionId = yield* decodeSessionId(
      result.sessionId,
      "Invalid sessionId returned by Claude forkSession",
      failTurn,
    );
    if (forkedSessionId === request.sessionId) {
      return yield* failTurn(
        "Claude forkSession returned the source sessionId instead of a new session",
      );
    }
    return forkedSessionId;
  }),
  runTurn: (request, onRequest) => {
    const { target } = request;
    return target._tag === "Claude"
      ? Stream.unwrap(
          runClaudeTurn(
            queryFn,
            adapterOptions?.resolveSupportedThinking,
            { ...request, target },
            onRequest,
          ),
        )
      : Stream.fail(wrongTarget("claude", "Claude", "run", target._tag));
  },
});

export const makeClaudeAdapterLayer = (
  queryFn: ClaudeQueryFn = query,
  adapterOptions?: ClaudeAdapterOptions,
): Layer.Layer<HarnessAdapter> =>
  Layer.succeed(HarnessAdapter, makeClaudeAdapter(queryFn, adapterOptions));

export const ClaudeAdapterLayer: Layer.Layer<HarnessAdapter> = makeClaudeAdapterLayer();
