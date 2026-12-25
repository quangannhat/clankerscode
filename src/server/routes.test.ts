import { describe, expect, it } from "vitest";
import { Layer, Schema, Stream } from "effect";
import { HarnessAdapter } from "../harness/HarnessAdapter.ts";
import { Orchestrator } from "../orchestrator/Orchestrator.ts";
import { OrchestratorStore } from "../orchestrator/Store.ts";
import { makeWebHandler } from "../testing/webHandler.ts";

const makeTestApp = () =>
  makeWebHandler(
    Orchestrator.layer.pipe(
      Layer.provide(OrchestratorStore.layerMemory),
      Layer.provide(Layer.succeed(HarnessAdapter, { runTurn: () => Stream.empty })),
    ),
  );

const RpcExit = Schema.Struct({
  _tag: Schema.Literal("Exit"),
  requestId: Schema.String,
  exit: Schema.Struct({
    _tag: Schema.Literals(["Success", "Failure"]),
    value: Schema.optionalKey(Schema.Unknown),
    cause: Schema.optionalKey(Schema.Unknown),
  }),
});
const decodeExit = Schema.decodeUnknownSync(Schema.fromJsonString(RpcExit));

/** One EffectRPC request over the NDJSON HTTP protocol, as the browser client sends it. */
const rpc = async (
  handler: (req: Request) => Promise<Response>,
  id: string,
  tag: string,
  payload: unknown,
) => {
  const res = await handler(
    new Request("http://localhost/rpc", {
      method: "POST",
      headers: { "content-type": "application/ndjson" },
      body: `${JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] })}\n`,
    }),
  );
  expect(res.status).toBe(200);
  const lines = (await res.text()).split("\n").filter((line) => line.trim().length > 0);
  const last = lines.at(-1);
  expect(last).toBeDefined();
  return decodeExit(last ?? "");
};

describe("HTTP routes", () => {
  it("serves /health and mounts EffectRPC at /rpc", async () => {
    const { handler, dispose } = makeTestApp();
    try {
      const health = await handler(new Request("http://localhost/health"));
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true });

      const project = { id: "proj-1", name: "clankerscode", cwd: "/tmp/project" };
      expect((await rpc(handler, "1", "RegisterProject", project)).exit._tag).toBe("Success");
      // Domain errors come back as typed RPC failures, not HTTP statuses
      const duplicate = await rpc(handler, "2", "RegisterProject", project);
      expect(duplicate.exit._tag).toBe("Failure");
      expect(JSON.stringify(duplicate.exit.cause)).toContain('"DuplicateProject"');
      const listed = await rpc(handler, "3", "ListProjects", null);
      expect(listed.exit).toEqual({ _tag: "Success", value: [project] });

      const removed = await handler(new Request("http://localhost/api/projects"));
      expect(removed.status).toBe(404);
    } finally {
      await dispose();
    }
  });
});
