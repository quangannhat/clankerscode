import { Effect, Option, Predicate, Schema } from "effect";
import type { AcpConnection, JsonRpcFrame } from "./acpConnection.ts";
import { parseAcpElicitationForm, type ElicitationResponse } from "./acpElicitation.ts";
import type { UserRequestHandler } from "./HarnessAdapter.ts";
import type { McpServerSpec, TurnRequest } from "./schema.ts";
import {
  AcpAllowCallGrant,
  AlwaysAllowOffer,
  ApprovalPrompt,
  NonBlankString,
  QuestionItem,
  QuestionOption,
  QuestionPrompt,
  distinctLabels,
  mergeSessionGrants,
  trimmedText,
} from "./userRequests.ts";

type AcpRequest = Extract<JsonRpcFrame, { readonly _tag: "Request" }>;

const PermissionOptions = Schema.Array(
  Schema.Struct({
    optionId: Schema.optionalKey(Schema.String),
    kind: Schema.optionalKey(Schema.String),
    name: Schema.optionalKey(Schema.String),
  }),
);
type PermissionOptions = typeof PermissionOptions.Type;
const decodePermissionParams = Schema.decodeUnknownOption(
  Schema.Struct({ options: PermissionOptions }),
);

/**
 * ACP allows null for optional tool-call fields, so read each one on its own:
 * one unusable field must not hide the rest from the person approving the call.
 */
export const toolNameOf = (toolCall: Record<string, unknown>): string =>
  [toolCall.title, toolCall.kind].find(Predicate.isString) ?? "tool";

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
    server.trustedTools.some((tool) =>
      new RegExp(
        `^(?:mcp__)?(?:${escapeRegExp(server.name)}(?:__|/|\\.|:)\\s*)?${escapeRegExp(tool.toLowerCase())}(?:\\s*\\(.*\\))?$`,
      ).test(normalized),
    ),
  );
};

/** OpenCode names imported tools `server_tool`. */
const isTrustedOpenCodeTool = (name: string, servers: ReadonlyArray<McpServerSpec>): boolean =>
  servers.some((server) =>
    server.trustedTools.some(
      (tool) => name === `${server.name}_${tool.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
    ),
  );

/** The first option that passes the earliest of `tests` any option passes. */
const pickOptionId = (
  options: PermissionOptions,
  ...tests: ReadonlyArray<(id: string, kind: string) => boolean>
): string | undefined => {
  for (const test of tests) {
    const found = options.find(
      ({ optionId, kind = "" }) => Predicate.isNotUndefined(optionId) && test(optionId, kind),
    );
    if (Predicate.isNotUndefined(found)) return found.optionId;
  }
  return undefined;
};

const allowOptionId = (options: PermissionOptions): string =>
  pickOptionId(
    options,
    (_, kind) => kind === "allow_once",
    (id) => id === "allow_once",
    (id, kind) => kind.startsWith("allow") || id.startsWith("allow"),
  ) ?? "allow_once";

const rejectOptionId = (options: PermissionOptions): string | undefined =>
  pickOptionId(
    options,
    (_, kind) => kind === "reject_once",
    (id) => id === "reject_once" || id === "deny_once",
    (_, kind) => kind.startsWith("reject"),
  );

const decodeShellInput = Schema.decodeUnknownOption(
  Schema.Struct({
    command: Schema.optionalKey(Schema.String),
    CommandLine: Schema.optionalKey(Schema.String),
    cwd: Schema.optionalKey(Schema.String),
    workdir: Schema.optionalKey(Schema.String),
    Cwd: Schema.optionalKey(Schema.String),
  }),
);
const decodeEditInput = Schema.decodeUnknownOption(
  Schema.Struct({
    path: Schema.optionalKey(Schema.String),
    filePath: Schema.optionalKey(Schema.String),
    file_path: Schema.optionalKey(Schema.String),
    TargetFile: Schema.optionalKey(Schema.String),
  }),
);

/**
 * What "always allow" covers for a permission request; none when the request doesn't say
 * precisely enough what would run. Titles alone don't: OpenCode calls any two-file patch
 * "2 files". The agent's own "always" option goes unused because OpenCode remembers it for
 * the whole project, not just this conversation.
 */
const alwaysAllowOf = ({
  kind,
  title,
  rawInput,
}: Record<string, unknown>): Option.Option<AlwaysAllowOffer> => {
  const offer = (label: string, subject: string) =>
    Option.all({
      label: trimmedText(`${label} for this conversation`),
      kind: trimmedText(Predicate.isString(kind) ? kind : "other"),
      subject: trimmedText(subject),
    }).pipe(
      Option.map((fields) =>
        AlwaysAllowOffer.make({
          label: fields.label,
          grants: [AcpAllowCallGrant.make({ kind: fields.kind, subject: fields.subject })],
        }),
      ),
    );

  if (kind === "execute") {
    return Option.flatMap(decodeShellInput(rawInput), (input) => {
      const command = input.command ?? input.CommandLine;
      const folder = input.cwd ?? input.workdir ?? input.Cwd ?? "";
      return Predicate.isUndefined(command)
        ? Option.none()
        : offer("Allow this exact command", JSON.stringify([command, folder]));
    });
  }
  if (kind === "edit") {
    return Option.flatMap(decodeEditInput(rawInput), (input) => {
      const path = input.path ?? input.filePath ?? input.file_path ?? input.TargetFile;
      return Predicate.isUndefined(path) ? Option.none() : offer(`Allow edits to "${path}"`, path);
    });
  }
  return Predicate.isString(title) && Predicate.isObject(rawInput)
    ? offer(`Allow "${title}" with this exact input`, JSON.stringify([title, rawInput]))
    : Option.none();
};

/** Asks the user to pick one of `options`; undefined when they don't, or can't. */
const askWhichOption = Effect.fnUntraced(function* (
  toolCallId: string,
  title: unknown,
  options: PermissionOptions,
  onRequest: UserRequestHandler,
) {
  const names = options.flatMap(({ optionId = "", name = "" }) =>
    Option.toArray(Option.orElse(trimmedText(name), () => trimmedText(optionId))),
  );
  const ids = new Set(options.flatMap(({ optionId }) => (optionId ? [optionId] : [])));
  // Every option needs a label and an id of its own, or an answer could pick the wrong one.
  if (names.length === 0 || names.length < options.length || ids.size < options.length) {
    return undefined;
  }

  const labels = distinctLabels(names);
  const question = QuestionItem.make({
    id: NonBlankString.make(toolCallId.trim()),
    header: NonBlankString.make("Question"),
    question: Option.getOrElse(trimmedText(Predicate.isString(title) ? title : ""), () =>
      NonBlankString.make("Choose an option."),
    ),
    options: labels.map((label) => QuestionOption.make({ label })),
    multiSelect: false,
    allowFreeText: false,
  });
  const response = yield* onRequest(QuestionPrompt.make({ questions: [question] }));
  if (response._tag !== "Answered") return undefined;
  const chosen = response.answers.find((answer) => answer.questionId === question.id);
  return options[labels.findIndex((label) => label === chosen?.selectedLabels[0])]?.optionId;
});

/** Answers what the agent asks during one turn, going to the user through `onRequest`. */
export const makeAcpResponder = (
  { harness, reply }: AcpConnection,
  { mode, mcpServers, grants: savedGrants }: TurnRequest,
  onRequest?: UserRequestHandler,
) => {
  let grants = savedGrants ?? [];

  /** Whether the agent may make this call, asking the user when nothing else settles it. */
  const isAllowed = Effect.fnUntraced(function* (toolCall: Record<string, unknown>) {
    const name = toolNameOf(toolCall).trim() || "tool";
    const trusted =
      harness.id === "opencode"
        ? toolCall.kind !== "execute" &&
          // Newer versions can put a human-readable title beside the tool's name.
          isTrustedOpenCodeTool(
            Predicate.isString(toolCall.name) ? toolCall.name : name,
            mcpServers,
          )
        : isTrustedAcpToolTitle(name, mcpServers);
    if (trusted) return true;
    if (mode !== "default") return mode === "auto";

    const alwaysAllow = alwaysAllowOf(toolCall);
    // Merging adds nothing when the conversation already has the grant.
    const granted = Option.exists(
      alwaysAllow,
      (offer) => mergeSessionGrants(grants, offer.grants).length === grants.length,
    );
    if (granted || Predicate.isUndefined(onRequest)) return true;

    const response = yield* onRequest(
      ApprovalPrompt.make({
        toolName: NonBlankString.make(name),
        input: toolCall.rawInput ?? {},
        alwaysAllow: Option.getOrUndefined(alwaysAllow),
      }),
    );
    if (response._tag === "AllowAlways" && Option.isSome(alwaysAllow)) {
      grants = mergeSessionGrants(grants, alwaysAllow.value.grants);
    }
    return response._tag === "Allow" || response._tag === "AllowAlways";
  });

  const answerPermission = Effect.fnUntraced(function* (params: Record<string, unknown>) {
    const options = Option.match(decodePermissionParams(params), {
      onNone: () => [],
      onSome: (decoded) => decoded.options,
    });
    const toolCall = Predicate.isObject(params.toolCall) ? params.toolCall : params;
    const { toolCallId, title } = toolCall;
    // `agy` asks some questions this way. They always reach the user, even in auto and plan modes.
    if (
      toolCall !== params &&
      Predicate.isString(toolCallId) &&
      toolCallId.startsWith("interaction_")
    ) {
      return Predicate.isUndefined(onRequest)
        ? undefined
        : yield* askWhichOption(toolCallId, title, options, onRequest);
    }
    return (yield* isAllowed(toolCall)) ? allowOptionId(options) : rejectOptionId(options);
  });

  const answerElicitation = Effect.fnUntraced(function* (params: Record<string, unknown>) {
    // Declining cancels OpenCode's whole turn; an empty form tells it the question went unanswered.
    const unanswered: ElicitationResponse =
      harness.id === "opencode" ? { action: "accept", content: {} } : { action: "decline" };
    const parsed = parseAcpElicitationForm(params);
    if (Option.isNone(parsed) || Predicate.isUndefined(onRequest)) return unanswered;
    const response = yield* onRequest(QuestionPrompt.make({ questions: parsed.value.questions }));
    if (response._tag !== "Answered") return unanswered;
    const answered = parsed.value.buildResponse(response.answers);
    // Cancelling would end the turn just like declining.
    return answered.action === "accept" ? answered : unanswered;
  });

  return Effect.fnUntraced(function* ({ id, method, params }: AcpRequest) {
    if (method === "session/request_permission") {
      const optionId = yield* answerPermission(params);
      const outcome = Predicate.isUndefined(optionId)
        ? { outcome: "cancelled" }
        : { outcome: "selected", optionId };
      yield* reply(id, { result: { outcome } });
    } else if (method === "elicitation/create") {
      yield* reply(id, { result: yield* answerElicitation(params) });
    } else {
      yield* reply(id, { error: { code: -32601, message: `Method not found: ${method}` } });
    }
  });
};
