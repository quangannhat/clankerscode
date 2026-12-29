import { Context, Layer, Match } from "effect";
import type { HttpClient } from "effect/http";
import {
  type Rpc,
  RpcClient,
  type RpcClientError,
  type RpcGroup,
  RpcSerialization,
} from "effect/rpc";
import type { OrchestratorError } from "../orchestrator/schema.ts";
import { OrchestratorRpcs } from "../rpc/OrchestratorRpc.ts";

/** Everything a control-plane call can fail with: its declared errors, or the transport. */
export type ClientFailure =
  | Rpc.Error<RpcGroup.Rpcs<typeof OrchestratorRpcs>>
  | RpcClientError.RpcClientError;

const describeOrchestratorError = Match.type<OrchestratorError["reason"]>().pipe(
  Match.tagsExhaustive({
    ProjectNotFound: () => "That project no longer exists.",
    DuplicateProject: () => "This project already exists.",
    BotNotFound: () => "That bot no longer exists.",
    DuplicateBot: () => "This bot already exists.",
    RoleNotFound: () => "That role no longer exists.",
    RoleInUse: () => "Some bots still have this role. Give them another one first.",
    BotBusy: () => "This bot is working. Wait for it to finish, or stop it first.",
    BotNotesChanged: () =>
      "The bot changed its notes while you were editing. Copy your text, then cancel and edit again.",
    TaskNotFound: () => "That run no longer exists.",
    WorkTaskNotFound: () => "That task no longer exists.",
    WorkTaskBusy: () => "A bot is still working on this task. Wait for it to finish.",
    ApprovalNotFound: () => "This request was already answered, or its run ended.",
    InvalidApprovalResponse: (r) => r.message,
    ChatSessionNotFound: () => "That chat no longer exists.",
    ChatSessionBusy: () => "This chat is working. Wait for it to finish, or stop it first.",
    ChatSessionArchived: () => "This chat is archived, so it can't take new messages.",
    ChatSessionNotOneOff: () => "This chat belongs to a bot. Change the bot instead.",
    ChatSessionNotForkable: (r) =>
      r.reason === "worker_session"
        ? "Delegated worker sessions cannot be forked."
        : "Send a message first to start a session before forking.",
    ForkFailed: (r) => r.message,
    AutoTurnLimitReached: (r) =>
      `This bot took ${r.limit} automatic turns in a row. Send it a message to continue.`,
  }),
);

/** The sentence shown to the user when a call fails. */
export const describeClientFailure = (error: ClientFailure): string => {
  if (error._tag === "OrchestratorError") return describeOrchestratorError(error.reason);
  if (error._tag === "RoutineError") {
    return error.reason._tag === "RoutineExecutionFailed"
      ? error.reason.message
      : error.reason._tag;
  }
  return error.message;
};

/** The typed RPC client, as a browser-safe seam for UI hosts and tests to swap transports. */
export class OrchestratorClient extends Context.Service<
  OrchestratorClient,
  RpcClient.FromGroup<typeof OrchestratorRpcs, RpcClientError.RpcClientError>
>()("clankerscode/ui/OrchestratorClient") {
  static readonly layerHttp = (
    baseUrl: string,
  ): Layer.Layer<OrchestratorClient, never, HttpClient.HttpClient> =>
    Layer.effect(OrchestratorClient, RpcClient.make(OrchestratorRpcs)).pipe(
      Layer.provide(RpcClient.layerProtocolHttp({ url: `${baseUrl}/rpc` })),
      Layer.provide(RpcSerialization.layerNdjson),
    );
}
