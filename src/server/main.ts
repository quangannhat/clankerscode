import { createBotsServer } from "./http.ts";

const port = Number(process.env.PORT ?? 4310);
const instance = createBotsServer(port);

await instance.start();
console.log(`[clankerscode] server listening on http://127.0.0.1:${port}`);

const shutdown = async () => {
  await instance.stop();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
