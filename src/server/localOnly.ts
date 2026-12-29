import { isIP } from "node:net";
import { Config, Effect, Option, Predicate } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

const parseUrl = (url: string): URL | undefined => (URL.canParse(url) ? new URL(url) : undefined);

/**
 * Whether another website could be behind this request. There is no login, so
 * without this any page open in the user's browser could drive the bots.
 */
export const isForeignRequest = (
  host: string | undefined,
  origin: string | undefined,
  configuredHost: string | undefined,
): boolean => {
  // Browsers always send Host; only in-process callers leave it out.
  if (Predicate.isUndefined(host)) return Predicate.isNotUndefined(origin);
  const target = parseUrl(`http://${host}`);
  if (Predicate.isUndefined(target)) return true;
  // A site can point its own domain at this machine (DNS rebinding), but not an IP or localhost.
  const { hostname } = target;
  const isOurs =
    hostname === "localhost" ||
    hostname === configuredHost?.toLowerCase() ||
    isIP(hostname.replace(/^\[|\]$/g, "")) !== 0;
  if (!isOurs) return true;
  return Predicate.isNotUndefined(origin) && parseUrl(origin)?.host !== target.host;
};

/** Refuses requests from other websites, on every route, and being framed by them. */
export const LocalOnly = HttpRouter.middleware(
  Effect.gen(function* () {
    const configuredHost = Option.getOrUndefined(
      yield* Config.option(Config.String("HOST")).pipe(Effect.orDie),
    );
    return (handler) =>
      Effect.gen(function* () {
        const { headers } = yield* HttpServerRequest.HttpServerRequest;
        if (isForeignRequest(headers["host"], headers["origin"], configuredHost)) {
          return HttpServerResponse.text(
            "Refused: open this through localhost, its IP address, or the name set in HOST.",
            { status: 403 },
          );
        }
        return HttpServerResponse.setHeader(
          yield* handler,
          "content-security-policy",
          "frame-ancestors 'none'",
        );
      });
  }),
  { global: true },
);
