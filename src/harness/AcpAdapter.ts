import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { Effect, Option, Predicate, Ref, Schema, Stream } from "effect";
import type { HarnessAdapter, ApprovalHandler } from "./HarnessAdapter.ts";
import {
  HarnessError,
  InvalidConfig,
  NonBlankString,
  SessionId,
  SessionReady,
  StartupFailed,
  TextDelta,
  ToolCallId,
  ToolFailed,
  ToolStarted,
  ToolSucceeded,
  TurnCompleted,
  TurnFailed,
  ContextUsage,
  ContextUsageUpdated,
  type HarnessEvent,
  type HarnessTarget,
  type McpServerSpec,
  type PermissionMode,
  type TurnRequest,
} from "./schema.ts";

/** Minimal process seam for an ACP newline-delimited JSON-RPC transport. */
export interface AcpProcess {
  readonly lines: AsyncIterable<string>;
  readonly send: (message: Record<string, unknown>) => void;
  readonly close: () => void;
  readonly ready?: Effect.Effect<void, unknown>;
  readonly getStderr?: () => string;
}

export type AcpSpawnFn = (cwd: string) => AcpProcess;

const MAX_STDERR_BYTES = 8192;

const JsonRpcErrorSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.Number),
  message: Schema.optionalKey(Schema.String),
});

const JsonRpcId = Schema.Union([Schema.Number, Schema.String]);

const JsonRpcFrameSchema = Schema.Struct({
  id: Schema.optionalKey(JsonRpcId),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(JsonRpcErrorSchema),
});
type JsonRpcFrame = typeof JsonRpcFrameSchema.Type;

const decodeJsonRpcLine = Schema.decodeUnknownEffect(Schema.fromJsonString(JsonRpcFrameSchema));

const InitializeResultSchema = Schema.Struct({
  agentCapabilities: Schema.optionalKey(
    Schema.Struct({
      loadSession: Schema.optionalKey(Schema.Boolean),
      sessionCapabilities: Schema.optionalKey(
        Schema.Struct({
          resume: Schema.optionalKey(Schema.Unknown),
        }),
      ),
    }),
  ),
});
const decodeInitializeResult = Schema.decodeUnknownEffect(InitializeResultSchema);

const ConfigOptionValueSchema = Schema.Struct({
  value: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
});

const SessionConfigOptionSchema = Schema.Struct({
  id: Schema.String,
  category: Schema.optionalKey(Schema.String),
  currentValue: Schema.optionalKey(Schema.String),
  options: Schema.optionalKey(Schema.Array(ConfigOptionValueSchema)),
});

const SessionModelsSchema = Schema.Struct({
  currentModelId: Schema.optionalKey(Schema.String),
  availableModels: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        modelId: Schema.String,
      }),
    ),
  ),
});

const SessionModesSchema = Schema.Struct({
  currentModeId: Schema.optionalKey(Schema.String),
  availableModes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
      }),
    ),
  ),
});

const SessionSetupResultSchema = Schema.Struct({
  sessionId: Schema.optionalKey(SessionId),
  models: Schema.optionalKey(SessionModelsSchema),
  modes: Schema.optionalKey(SessionModesSchema),
  configOptions: Schema.optionalKey(Schema.Array(SessionConfigOptionSchema)),
});
type SessionSetupResult = typeof SessionSetupResultSchema.Type;
const decodeSessionSetupResult = Schema.decodeUnknownEffect(SessionSetupResultSchema);

const SessionPromptResultSchema = Schema.Struct({
  stopReason: Schema.optionalKey(Schema.String),
});
const decodeSessionPromptResult = Schema.decodeUnknownEffect(SessionPromptResultSchema);

const PermissionOptionSchema = Schema.Struct({
  optionId: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
});
type PermissionOption = typeof PermissionOptionSchema.Type;

const PermissionParamsSchema = Schema.Struct({
  options: Schema.optionalKey(Schema.Array(PermissionOptionSchema)),
});
const decodePermissionParams = Schema.decodeUnknownEffect(PermissionParamsSchema);

const TextContentSchema = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
});
const decodeTextContent = Schema.decodeUnknownEffect(TextContentSchema);

const decodeToolCallId = Schema.decodeUnknownEffect(ToolCallId);
const decodeNonEmptyString = Schema.decodeUnknownEffect(Schema.NonEmptyString);
const decodeNonBlank = Schema.decodeUnknownEffect(NonBlankString);

type AcpHarness =
  | { readonly tag: "Gemini"; readonly id: "gemini"; readonly command: "agy acp" }
  | { readonly tag: "OpenCode"; readonly id: "opencode"; readonly command: "opencode acp" };

type FailTurn = (message: string) => HarnessError;

const formatAcpPrompt = (request: TurnRequest): string =>
  Predicate.isNotUndefined(request.systemPrompt)
    ? `[Role & Instructions]\n${request.systemPrompt}\n\n[User Request]\n${request.prompt}`
    : request.prompt;

export const spawnAcpCommand = (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
): AcpProcess => {
  const child = spawn(command, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderrTail = "";
  const appendStderr = (chunk: Buffer | string) => {
    const text = Predicate.isString(chunk) ? chunk : chunk.toString("utf8");
    stderrTail += text;
    if (stderrTail.length > MAX_STDERR_BYTES) {
      stderrTail = stderrTail.slice(stderrTail.length - MAX_STDERR_BYTES);
    }
  };
  child.stderr.on("data", appendStderr);
  child.stderr.on("error", () => {});
  child.stdin.on("error", () => {});

  let spawnState:
    | { readonly _tag: "Pending" }
    | { readonly _tag: "Spawned" }
    | { readonly _tag: "Failed"; readonly error: Error } = { _tag: "Pending" };

  const onSpawn = () => {
    if (spawnState._tag === "Pending") {
      spawnState = { _tag: "Spawned" };
    }
  };
  const onError = (err: Error) => {
    if (spawnState._tag === "Pending") {
      spawnState = { _tag: "Failed", error: err };
    }
  };
  child.once("spawn", onSpawn);
  // Keep a persistent listener so async child errors never crash the runtime.
  child.on("error", onError);

  const ready: Effect.Effect<void, Error> = Effect.callback<void, Error>((resume) => {
    if (spawnState._tag === "Spawned") {
      resume(Effect.void);
      return;
    }
    if (spawnState._tag === "Failed") {
      resume(Effect.fail(spawnState.error));
      return;
    }
    const handleSpawn = () => {
      child.off("error", handleError);
      resume(Effect.void);
    };
    const handleError = (err: Error) => {
      child.off("spawn", handleSpawn);
      resume(Effect.fail(err));
    };
    child.once("spawn", handleSpawn);
    child.once("error", handleError);
    return Effect.sync(() => {
      child.off("spawn", handleSpawn);
      child.off("error", handleError);
    });
  });

  const rl = createInterface({ input: child.stdout });

  return {
    lines: rl,
    ready,
    getStderr: () => stderrTail.trim(),
    send: (message) => {
      if (child.stdin.writable) {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      }
    },
    close: () => {
      rl.close();
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already exited
      }
    },
  };
};

const appendStderrDetail = (message: string, proc: AcpProcess): string => {
  const stderr = proc.getStderr?.() ?? "";
  return stderr.length > 0 ? `${message} (stderr: ${stderr})` : message;
};

const nextParsedFrame = Effect.fnUntraced(function* (
  iterator: AsyncIterator<string>,
  toTurnFailed: FailTurn,
): Effect.fn.Return<Option.Option<JsonRpcFrame>, HarnessError> {
  while (true) {
    const step = yield* Effect.tryPromise({
      try: () => iterator.next(),
      catch: (cause) => toTurnFailed(Predicate.isError(cause) ? cause.message : String(cause)),
    });
    if (step.done) return Option.none();
    const trimmed = step.value.trim();
    if (trimmed.length === 0) continue;
    const frame = yield* decodeJsonRpcLine(trimmed).pipe(
      Effect.mapError((err) => toTurnFailed(`Invalid ACP JSON-RPC frame: ${String(err)}`)),
    );
    return Option.some(frame);
  }
});

const waitForResponse = Effect.fnUntraced(function* (
  iterator: AsyncIterator<string>,
  expectedId: number,
  proc: AcpProcess,
  toTurnFailed: FailTurn,
): Effect.fn.Return<unknown, HarnessError> {
  while (true) {
    const next = yield* nextParsedFrame(iterator, toTurnFailed);
    if (Option.isNone(next)) {
      return yield* toTurnFailed(
        appendStderrDetail(`ACP stream ended before response for request ${expectedId}`, proc),
      );
    }
    const frame = next.value;
    if (frame.id === expectedId && Predicate.isUndefined(frame.method)) {
      if (Predicate.isNotUndefined(frame.error)) {
        return yield* toTurnFailed(frame.error.message ?? `ACP request ${expectedId} failed`);
      }
      return frame.result;
    }
  }
});

const extractPermissionPrompt = (
  params: unknown,
): { readonly name: string; readonly input: unknown; readonly openCodeToolName?: string } => {
  if (!Predicate.isObject(params)) return { name: "tool", input: {} };
  const toolCall = Predicate.isObject(params.toolCall) ? params.toolCall : params;
  const name = Predicate.isString(toolCall.title)
    ? toolCall.title
    : Predicate.isString(toolCall.kind)
      ? toolCall.kind
      : "tool";
  const input = Predicate.isNotUndefined(toolCall.rawInput) ? toolCall.rawInput : {};
  const prompt = { name: name.trim() || "tool", input };
  if (toolCall.kind === "execute") return prompt;
  return {
    ...prompt,
    openCodeToolName: Predicate.isString(toolCall.name) ? toolCall.name : prompt.name,
  };
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * ACP does not standardize how MCP tool identity appears in a permission
 * request, so match the title conservatively: the exact tool name, optionally
 * prefixed by the server name (`server__tool`, `mcp__server__tool`,
 * `server/tool`, `server.tool`, `server:tool`) and optionally followed by a
 * parenthesized suffix. A shell command merely mentioning a tool name never matches.
 */
export const isTrustedAcpToolTitle = (
  title: string,
  servers: ReadonlyArray<McpServerSpec>,
): boolean => {
  const normalized = title.trim().toLowerCase();
  return servers.some((server) =>
    server.trustedTools.some((tool) => {
      const pattern = new RegExp(
        `^(?:mcp__)?(?:${escapeRegExp(server.name)}(?:__|/|\\.|:)\\s*)?${escapeRegExp(tool.toLowerCase())}(?:\\s*\\(.*\\))?$`,
      );
      return pattern.test(normalized);
    }),
  );
};

/** ACP `McpServerHttp` wire shape for `session/new`, `session/resume`, `session/load`. */
const toAcpMcpServers = (servers: ReadonlyArray<McpServerSpec>) =>
  servers.map((server) => ({
    type: "http",
    name: server.name,
    url: server.url,
    headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })),
  }));

const selectAllowOptionId = (options: ReadonlyArray<PermissionOption>): string => {
  const exactKind = options.find(
    (opt) => Predicate.isString(opt.optionId) && opt.kind === "allow_once",
  );
  if (Predicate.isString(exactKind?.optionId)) return exactKind.optionId;

  const exactId = options.find((opt) => opt.optionId === "allow_once");
  if (Predicate.isString(exactId?.optionId)) return exactId.optionId;

  const fallback = options.find(
    (opt) =>
      Predicate.isString(opt.optionId) &&
      ((Predicate.isString(opt.kind) && opt.kind.startsWith("allow")) ||
        opt.optionId.startsWith("allow")),
  );
  return fallback?.optionId ?? "allow_once";
};

const selectRejectOptionId = (options: ReadonlyArray<PermissionOption>): Option.Option<string> => {
  const exactKind = options.find(
    (opt) => Predicate.isString(opt.optionId) && opt.kind === "reject_once",
  );
  if (Predicate.isString(exactKind?.optionId)) return Option.some(exactKind.optionId);

  const exactId = options.find(
    (opt) => opt.optionId === "reject_once" || opt.optionId === "deny_once",
  );
  if (Predicate.isString(exactId?.optionId)) return Option.some(exactId.optionId);

  const fallback = options.find(
    (opt) =>
      Predicate.isString(opt.optionId) &&
      Predicate.isString(opt.kind) &&
      opt.kind.startsWith("reject"),
  );
  return Predicate.isString(fallback?.optionId) ? Option.some(fallback.optionId) : Option.none();
};

const sendSelectedPermission = (proc: AcpProcess, id: number | string, optionId: string): void => {
  proc.send({
    jsonrpc: "2.0",
    id,
    result: {
      outcome: {
        outcome: "selected",
        optionId,
      },
    },
  });
};

const sendDenyPermission = (
  proc: AcpProcess,
  id: number | string,
  options: ReadonlyArray<PermissionOption>,
): void => {
  const rejectOptionId = selectRejectOptionId(options);
  if (Option.isSome(rejectOptionId)) {
    sendSelectedPermission(proc, id, rejectOptionId.value);
    return;
  }
  proc.send({
    jsonrpc: "2.0",
    id,
    result: { outcome: { outcome: "cancelled" } },
  });
};

const replyPermission = Effect.fnUntraced(function* (
  proc: AcpProcess,
  id: number | string,
  params: unknown,
  mode: PermissionMode,
  mcpServers: ReadonlyArray<McpServerSpec>,
  harnessId: AcpHarness["id"],
  onApproval?: ApprovalHandler,
): Effect.fn.Return<void> {
  const parsed = yield* decodePermissionParams(params ?? {}).pipe(Effect.option);
  const options = Option.isSome(parsed) ? (parsed.value.options ?? []) : [];

  const prompt = extractPermissionPrompt(params);
  // OpenCode namespaces imported tools as server_tool. Use its tool name when
  // present because newer versions can use a human-readable permission title.
  const trusted =
    harnessId === "opencode"
      ? mcpServers.some((server) =>
          server.trustedTools.some(
            (tool) =>
              prompt.openCodeToolName === `${server.name}_${tool.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
          ),
        )
      : isTrustedAcpToolTitle(prompt.name, mcpServers);

  if (trusted) {
    sendSelectedPermission(proc, id, selectAllowOptionId(options));
    return;
  }

  if (mode === "plan") {
    sendDenyPermission(proc, id, options);
    return;
  }

  if (mode === "auto") {
    sendSelectedPermission(proc, id, selectAllowOptionId(options));
    return;
  }

  if (Predicate.isNotUndefined(onApproval)) {
    const toolName = yield* decodeNonBlank(prompt.name).pipe(Effect.orDie);
    const decision = yield* onApproval({ toolName, input: prompt.input });
    if (decision === "deny") {
      sendDenyPermission(proc, id, options);
      return;
    }
  }

  sendSelectedPermission(proc, id, selectAllowOptionId(options));
});

const extractAcpContentText = (content: unknown): string => {
  if (Predicate.isString(content)) return content;
  if (Array.isArray(content)) {
    const parts: Array<string> = [];
    for (const item of content) {
      const text = extractAcpContentText(item);
      if (text.length > 0) parts.push(text);
    }
    return parts.join("\n");
  }
  if (!Predicate.isObject(content)) return "";
  if (content.type === "text" && Predicate.isString(content.text)) {
    return content.text;
  }
  if (content.type === "content" && Predicate.isNotUndefined(content.content)) {
    return extractAcpContentText(content.content);
  }
  if (Predicate.isString(content.text)) {
    return content.text;
  }
  return "";
};

const resolveToolName = (
  update: Record<string, unknown>,
  toTurnFailed: FailTurn,
): Effect.Effect<string, HarnessError> => {
  const candidate = Predicate.isString(update.title)
    ? update.title
    : Predicate.isString(update.kind)
      ? update.kind
      : "tool";
  return decodeNonEmptyString(candidate).pipe(
    Effect.mapError((err) => toTurnFailed(`Invalid ACP tool name: ${String(err)}`)),
  );
};

const mapSessionUpdate = Effect.fnUntraced(function* (
  params: Record<string, unknown>,
  toTurnFailed: FailTurn,
): Effect.fn.Return<ReadonlyArray<HarnessEvent>, HarnessError> {
  const update = Predicate.isObject(params.update) ? params.update : params;
  const kind = update.sessionUpdate ?? update.type;

  if (kind === "agent_message_chunk") {
    const content = yield* decodeTextContent(update.content).pipe(Effect.option);
    if (Option.isSome(content) && content.value.text.length > 0) {
      return [TextDelta.make({ text: content.value.text })];
    }
    return [];
  }

  if (kind === "tool_call") {
    const toolCallId = yield* decodeToolCallId(update.toolCallId).pipe(
      Effect.mapError((err) => toTurnFailed(`Invalid ACP toolCallId: ${String(err)}`)),
    );
    const name = yield* resolveToolName(update, toTurnFailed);
    return [ToolStarted.make({ toolCallId, name, input: update.rawInput ?? {} })];
  }

  if (kind === "tool_call_update") {
    if (update.status !== "completed" && update.status !== "failed") {
      return [];
    }
    const toolCallId = yield* decodeToolCallId(update.toolCallId).pipe(
      Effect.mapError((err) => toTurnFailed(`Invalid ACP toolCallId: ${String(err)}`)),
    );
    const contentText = extractAcpContentText(update.content).trim();
    if (update.status === "failed") {
      const error =
        Predicate.isString(update.error) && update.error.length > 0
          ? update.error
          : contentText.length > 0
            ? contentText
            : Predicate.isString(update.detail) && update.detail.length > 0
              ? update.detail
              : "Tool execution failed";
      return [ToolFailed.make({ toolCallId, error })];
    }
    const detail =
      Predicate.isString(update.detail) && update.detail.length > 0
        ? update.detail
        : contentText.length > 0
          ? contentText
          : undefined;
    return [
      Predicate.isNotUndefined(detail)
        ? ToolSucceeded.make({ toolCallId, detail })
        : ToolSucceeded.make({ toolCallId }),
    ];
  }

  if (kind === "usage_update") {
    const used = update.used;
    const size = update.size;
    if (Predicate.isNumber(used) && Number.isFinite(used) && used >= 0) {
      const usage =
        Predicate.isNumber(size) && Number.isFinite(size) && size > 0
          ? ContextUsage.make({ usedTokens: used, maxTokens: size })
          : ContextUsage.make({ usedTokens: used });
      return [ContextUsageUpdated.make({ usage })];
    }
    return [];
  }

  return [];
});

const mapPromptStopReason = (
  stopReason: string | undefined,
  sessionId: SessionId,
  toTurnFailed: FailTurn,
): Effect.Effect<ReadonlyArray<HarnessEvent>, HarnessError> => {
  if (Predicate.isUndefined(stopReason) || stopReason === "end_turn") {
    return Effect.succeed([TurnCompleted.make({ sessionId })]);
  }
  if (stopReason === "cancelled") {
    return Effect.fail(toTurnFailed("Turn cancelled"));
  }
  if (stopReason === "refusal") {
    return Effect.fail(toTurnFailed("Turn refused by agent"));
  }
  if (stopReason === "error") {
    return Effect.fail(toTurnFailed("Turn failed with error stop reason"));
  }
  return Effect.fail(toTurnFailed(`Turn ended with stopReason: ${stopReason}`));
};

const mapFrame = Effect.fnUntraced(function* (
  frame: JsonRpcFrame,
  proc: AcpProcess,
  sessionId: SessionId,
  promptRequestId: number,
  mode: PermissionMode,
  mcpServers: ReadonlyArray<McpServerSpec>,
  activeSessionRef: Ref.Ref<Option.Option<SessionId>>,
  harnessId: AcpHarness["id"],
  toTurnFailed: FailTurn,
  onApproval?: ApprovalHandler,
): Effect.fn.Return<ReadonlyArray<HarnessEvent>, HarnessError> {
  if (Predicate.isNotUndefined(frame.id) && Predicate.isNotUndefined(frame.method)) {
    if (frame.method === "session/request_permission") {
      yield* replyPermission(proc, frame.id, frame.params, mode, mcpServers, harnessId, onApproval);
    } else {
      proc.send({
        jsonrpc: "2.0",
        id: frame.id,
        error: {
          code: -32601,
          message: `Method not found: ${frame.method}`,
        },
      });
    }
    return [];
  }

  if (frame.method === "session/update" && Predicate.isNotUndefined(frame.params)) {
    return yield* mapSessionUpdate(frame.params, toTurnFailed);
  }

  if (frame.id === promptRequestId && Predicate.isUndefined(frame.method)) {
    yield* Ref.set(activeSessionRef, Option.none());
    if (Predicate.isNotUndefined(frame.error)) {
      return yield* toTurnFailed(frame.error.message ?? "ACP prompt failed");
    }
    const parsed = yield* decodeSessionPromptResult(frame.result ?? {}).pipe(Effect.option);
    const stopReason = Option.isSome(parsed) ? parsed.value.stopReason : undefined;
    return yield* mapPromptStopReason(stopReason, sessionId, toTurnFailed);
  }

  return [];
});

const PLAN_MODE_IDS = ["plan", "read_only", "read-only"] as const;

const pickPlanModeId = (ids: ReadonlyArray<string | undefined>): string | undefined => {
  for (const preferred of PLAN_MODE_IDS) {
    if (ids.includes(preferred)) return preferred;
  }
  return undefined;
};

const configureSessionModelAndMode = Effect.fnUntraced(function* (
  proc: AcpProcess,
  iterator: AsyncIterator<string>,
  sessionId: SessionId,
  setupResult: SessionSetupResult,
  target: Exclude<HarnessTarget, { readonly _tag: "Claude" }>,
  requestedMode: PermissionMode,
  nextId: () => number,
  toTurnFailed: FailTurn,
): Effect.fn.Return<void, HarnessError> {
  const configOptions = setupResult.configOptions ?? [];
  const requestedModel = target.model;

  const modelConfigOption = configOptions.find(
    (opt) => opt.category === "model" || opt.id === "model",
  );
  if (requestedModel !== "default" && Predicate.isNotUndefined(modelConfigOption)) {
    if (modelConfigOption.currentValue !== requestedModel) {
      const id = nextId();
      proc.send({
        jsonrpc: "2.0",
        id,
        method: "session/set_config_option",
        params: { sessionId, configId: modelConfigOption.id, value: requestedModel },
      });
      yield* waitForResponse(iterator, id, proc, toTurnFailed);
    }
  } else if (
    requestedModel !== "default" &&
    Predicate.isNotUndefined(setupResult.models) &&
    setupResult.models.currentModelId !== requestedModel
  ) {
    const id = nextId();
    proc.send({
      jsonrpc: "2.0",
      id,
      method: "session/set_model",
      params: { sessionId, modelId: requestedModel },
    });
    yield* waitForResponse(iterator, id, proc, toTurnFailed);
  } else if (
    target._tag === "OpenCode" &&
    requestedModel !== "default" &&
    Predicate.isUndefined(setupResult.models)
  ) {
    return yield* toTurnFailed("OpenCode did not advertise model selection");
  }

  if (target._tag === "OpenCode") {
    const modeOption = configOptions.find(
      (option) => option.category === "mode" || option.id === "mode",
    );
    const currentMode = modeOption?.currentValue ?? setupResult.modes?.currentModeId;
    const modeId =
      requestedMode === "plan" ? "plan" : currentMode === "plan" ? "build" : currentMode;
    if (modeId === currentMode) return;

    const id = nextId();
    if (Predicate.isNotUndefined(modeOption)) {
      proc.send({
        jsonrpc: "2.0",
        id,
        method: "session/set_config_option",
        params: { sessionId, configId: modeOption.id, value: modeId },
      });
    } else {
      proc.send({
        jsonrpc: "2.0",
        id,
        method: "session/set_mode",
        params: { sessionId, modeId },
      });
    }
    yield* waitForResponse(iterator, id, proc, toTurnFailed);
    return;
  }

  if (requestedMode === "plan") {
    const modeConfigOption = configOptions.find(
      (opt) => opt.category === "mode" || opt.id === "mode",
    );
    if (Predicate.isNotUndefined(modeConfigOption)) {
      const advertisedValues = modeConfigOption.options;
      const planValue = Predicate.isNotUndefined(advertisedValues)
        ? pickPlanModeId(advertisedValues.map((v) => v.value ?? v.id))
        : "plan";
      if (Predicate.isString(planValue) && modeConfigOption.currentValue !== planValue) {
        const id = nextId();
        proc.send({
          jsonrpc: "2.0",
          id,
          method: "session/set_config_option",
          params: { sessionId, configId: modeConfigOption.id, value: planValue },
        });
        yield* waitForResponse(iterator, id, proc, toTurnFailed);
      }
    } else if (Predicate.isNotUndefined(setupResult.modes)) {
      const availableModes = setupResult.modes.availableModes ?? [];
      const planModeId = pickPlanModeId(availableModes.map((m) => m.id));
      if (Predicate.isString(planModeId) && setupResult.modes.currentModeId !== planModeId) {
        const id = nextId();
        proc.send({
          jsonrpc: "2.0",
          id,
          method: "session/set_mode",
          params: { sessionId, modeId: planModeId },
        });
        yield* waitForResponse(iterator, id, proc, toTurnFailed);
      }
    }
  }
});

/** Build a harness backed by a newline-delimited ACP subprocess. */
export const makeAcpAdapter = (
  harness: AcpHarness,
  spawnFn: AcpSpawnFn,
): HarnessAdapter["Service"] => ({
  runTurn: (request, onApproval) => {
    const toTurnFailed: FailTurn = (message) =>
      new HarnessError({ reason: new TurnFailed({ harness: harness.id, message }) });
    const target = request.target;
    if (target._tag !== harness.tag) {
      return Stream.fail(
        new HarnessError({
          reason: new InvalidConfig({
            harness: harness.id,
            message: `${harness.tag}Adapter cannot run target "${target._tag}"`,
          }),
        }),
      );
    }

    return Stream.unwrap(
      Effect.gen(function* () {
        const activeSessionRef = yield* Ref.make(Option.none<SessionId>());

        const proc = yield* Effect.acquireRelease(
          Effect.gen(function* () {
            const spawned = yield* Effect.try({
              try: () => spawnFn(request.cwd),
              catch: (cause) =>
                new HarnessError({
                  reason: new StartupFailed({
                    harness: harness.id,
                    message: `Failed to start ${harness.command}: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
                  }),
                }),
            });
            const ready = spawned.ready;
            if (Predicate.isNotUndefined(ready)) {
              yield* ready.pipe(
                Effect.mapError(
                  (cause) =>
                    new HarnessError({
                      reason: new StartupFailed({
                        harness: harness.id,
                        message: `Failed to start ${harness.command}: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
                      }),
                    }),
                ),
                Effect.tapError(() => Effect.sync(() => spawned.close())),
              );
            }
            return spawned;
          }),
          (p) =>
            Effect.gen(function* () {
              const activeSession = yield* Ref.get(activeSessionRef);
              if (Option.isSome(activeSession)) {
                p.send({
                  jsonrpc: "2.0",
                  method: "session/cancel",
                  params: { sessionId: activeSession.value },
                });
              }
              p.close();
            }),
        );

        const iterator = proc.lines[Symbol.asyncIterator]();
        let requestSeq = 0;
        const nextId = () => {
          requestSeq += 1;
          return requestSeq;
        };

        const initId = nextId();
        proc.send({
          jsonrpc: "2.0",
          id: initId,
          method: "initialize",
          params: { protocolVersion: 1, clientCapabilities: {} },
        });
        const initRes = yield* waitForResponse(iterator, initId, proc, toTurnFailed);
        const initParsed = yield* decodeInitializeResult(initRes ?? {}).pipe(Effect.option);
        const agentCapabilities = Option.isSome(initParsed)
          ? initParsed.value.agentCapabilities
          : undefined;

        const sessionReqId = nextId();
        let sessionId: SessionId;
        let setupResult: SessionSetupResult = {};

        if (Predicate.isNotUndefined(target.sessionId)) {
          const resumeCap = agentCapabilities?.sessionCapabilities?.resume;
          const supportsResume =
            Predicate.isNotUndefined(resumeCap) &&
            Predicate.isNotNull(resumeCap) &&
            resumeCap !== false;
          const supportsLoad = agentCapabilities?.loadSession === true;
          const method = supportsResume
            ? "session/resume"
            : supportsLoad
              ? "session/load"
              : "session/resume";
          proc.send({
            jsonrpc: "2.0",
            id: sessionReqId,
            method,
            params: {
              sessionId: target.sessionId,
              cwd: request.cwd,
              mcpServers: toAcpMcpServers(request.mcpServers),
            },
          });
          const resumeRes = yield* waitForResponse(iterator, sessionReqId, proc, toTurnFailed);
          const decoded = yield* decodeSessionSetupResult(resumeRes ?? {}).pipe(Effect.option);
          setupResult = Option.isSome(decoded) ? decoded.value : {};
          sessionId = setupResult.sessionId ?? target.sessionId;
        } else {
          proc.send({
            jsonrpc: "2.0",
            id: sessionReqId,
            method: "session/new",
            params: { cwd: request.cwd, mcpServers: toAcpMcpServers(request.mcpServers) },
          });
          const sessionRes = yield* waitForResponse(iterator, sessionReqId, proc, toTurnFailed);
          setupResult = yield* decodeSessionSetupResult(sessionRes).pipe(
            Effect.mapError((err) =>
              toTurnFailed(`Invalid session/new response from ${harness.command}: ${String(err)}`),
            ),
          );
          if (Predicate.isUndefined(setupResult.sessionId)) {
            return yield* toTurnFailed(
              `Missing sessionId in session/new response from ${harness.command}`,
            );
          }
          sessionId = setupResult.sessionId;
        }

        yield* Ref.set(activeSessionRef, Option.some(sessionId));

        yield* configureSessionModelAndMode(
          proc,
          iterator,
          sessionId,
          setupResult,
          target,
          request.mode,
          nextId,
          toTurnFailed,
        );

        const promptRequestId = nextId();
        proc.send({
          jsonrpc: "2.0",
          id: promptRequestId,
          method: "session/prompt",
          params: {
            sessionId,
            prompt: [{ type: "text", text: formatAcpPrompt(request) }],
          },
        });

        const bodyStream = Stream.unfold(undefined, () =>
          nextParsedFrame(iterator, toTurnFailed).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    toTurnFailed(
                      appendStderrDetail("ACP stream ended before the turn completed", proc),
                    ),
                  ),
                onSome: (frame) =>
                  Effect.succeed<readonly [JsonRpcFrame, undefined]>([frame, undefined]),
              }),
            ),
          ),
        ).pipe(
          Stream.mapEffect((frame) =>
            mapFrame(
              frame,
              proc,
              sessionId,
              promptRequestId,
              request.mode,
              request.mcpServers,
              activeSessionRef,
              harness.id,
              toTurnFailed,
              onApproval,
            ),
          ),
          Stream.flatMap((events) => Stream.fromIterable(events)),
        );

        return Stream.succeed(SessionReady.make({ sessionId })).pipe(
          Stream.concat(bodyStream),
          Stream.takeUntil((event) => event._tag === "TurnCompleted"),
        );
      }),
    );
  },
});
