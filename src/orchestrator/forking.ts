import { Match, Predicate } from "effect";
import {
  ClaudeForkRequest,
  ClaudeTarget,
  GeminiForkRequest,
  GeminiTarget,
  NonBlankString,
  OpenCodeForkRequest,
  OpenCodeTarget,
  type ForkRequest,
  type HarnessTarget,
  type SessionId,
} from "../harness/schema.ts";
import {
  type BotSessionOwner,
  ChatSession,
  type ChatSessionId,
  ForkedFromBot,
  ForkedFromOneOff,
  InheritedTurnOrigin,
  OneOffSessionOwner,
  TaskCancelled,
  TaskDone,
  TaskFailed,
  TaskId,
  TaskOneOffOwner,
  TaskRecord,
  type ForkOrigin,
  type TaskState,
} from "./schema.ts";

export type ForkableSessionOwner = typeof BotSessionOwner.Type | typeof OneOffSessionOwner.Type;

export const withTargetSessionId = (target: HarnessTarget, sessionId: SessionId): HarnessTarget =>
  Match.type<HarnessTarget>().pipe(
    Match.tagsExhaustive({
      Claude: (t) => ClaudeTarget.make({ ...t, sessionId }),
      Gemini: (t) => GeminiTarget.make({ ...t, sessionId }),
      OpenCode: (t) => OpenCodeTarget.make({ ...t, sessionId }),
    }),
  )(target);

export const defaultForkTitle = (sourceName: NonBlankString): NonBlankString =>
  NonBlankString.make(`Fork of ${sourceName}`);

export const buildForkRequest = (params: {
  readonly target: HarnessTarget;
  readonly sessionId: SessionId;
  readonly cwd: NonBlankString;
  readonly title: NonBlankString;
  readonly systemPrompt: NonBlankString | undefined;
}): ForkRequest =>
  Match.type<HarnessTarget>().pipe(
    Match.tagsExhaustive({
      Claude: () =>
        ClaudeForkRequest.make({
          sessionId: params.sessionId,
          cwd: params.cwd,
          title: params.title,
        }),
      Gemini: () =>
        Predicate.isNotUndefined(params.systemPrompt)
          ? GeminiForkRequest.make({
              sessionId: params.sessionId,
              cwd: params.cwd,
              systemPrompt: params.systemPrompt,
            })
          : GeminiForkRequest.make({
              sessionId: params.sessionId,
              cwd: params.cwd,
            }),
      OpenCode: () => OpenCodeForkRequest.make({ sessionId: params.sessionId, cwd: params.cwd }),
    }),
  )(params.target);

export const buildForkOrigin = (
  sourceSessionId: ChatSessionId,
  owner: ForkableSessionOwner,
  sourceName: NonBlankString,
  forkedAt: number,
): ForkOrigin =>
  Match.type<ForkableSessionOwner>().pipe(
    Match.tagsExhaustive({
      Bot: ({ botId }) =>
        ForkedFromBot.make({
          sourceSessionId,
          sourceBotId: botId,
          sourceName,
          forkedAt,
        }),
      OneOff: () =>
        ForkedFromOneOff.make({
          sourceSessionId,
          sourceName,
          forkedAt,
        }),
    }),
  )(owner);

/**
 * Builds the new one-off `ChatSession` for a fork. Inherits model, folder,
 * permission mode, system prompt, and context usage, but drops bot identity
 * and `notesSeen` so the fork never receives or updates bot notes.
 */
export const buildForkedChatSession = (params: {
  readonly id: ChatSessionId;
  readonly source: ChatSession;
  readonly sourceOwner: ForkableSessionOwner;
  readonly sourceName: NonBlankString;
  readonly title: NonBlankString;
  readonly forkedSessionId: SessionId;
  readonly now: number;
}): ChatSession => {
  const { id, source, sourceOwner, sourceName, title, forkedSessionId, now } = params;
  const base = {
    id,
    projectId: source.projectId,
    owner: OneOffSessionOwner.make({ title }),
    target: withTargetSessionId(source.target, forkedSessionId),
    cwd: source.cwd,
    // An approved plan and always-allow grants belong to the source conversation only.
    mode: source.planApproved ? ("plan" as const) : source.mode,
    setup: "full" as const,
    forkedFrom: buildForkOrigin(source.id, sourceOwner, sourceName, now),
    archived: false,
    createdAt: now,
    updatedAt: now,
  };
  const systemPrompt = source.systemPrompt;
  const contextUsage = source.contextUsage;
  if (Predicate.isNotUndefined(systemPrompt) && Predicate.isNotUndefined(contextUsage)) {
    return ChatSession.make({ ...base, systemPrompt, contextUsage });
  }
  if (Predicate.isNotUndefined(systemPrompt)) {
    return ChatSession.make({ ...base, systemPrompt });
  }
  if (Predicate.isNotUndefined(contextUsage)) {
    return ChatSession.make({ ...base, contextUsage });
  }
  return ChatSession.make(base);
};

/**
 * Copies a terminal turn state for a fork snapshot. Omits `costUsd` on `Done`
 * so spending is never double-counted across original and forked conversations.
 */
const copyTaskStateForFork = (state: TaskState): TaskState =>
  Match.type<TaskState>().pipe(
    Match.tagsExhaustive({
      Done: (s) =>
        TaskDone.make({
          prompt: s.prompt,
          output: s.output,
          answerStart: s.answerStart,
          sessionId: s.sessionId,
        }),
      Failed: (s) =>
        Predicate.isNotUndefined(s.sessionId)
          ? TaskFailed.make({
              prompt: s.prompt,
              error: s.error,
              output: s.output,
              sessionId: s.sessionId,
            })
          : TaskFailed.make({
              prompt: s.prompt,
              error: s.error,
              output: s.output,
            }),
      Cancelled: (s) =>
        Predicate.isNotUndefined(s.sessionId)
          ? TaskCancelled.make({
              prompt: s.prompt,
              output: s.output,
              sessionId: s.sessionId,
            })
          : TaskCancelled.make({
              prompt: s.prompt,
              output: s.output,
            }),
      Running: (s) =>
        Predicate.isNotUndefined(s.sessionId)
          ? TaskCancelled.make({ prompt: s.prompt, output: "", sessionId: s.sessionId })
          : TaskCancelled.make({ prompt: s.prompt, output: "" }),
      WaitingApproval: (s) =>
        Predicate.isNotUndefined(s.sessionId)
          ? TaskCancelled.make({ prompt: s.prompt, output: "", sessionId: s.sessionId })
          : TaskCancelled.make({ prompt: s.prompt, output: "" }),
    }),
  )(state);

/**
 * Snapshots a turn from `source` onto `forkSessionId` with a derived `fork-*`
 * ID (never consuming the `task-N` counter or matching work-task dispatch IDs).
 */
export const copyTaskForFork = (params: {
  readonly forkSessionId: ChatSessionId;
  readonly index: number;
  readonly sourceTask: TaskRecord;
  readonly sourceSessionId: ChatSessionId;
  readonly sourceName: NonBlankString;
  readonly toolCount: number;
}): TaskRecord =>
  TaskRecord.make({
    id: TaskId.make(`fork-${params.forkSessionId}-${params.index + 1}`),
    owner: TaskOneOffOwner.make({ chatSessionId: params.forkSessionId }),
    state: copyTaskStateForFork(params.sourceTask.state),
    toolCount: params.toolCount,
    inheritedFrom:
      params.sourceTask.inheritedFrom ??
      InheritedTurnOrigin.make({
        sourceTaskId: params.sourceTask.id,
        sourceSessionId: params.sourceSessionId,
        sourceName: params.sourceName,
      }),
  });
