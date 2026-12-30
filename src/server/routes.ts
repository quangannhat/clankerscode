import { Effect, Layer, Match, Option, Predicate, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { DashboardRpcs } from "../domain/dashboard.ts";
import { IssueKey, stageLinks } from "../domain/ticket.ts";
import { ReadModel } from "../runtime/ReadModel.ts";
import { Tickets } from "../workflows/Tickets.ts";
import { Workbench } from "../workflows/Workbench.ts";

const RpcHandlers = DashboardRpcs.toLayer(
  Effect.gen(function* () {
    const tickets = yield* Tickets;
    const workbench = yield* Workbench;
    return DashboardRpcs.of({
      Watch: () => workbench.dashboard,
      Act: ({ action }) =>
        Match.value(action).pipe(
          Match.tagsExhaustive({
            RefreshJiraProjects: () => tickets.refreshJiraProjects,
            PickJiraProject: ({ project, name }) => tickets.pickJiraProject(project, name),
            RemoveJiraProject: ({ project }) => tickets.removeJiraProject(project),
            SyncJiraProject: ({ project }) => Effect.asVoid(tickets.syncJiraProject(project)),
            SyncJira: () => Effect.asVoid(tickets.syncJira),
            ScanTickets: () => Effect.asVoid(tickets.scan),
            StartTicket: ({ issueKey }) => tickets.start(issueKey),
            ForwardCiFailure: ({ issueKey }) => tickets.forwardCiFailure(issueKey),
            RetryTicket: ({ issueKey }) => tickets.retry(issueKey),
            CancelTicket: ({ issueKey }) => tickets.cancel(issueKey),
            MarkNotificationRead: ({ id }) => workbench.markNotificationRead(id),
            MarkAllNotificationsRead: () => workbench.markAllNotificationsRead,
            ClearNotifications: () => workbench.clearNotifications,
            RunRecap: ({ recapId }) => workbench.runRecap(recapId),
            SetPaused: ({ scheduleId, paused }) => workbench.setPaused(scheduleId, paused),
          }),
        ),
    });
  }),
);

const RpcRoute = RpcServer.layer(DashboardRpcs).pipe(
  Layer.provide(RpcServer.layerProtocolHttp({ path: "/rpc" })),
  Layer.provide(RpcHandlers),
  Layer.provide(RpcSerialization.layerNdjson),
);

const ProofParams = Schema.Struct({
  issueKey: IssueKey,
  index: Schema.FiniteFromString.pipe(Schema.check(Schema.isInt())),
});
const notFound = HttpServerResponse.empty({ status: 404 });

/** One proof artifact, by its position. Only files an agent listed can be read. */
const ProofRoute = HttpRouter.add(
  "GET",
  "/proof/:issueKey/:index",
  Effect.gen(function* () {
    const readModel = yield* ReadModel;
    const { issueKey, index } = yield* HttpRouter.schemaPathParams(ProofParams);
    const run = yield* readModel.ticket(issueKey);
    const artifact = Option.flatMap(run, ({ stage }) =>
      Option.flatMap(stageLinks(stage).proof, (proof) =>
        Option.fromUndefinedOr(proof.artifacts[index]),
      ),
    );
    if (Option.isNone(artifact)) return notFound;
    const file = yield* HttpServerResponse.file(artifact.value.path);
    // An HTML artifact must not run scripts that can reach /rpc.
    return HttpServerResponse.setHeader(file, "content-security-policy", "sandbox");
  }).pipe(Effect.orElseSucceed(() => notFound)),
);

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

/**
 * The API starts agents and has no login, so only pages it served may call it: a loopback `Host`
 * keeps out DNS rebinding, and a matching `Origin` keeps out other sites.
 */
const LocalOnly = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const { host, origin } = (yield* HttpServerRequest.HttpServerRequest).headers;
      const allowed =
        Predicate.isNotUndefined(host) &&
        LOOPBACK_HOST.test(host) &&
        (Predicate.isUndefined(origin) || origin === `http://${host}`);
      return allowed ? yield* httpEffect : HttpServerResponse.empty({ status: 403 });
    }),
  { global: true },
);

export const ApiRoutes = Layer.mergeAll(RpcRoute, ProofRoute, LocalOnly);
