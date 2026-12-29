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
  Ref,
  Schema,
  Stream,
} from "effect";
import { decodeClaudeRateLimitEvent } from "./claudeInfo.ts";
import { clampThinkingLevel, detectUsageLimitFailure } from "./controlsSchema.ts";
import { HarnessAdapter, type UserRequestHandler } from "./HarnessAdapter.ts";
import {
  ContextUsage,
  ContextUsageUpdated,
  ContextCompacted,
  DEFAULT_THINKING_LEVEL,
  HarnessError,
  InvalidConfig,
  NonBlankString,
  RateLimitUpdated,
  SessionId,
  SessionReady,
  StartupFailed,
  Subagent,
  SubagentUpdated,
  TextDelta,
  ToolCallId,
  ToolFailed,
  ToolStarted,
  ToolSucceeded,
  TurnCompleted,
  TurnFailed,
  type ForkRequest,
  type ClaudeModel,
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

const decodeSessionId = Schema.decodeUnknownEffect(SessionId);
const decodeSubagent = Schema.decodeUnknownEffect(Subagent);
const decodeToolCallId = Schema.decodeUnknownEffect(ToolCallId);
const decodeNonEmptyString = Schema.decodeUnknownEffect(Schema.NonEmptyString);
const decodeNonBlank = Schema.decodeUnknownEffect(NonBlankString);

const toTurnFailed = (message: string): HarnessError =>
  new HarnessError({
    reason: new TurnFailed({ harness: "claude", message }),
  });

const waitForSignalAbort = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    const onAbort = () => resume(Effect.void);
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });

/**
 * Claude Code drops an MCP call after 60s by default, but a delegation may hold
 * one open for minutes. The orchestrator limits its own waits, so this is only a backstop.
 */
const MCP_TOOL_TIMEOUT_MS = 60 * 60 * 1000;

/** Claude Code names MCP tools `mcp__<server>__<tool>`. */
export const claudeMcpToolName = (server: string, tool: string): string =>
  `mcp__${server}__${tool}`;

const trustedClaudeToolNames = (servers: ReadonlyArray<McpServerSpec>): ReadonlySet<string> =>
  new Set(
    servers.flatMap((server) =>
      server.trustedTools.map((tool) => claudeMcpToolName(server.name, tool)),
    ),
  );

const ClaudeAskOptionSchema = Schema.Struct({
  label: Schema.String,
  description: Schema.optionalKey(Schema.String),
});

const ClaudeAskQuestionEntrySchema = Schema.Struct({
  question: Schema.String,
  header: Schema.optionalKey(Schema.String),
  options: Schema.optionalKey(Schema.Array(ClaudeAskOptionSchema)),
  multiSelect: Schema.optionalKey(Schema.Boolean),
});

const ClaudeAskInputSchema = Schema.Struct({
  questions: Schema.Array(ClaudeAskQuestionEntrySchema),
});
const decodeClaudeAskInput = Schema.decodeUnknownOption(ClaudeAskInputSchema);
const decodeNonBlankOption = Schema.decodeUnknownOption(NonBlankString);

const formatClaudeRule = (rule: ClaudePermissionRule): string =>
  Predicate.isString(rule.ruleContent) && rule.ruleContent.length > 0
    ? `${rule.toolName}(${rule.ruleContent})`
    : rule.toolName;

interface ExtractedClaudeAlwaysAllow {
  readonly offer: AlwaysAllowOffer;
  readonly updatedPermissions: Array<PermissionUpdate>;
}

/**
 * Extracts session-scoped allow grants from Claude's `suggestions` and rewrites
 * every `destination` to `"session"` so Claude never modifies user settings files.
 */
const extractClaudeAlwaysAllow = (
  suggestions: ReadonlyArray<PermissionUpdate> | undefined,
): Option.Option<ExtractedClaudeAlwaysAllow> => {
  if (Predicate.isUndefined(suggestions) || suggestions.length === 0) return Option.none();

  const grants: Array<SessionGrant> = [];
  const updatedPermissions: Array<PermissionUpdate> = [];
  const parts: Array<string> = [];

  for (const suggestion of suggestions) {
    if (suggestion.type === "addRules" && suggestion.behavior === "allow") {
      const rules: Array<ClaudePermissionRule> = [];
      for (const r of suggestion.rules) {
        const nameOpt = decodeNonBlankOption(r.toolName);
        if (Option.isNone(nameOpt)) continue;
        rules.push(
          Predicate.isString(r.ruleContent) && r.ruleContent.length > 0
            ? ClaudePermissionRule.make({ toolName: nameOpt.value, ruleContent: r.ruleContent })
            : ClaudePermissionRule.make({ toolName: nameOpt.value }),
        );
      }
      if (Arr.isReadonlyArrayNonEmpty(rules)) {
        grants.push(ClaudeAllowRulesGrant.make({ rules }));
        updatedPermissions.push({ ...suggestion, destination: "session" });
        parts.push(rules.map(formatClaudeRule).join(", "));
      }
    } else if (suggestion.type === "addDirectories") {
      const dirs: Array<NonBlankString> = [];
      for (const dir of suggestion.directories) {
        const dirOpt = decodeNonBlankOption(dir);
        if (Option.isSome(dirOpt)) dirs.push(dirOpt.value);
      }
      if (Arr.isReadonlyArrayNonEmpty(dirs)) {
        grants.push(ClaudeAddDirectoriesGrant.make({ directories: dirs }));
        updatedPermissions.push({ ...suggestion, destination: "session" });
        parts.push(`access to ${dirs.join(", ")}`);
      }
    } else if (suggestion.type === "setMode" && suggestion.mode === "acceptEdits") {
      grants.push(ClaudeAcceptEditsGrant.make({}));
      updatedPermissions.push({ ...suggestion, destination: "session" });
      parts.push("auto-accept file edits");
    }
  }

  if (!Arr.isReadonlyArrayNonEmpty(grants)) return Option.none();
  const labelText = `Allow ${parts.join("; ")} for this conversation`;
  const label = Option.getOrElse(decodeNonBlankOption(labelText), () =>
    NonBlankString.make("Allow for this conversation"),
  );
  return Option.some({
    offer: AlwaysAllowOffer.make({ label, grants }),
    updatedPermissions,
  });
};

const parseClaudeQuestions = (
  input: Record<string, unknown>,
): Option.Option<{
  readonly items: readonly [QuestionItem, ...Array<QuestionItem>];
  readonly rawQuestions: ReadonlyArray<string>;
  readonly labelMaps: ReadonlyArray<ReadonlyMap<string, string>>;
}> => {
  const decoded = decodeClaudeAskInput(input);
  if (Option.isNone(decoded)) return Option.none();

  const items: Array<QuestionItem> = [];
  const rawQuestions: Array<string> = [];
  const labelMaps: Array<ReadonlyMap<string, string>> = [];
  for (let i = 0; i < decoded.value.questions.length; i += 1) {
    const entry = decoded.value.questions[i]!;
    const questionOpt = decodeNonBlankOption(entry.question);
    if (Option.isNone(questionOpt)) continue;
    const id = NonBlankString.make(`q${i + 1}`);
    const header = Predicate.isNotUndefined(entry.header)
      ? Option.getOrUndefined(decodeNonBlankOption(entry.header))
      : undefined;
    const rawOpts = (entry.options ?? []).flatMap((opt) => {
      const labelOpt = decodeNonBlankOption(opt.label);
      return Option.isSome(labelOpt) ? [{ opt, baseLabel: labelOpt.value }] : [];
    });
    const counts = new Map<string, number>();
    for (const { baseLabel } of rawOpts) {
      counts.set(baseLabel, (counts.get(baseLabel) ?? 0) + 1);
    }
    const used = new Set<string>();
    for (const { baseLabel } of rawOpts) {
      if (counts.get(baseLabel) === 1) used.add(baseLabel);
    }
    const options: Array<QuestionOption> = [];
    const labelMap = new Map<string, string>();
    for (let j = 0; j < rawOpts.length; j += 1) {
      const { opt, baseLabel } = rawOpts[j]!;
      let display: NonBlankString = baseLabel;
      if ((counts.get(baseLabel) ?? 0) > 1) {
        let suffix = j + 1;
        let candidate = `${baseLabel} (${suffix})`;
        while (used.has(candidate)) {
          suffix += 1;
          candidate = `${baseLabel} (${suffix})`;
        }
        display = Option.getOrElse(decodeNonBlankOption(candidate), () => baseLabel);
      }
      used.add(display);
      labelMap.set(display, opt.label);
      options.push(
        Predicate.isString(opt.description) && opt.description.trim().length > 0
          ? QuestionOption.make({ label: display, description: opt.description.trim() })
          : QuestionOption.make({ label: display }),
      );
    }
    items.push(
      Predicate.isNotUndefined(header)
        ? QuestionItem.make({
            id,
            header,
            question: questionOpt.value,
            options,
            multiSelect: entry.multiSelect === true,
            allowFreeText: true,
          })
        : QuestionItem.make({
            id,
            question: questionOpt.value,
            options,
            multiSelect: entry.multiSelect === true,
            allowFreeText: true,
          }),
    );
    rawQuestions.push(entry.question);
    labelMaps.push(labelMap);
  }
  if (!Arr.isReadonlyArrayNonEmpty(items)) return Option.none();
  return Option.some({ items, rawQuestions, labelMaps });
};

const formatClaudeQuestionAnswers = (
  items: ReadonlyArray<QuestionItem>,
  rawQuestions: ReadonlyArray<string>,
  labelMaps: ReadonlyArray<ReadonlyMap<string, string>>,
  answers: ReadonlyArray<QuestionAnswer>,
): Record<string, string> => {
  const result: Record<string, string> = {};
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const rawKey = rawQuestions[i] ?? item.question;
    const labelMap = labelMaps[i];
    const answer = answers.find((a) => a.questionId === item.id);
    if (Predicate.isUndefined(answer)) continue;
    const parts: Array<string> = answer.selectedLabels.map(
      (label) => labelMap?.get(label) ?? label,
    );
    const freeText = answer.freeText?.trim() ?? "";
    if (freeText.length > 0) parts.push(freeText);
    if (parts.length > 0) {
      result[rawKey] = parts.join(", ");
    }
  }
  return result;
};

const extractPlanMarkdown = (input: Record<string, unknown>): NonBlankString => {
  const raw = Predicate.isString(input.plan) ? input.plan : "";
  return Option.getOrElse(decodeNonBlankOption(raw), () =>
    NonBlankString.make("Proposed plan (no details provided)."),
  );
};

const makeCanUseTool =
  (
    modeRef: Ref.Ref<PermissionMode>,
    allowPlanApproval: boolean,
    trustedTools: ReadonlySet<string>,
    onRequest: UserRequestHandler,
    turnClosed: Deferred.Deferred<void>,
    runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
  ): CanUseTool =>
  (toolName, input, { signal, suggestions, toolUseID }): Promise<PermissionResult> => {
    const withToolUseId = <T extends PermissionResult>(result: T): T =>
      Predicate.isString(toolUseID) ? { ...result, toolUseID } : result;

    const raceWithAbort = (effect: Effect.Effect<PermissionResult>): Promise<PermissionResult> =>
      runPromise(
        Effect.gen(function* () {
          if (yield* Deferred.isDone(turnClosed)) {
            return withToolUseId({ behavior: "deny", message: "Turn cancelled" });
          }
          if (signal.aborted) {
            return withToolUseId({ behavior: "deny", message: "Approval aborted" });
          }
          const abortEffect: Effect.Effect<PermissionResult> = Effect.raceFirst(
            Deferred.await(turnClosed).pipe(
              Effect.as<PermissionResult>(
                withToolUseId({ behavior: "deny", message: "Turn cancelled" }),
              ),
            ),
            waitForSignalAbort(signal).pipe(
              Effect.as<PermissionResult>(
                withToolUseId({ behavior: "deny", message: "Approval aborted" }),
              ),
            ),
          );
          return yield* Effect.raceFirst(effect, abortEffect);
        }),
      );

    // Questions always reach the user in every permission mode (plan, default, auto).
    if (toolName === "AskUserQuestion") {
      const parsed = parseClaudeQuestions(input);
      if (Option.isNone(parsed)) {
        return Promise.resolve(
          withToolUseId({ behavior: "deny", message: "Invalid AskUserQuestion input." }),
        );
      }
      return raceWithAbort(
        onRequest(QuestionPrompt.make({ questions: parsed.value.items })).pipe(
          Effect.map((response): PermissionResult => {
            if (response._tag === "Answered") {
              const answers = formatClaudeQuestionAnswers(
                parsed.value.items,
                parsed.value.rawQuestions,
                parsed.value.labelMaps,
                response.answers,
              );
              return withToolUseId({
                behavior: "allow",
                updatedInput: { ...input, answers },
              });
            }
            return withToolUseId({
              behavior: "deny",
              message: "The user declined to answer.",
            });
          }),
        ),
      );
    }

    if (trustedTools.has(toolName)) {
      return Promise.resolve(withToolUseId({ behavior: "allow" }));
    }

    return raceWithAbort(
      Effect.gen(function* () {
        const currentMode = yield* Ref.get(modeRef);

        if (toolName === "ExitPlanMode" && currentMode === "plan") {
          const plan = extractPlanMarkdown(input);
          const response = yield* onRequest(
            PlanPrompt.make({ plan, canApprove: allowPlanApproval }),
          );
          if (response._tag === "ApprovePlan" && allowPlanApproval) {
            yield* Ref.set(modeRef, "default");
            return withToolUseId({
              behavior: "allow",
              updatedInput: input,
              updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }],
            });
          }
          if (response._tag === "KeepPlanning") {
            return withToolUseId({
              behavior: "deny",
              message: Predicate.isNotUndefined(response.feedback)
                ? `Keep planning. User feedback: ${response.feedback}`
                : "Keep planning and revise the plan.",
            });
          }
          return withToolUseId({
            behavior: "deny",
            message:
              "This role is read-only and stays in plan mode. Present your plan in your final reply and finish.",
          });
        }

        if (currentMode === "plan") {
          return withToolUseId({ behavior: "deny", message: "Denied in plan mode" });
        }
        if (currentMode === "auto") {
          return withToolUseId({ behavior: "allow" });
        }

        const name = yield* decodeNonBlank(toolName.trim() || "tool").pipe(Effect.orDie);
        const alwaysAllow = extractClaudeAlwaysAllow(suggestions);
        const prompt = Option.isSome(alwaysAllow)
          ? ApprovalPrompt.make({
              toolName: name,
              input,
              alwaysAllow: alwaysAllow.value.offer,
              takesDenyReason: true,
            })
          : ApprovalPrompt.make({ toolName: name, input, takesDenyReason: true });
        const response = yield* onRequest(prompt);
        if (response._tag === "AllowAlways") {
          return Option.isSome(alwaysAllow)
            ? withToolUseId({
                behavior: "allow",
                updatedPermissions: alwaysAllow.value.updatedPermissions,
              })
            : withToolUseId({ behavior: "allow" });
        }
        if (response._tag === "Allow") {
          return withToolUseId({ behavior: "allow" });
        }
        if (response._tag === "Deny") {
          return withToolUseId({
            behavior: "deny",
            message: response.reason ?? "Denied by approval handler",
          });
        }
        return withToolUseId({ behavior: "deny", message: "Denied by approval handler" });
      }),
    );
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

  const allowedRules: Array<string> = [...(options.allowedTools ?? [])];
  const extraDirs: Array<string> = [...(options.additionalDirectories ?? [])];
  let acceptEdits = false;

  for (const grant of grants) {
    Match.type<SessionGrant>().pipe(
      Match.tagsExhaustive({
        ClaudeAllowRules: (g) => {
          for (const rule of g.rules) {
            const formatted = formatClaudeRule(rule);
            if (!allowedRules.includes(formatted)) allowedRules.push(formatted);
          }
        },
        ClaudeAddDirectories: (g) => {
          for (const dir of g.directories) {
            if (!extraDirs.includes(dir)) extraDirs.push(dir);
          }
        },
        ClaudeAcceptEdits: () => {
          acceptEdits = true;
        },
        AcpAllowCall: () => {},
      }),
    )(grant);
  }

  if (allowedRules.length > 0) {
    options.allowedTools = allowedRules;
  }
  if (extraDirs.length > 0) {
    options.additionalDirectories = extraDirs;
  }
  if (acceptEdits) {
    options.permissionMode = "acceptEdits";
  }
};

const buildClaudeOptions = (
  request: TurnRequest & { target: { _tag: "Claude" } },
  effort: ClaudeThinkingLevel | undefined,
  modeRef: Ref.Ref<PermissionMode>,
  turnClosed: Deferred.Deferred<void>,
  runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
  onRequest?: UserRequestHandler,
): ClaudeOptions => {
  const options: ClaudeOptions = {
    cwd: request.cwd,
    model: request.target.model,
    permissionMode: request.mode,
    includePartialMessages: true,
  };
  if (Predicate.isNotUndefined(effort)) {
    options.effort = effort;
  }
  applySetup(options, request.setup, request.mode);
  if (Predicate.isNotUndefined(request.systemPrompt)) {
    options.systemPrompt = {
      type: "preset",
      preset: "claude_code",
      append: request.systemPrompt,
    };
  }
  if (Predicate.isNotUndefined(request.target.sessionId)) {
    options.resume = request.target.sessionId;
  }
  const mcpServers = request.mcpServers;
  const trustedTools = trustedClaudeToolNames(mcpServers);
  if (mcpServers.length > 0) {
    options.mcpServers = Object.fromEntries(
      mcpServers.map((server) => [
        server.name,
        {
          type: "http" as const,
          url: server.url,
          headers: { ...server.headers },
          timeout: MCP_TOOL_TIMEOUT_MS,
        },
      ]),
    );
    options.allowedTools = Array.from(trustedTools);
  }
  applyClaudeGrants(options, request.mode, request.grants ?? []);
  if (Predicate.isNotUndefined(onRequest)) {
    options.canUseTool = makeCanUseTool(
      modeRef,
      request.allowPlanApproval === true,
      trustedTools,
      onRequest,
      turnClosed,
      runPromise,
    );
  }
  return options;
};

const NonNegativeFinite = Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));
const PositiveFinite = Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)));
const decodeNonNegativeFinite = Schema.decodeUnknownOption(NonNegativeFinite);
const decodeToolResultTextBlock = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("text"),
    text: Schema.String,
  }),
);
const decodeModelUsageEntry = Schema.decodeUnknownOption(
  Schema.Struct({
    contextWindow: PositiveFinite,
  }),
);

const extractToolResultText = (content: unknown): string => {
  if (Predicate.isString(content)) return content;
  if (!Array.isArray(content)) return "";
  const parts: Array<string> = [];
  for (const item of content) {
    const block = decodeToolResultTextBlock(item);
    if (Option.isSome(block)) {
      parts.push(block.value.text);
    }
  }
  return parts.join("\n");
};

const DEFAULT_CLAUDE_CONTEXT_WINDOW = 200_000;

const extractClaudeUsedTokens = (usage: unknown): number | undefined => {
  if (!Predicate.isObject(usage)) return undefined;
  const num = (v: unknown): number => Option.getOrElse(decodeNonNegativeFinite(v), () => 0);
  const input =
    num(usage.input_tokens) +
    num(usage.cache_creation_input_tokens) +
    num(usage.cache_read_input_tokens);
  const output = num(usage.output_tokens);
  const total = input + output;
  return total > 0 ? total : undefined;
};

const extractClaudeContextWindow = (modelUsage: unknown): number => {
  if (Predicate.isObject(modelUsage)) {
    for (const entry of Object.values(modelUsage)) {
      const parsed = decodeModelUsageEntry(entry);
      if (Option.isSome(parsed)) {
        return parsed.value.contextWindow;
      }
    }
  }
  return DEFAULT_CLAUDE_CONTEXT_WINDOW;
};

interface TurnRefs {
  readonly session: Ref.Ref<Option.Option<SessionId>>;
  readonly lastUsedTokens: Ref.Ref<Option.Option<number>>;
  readonly subagents: Ref.Ref<ReadonlyMap<string, Subagent>>;
  /** Latest result; background subagents make Claude report more than one per turn. */
  readonly completed: Ref.Ref<Option.Option<TurnCompleted>>;
  /** Last rejected rate-limit window on this turn, used to word usage-limit errors plainly. */
  readonly rejectedLimit: Ref.Ref<Option.Option<UsageWindow>>;
}

/** Drops an earlier result once the reply goes on, so only a result that ends the turn counts. */
const continueReply = Effect.fnUntraced(function* (completedRef: TurnRefs["completed"]) {
  const superseded = yield* Ref.getAndSet(completedRef, Option.none());
  return Option.isSome(superseded) ? [TextDelta.make({ text: "\n\n" })] : [];
});

const terminalSubagentStatus = Match.type<string | undefined>().pipe(
  Match.when("completed", () => "completed" as const),
  Match.when("failed", () => "failed" as const),
  Match.when("killed", () => "stopped" as const),
  Match.option,
);

const mapSubagentMessage = Effect.fnUntraced(function* (
  msg: Extract<SDKMessage, { type: "system" }>,
  subagentsRef: TurnRefs["subagents"],
): Effect.fn.Return<ReadonlyArray<HarnessEvent>, HarnessError> {
  const publish = Effect.fnUntraced(function* (subagent: Subagent) {
    yield* Ref.update(subagentsRef, (m) => new Map(m).set(subagent.id, subagent));
    return [SubagentUpdated.make({ subagent })];
  });

  if (msg.subtype === "task_started") {
    // Background shells and monitors are tasks too.
    if (msg.task_type !== "local_agent") return [];
    const subagent = yield* decodeSubagent({
      id: msg.task_id,
      description: msg.description || msg.subagent_type || "Subagent",
      status: "running",
      totalTokens: 0,
    }).pipe(Effect.mapError((err) => toTurnFailed(`Invalid subagent start: ${String(err)}`)));
    return yield* publish(subagent);
  }
  if (msg.subtype === "task_progress") {
    const known = (yield* Ref.get(subagentsRef)).get(msg.task_id);
    if (Predicate.isUndefined(known)) return [];
    return yield* publish({ ...known, totalTokens: msg.usage.total_tokens });
  }
  if (msg.subtype === "task_updated") {
    const known = (yield* Ref.get(subagentsRef)).get(msg.task_id);
    const status = terminalSubagentStatus(msg.patch.status);
    if (Predicate.isUndefined(known) || Option.isNone(status)) return [];
    return yield* publish({ ...known, status: status.value });
  }
  if (msg.subtype === "task_notification") {
    const known = (yield* Ref.get(subagentsRef)).get(msg.task_id);
    if (Predicate.isUndefined(known)) return [];
    return yield* publish({
      ...known,
      status: msg.status,
      totalTokens: msg.usage?.total_tokens ?? known.totalTokens,
    });
  }
  return [];
});

const mapSdkMessage = Effect.fnUntraced(function* (
  msg: SDKMessage,
  refs: TurnRefs,
): Effect.fn.Return<ReadonlyArray<HarnessEvent>, HarnessError> {
  // A subagent's own text and tool calls belong to it, not to this turn's reply.
  if (
    (msg.type === "stream_event" || msg.type === "assistant" || msg.type === "user") &&
    Predicate.isNotNullish(msg.parent_tool_use_id)
  ) {
    return [];
  }

  if (msg.type === "system" && msg.subtype === "init") {
    const sessionId = yield* decodeSessionId(msg.session_id).pipe(
      Effect.mapError((err) => toTurnFailed(`Invalid session_id in init message: ${String(err)}`)),
    );
    // Claude announces the session again each time a background subagent wakes it.
    const previous = yield* Ref.getAndSet(refs.session, Option.some(sessionId));
    return Option.contains(previous, sessionId) ? [] : [SessionReady.make({ sessionId })];
  }

  if (msg.type === "system" && msg.subtype === "compact_boundary") {
    return [ContextCompacted.make({})];
  }

  if (msg.type === "system") {
    return yield* mapSubagentMessage(msg, refs.subagents);
  }

  if (
    msg.type === "stream_event" &&
    msg.event.type === "content_block_delta" &&
    msg.event.delta.type === "text_delta"
  ) {
    const { text } = msg.event.delta;
    if (text.length === 0) return [];
    return [...(yield* continueReply(refs.completed)), TextDelta.make({ text })];
  }

  if (msg.type === "assistant") {
    const events: Array<HarnessEvent> = [...(yield* continueReply(refs.completed))];
    const usedTokens = extractClaudeUsedTokens(msg.message.usage);
    if (Predicate.isNotUndefined(usedTokens)) {
      yield* Ref.set(refs.lastUsedTokens, Option.some(usedTokens));
      events.push(
        ContextUsageUpdated.make({
          usage: ContextUsage.make({
            usedTokens,
            maxTokens: DEFAULT_CLAUDE_CONTEXT_WINDOW,
          }),
        }),
      );
    }
    for (const block of msg.message.content) {
      if (block.type === "tool_use") {
        const toolCallId = yield* decodeToolCallId(block.id).pipe(
          Effect.mapError((err) => toTurnFailed(`Invalid tool_use id: ${String(err)}`)),
        );
        const name = yield* decodeNonEmptyString(block.name).pipe(
          Effect.mapError((err) => toTurnFailed(`Invalid tool_use name: ${String(err)}`)),
        );
        events.push(ToolStarted.make({ toolCallId, name, input: block.input }));
      }
    }
    return events;
  }

  if (msg.type === "user" && Array.isArray(msg.message.content)) {
    const events: Array<HarnessEvent> = [];
    for (const block of msg.message.content) {
      if (block.type === "tool_result") {
        const toolCallId = yield* decodeToolCallId(block.tool_use_id).pipe(
          Effect.mapError((err) => toTurnFailed(`Invalid tool_result id: ${String(err)}`)),
        );
        const text = extractToolResultText(block.content);
        if (block.is_error === true) {
          events.push(
            ToolFailed.make({
              toolCallId,
              error: text || "Tool execution failed",
            }),
          );
        } else {
          events.push(
            text.length > 0
              ? ToolSucceeded.make({ toolCallId, detail: text })
              : ToolSucceeded.make({ toolCallId }),
          );
        }
      }
    }
    return events;
  }

  if (msg.type === "rate_limit_event") {
    const decoded = decodeClaudeRateLimitEvent(msg.rate_limit_info);
    if (Option.isNone(decoded)) return [];
    if (decoded.value.rejected) {
      yield* Ref.set(refs.rejectedLimit, Option.some(decoded.value.window));
    }
    return [RateLimitUpdated.make({ harness: "claude", window: decoded.value.window })];
  }

  if (msg.type === "result") {
    if (msg.subtype !== "success") {
      const detail = msg.errors.join("; ") || `Claude turn ended with ${msg.subtype}`;
      const rejected = Option.getOrUndefined(yield* Ref.get(refs.rejectedLimit));
      const limitMessage = detectUsageLimitFailure("claude", detail, rejected);
      return yield* toTurnFailed(limitMessage ?? detail);
    }

    if (msg.is_error === true) {
      const detail =
        Predicate.isString(msg.result) && msg.result.trim().length > 0
          ? msg.result.trim()
          : "Claude turn ended with error";
      const rejected = Option.getOrUndefined(yield* Ref.get(refs.rejectedLimit));
      const limitMessage = detectUsageLimitFailure("claude", detail, rejected);
      return yield* toTurnFailed(limitMessage ?? detail);
    }

    const storedSession = yield* Ref.get(refs.session);
    const sessionId = Option.isSome(storedSession)
      ? storedSession.value
      : yield* decodeSessionId(msg.session_id).pipe(
          Effect.mapError((err) =>
            toTurnFailed(`Missing or invalid session_id in result: ${String(err)}`),
          ),
        );

    const events: Array<HarnessEvent> = [];
    const lastUsed = yield* Ref.get(refs.lastUsedTokens);
    const usedTokens = Option.isSome(lastUsed)
      ? lastUsed.value
      : extractClaudeUsedTokens(msg.usage);
    if (Predicate.isNotUndefined(usedTokens)) {
      const maxTokens = extractClaudeContextWindow(msg.modelUsage);
      events.push(
        ContextUsageUpdated.make({
          usage: ContextUsage.make({ usedTokens, maxTokens }),
        }),
      );
    }

    yield* Ref.set(
      refs.completed,
      Option.some(
        Number.isFinite(msg.total_cost_usd)
          ? TurnCompleted.make({ sessionId, costUsd: msg.total_cost_usd })
          : TurnCompleted.make({ sessionId }),
      ),
    );
    return events;
  }

  return [];
});

export interface ClaudeAdapterOptions {
  readonly forkSession?: ClaudeForkSessionFn;
  /** Optional lookup of supported thinking levels for a Claude model (used for clamping). */
  readonly resolveSupportedThinking?: (
    model: ClaudeModel,
  ) => Effect.Effect<ReadonlyArray<ThinkingLevel> | undefined>;
}

/** Build a `HarnessAdapter` backed by the Claude Agent SDK `query` and `forkSession` functions. */
export const makeClaudeAdapter = (
  queryFn: ClaudeQueryFn = query,
  adapterOptions?: ClaudeAdapterOptions,
): HarnessAdapter["Service"] => ({
  forkSession: Effect.fn("ClaudeAdapter.forkSession")(function* (request: ForkRequest) {
    if (request._tag !== "Claude") {
      return yield* new HarnessError({
        reason: new InvalidConfig({
          harness: "claude",
          message: `ClaudeAdapter cannot fork target "${request._tag}"`,
        }),
      });
    }
    const options: ForkSessionOptions = { dir: request.cwd };
    if (Predicate.isNotUndefined(request.title)) {
      options.title = request.title;
    }
    const result = yield* Effect.tryPromise({
      try: () => (adapterOptions?.forkSession ?? sdkForkSession)(request.sessionId, options),
      catch: (cause) =>
        toTurnFailed(
          `Failed to fork Claude session: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
        ),
    });
    const forkedSessionId = yield* decodeSessionId(result.sessionId).pipe(
      Effect.mapError((err) =>
        toTurnFailed(`Invalid sessionId returned by Claude forkSession: ${String(err)}`),
      ),
    );
    if (forkedSessionId === request.sessionId) {
      return yield* toTurnFailed(
        "Claude forkSession returned the source sessionId instead of a new session",
      );
    }
    return forkedSessionId;
  }),
  runTurn: (request, onRequest) => {
    if (request.target._tag !== "Claude") {
      return Stream.fail(
        new HarnessError({
          reason: new InvalidConfig({
            harness: "claude",
            message: `ClaudeAdapter cannot run target "${request.target._tag}"`,
          }),
        }),
      );
    }

    const claudeTarget = request.target;

    return Stream.unwrap(
      Effect.gen(function* () {
        const ctx = yield* Effect.context<never>();
        const runPromise = Effect.runPromiseWith(ctx);
        const refs: TurnRefs = {
          session: yield* Ref.make(Option.none<SessionId>()),
          lastUsedTokens: yield* Ref.make(Option.none<number>()),
          subagents: yield* Ref.make<ReadonlyMap<string, Subagent>>(new Map()),
          completed: yield* Ref.make(Option.none<TurnCompleted>()),
          rejectedLimit: yield* Ref.make(Option.none<UsageWindow>()),
        };
        const modeRef = yield* Ref.make<PermissionMode>(request.mode);
        const turnClosed = yield* Deferred.make<void>();
        const requestedThinking: ClaudeThinkingLevel =
          claudeTarget.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
        const supportedThinking = Predicate.isNotUndefined(adapterOptions?.resolveSupportedThinking)
          ? yield* adapterOptions.resolveSupportedThinking(claudeTarget.model)
          : undefined;
        const effort: ClaudeThinkingLevel | undefined = Predicate.isNotUndefined(supportedThinking)
          ? clampThinkingLevel(requestedThinking, supportedThinking)
          : requestedThinking;
        const options = buildClaudeOptions(
          { ...request, target: claudeTarget },
          effort,
          modeRef,
          turnClosed,
          runPromise,
          onRequest,
        );

        const handle = yield* Effect.acquireRelease(
          Effect.try({
            try: () => queryFn({ prompt: request.prompt, options }),
            catch: (cause) =>
              new HarnessError({
                reason: new StartupFailed({
                  harness: "claude",
                  message: `Failed to start Claude query: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
                }),
              }),
          }),
          (q) =>
            Deferred.succeed(turnClosed, undefined).pipe(
              Effect.andThen(Effect.tryPromise(() => q.interrupt()).pipe(Effect.ignore)),
              Effect.andThen(Effect.sync(() => q.close())),
            ),
        );

        return Stream.fromAsyncIterable(handle, (cause) =>
          toTurnFailed(Predicate.isError(cause) ? cause.message : String(cause)),
        ).pipe(
          Stream.mapEffect((msg) => mapSdkMessage(msg, refs)),
          Stream.flatMap((events) => Stream.fromIterable(events)),
          Stream.concat(
            Stream.fromIterableEffect(Ref.get(refs.completed).pipe(Effect.map(Option.toArray))),
          ),
          Stream.catch((err) =>
            Stream.unwrap(
              Ref.get(refs.rejectedLimit).pipe(
                Effect.map((rejected) => {
                  const limitMessage = detectUsageLimitFailure(
                    "claude",
                    err.reason.message,
                    Option.getOrUndefined(rejected),
                  );
                  return Stream.fail(
                    Predicate.isNotUndefined(limitMessage) ? toTurnFailed(limitMessage) : err,
                  );
                }),
              ),
            ),
          ),
        );
      }),
    );
  },
});

export const makeClaudeAdapterLayer = (
  queryFn: ClaudeQueryFn = query,
  adapterOptions?: ClaudeAdapterOptions,
): Layer.Layer<HarnessAdapter> =>
  Layer.succeed(HarnessAdapter, makeClaudeAdapter(queryFn, adapterOptions));

export const ClaudeAdapterLayer: Layer.Layer<HarnessAdapter> = makeClaudeAdapterLayer();
