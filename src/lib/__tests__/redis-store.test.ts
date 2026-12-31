import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before, beforeEach } from "node:test";
import { getConfig } from "../config";
import { createDatabase } from "../db";
import { setCloudStoreForTests } from "../netlify-blobs-sync";
import { createRedisStore, isRedisEnabled } from "../redis-store";
import { claimNextPrintJob } from "../station-store";

const data = new Map<string, string>();
const commands: Array<Array<string | number>> = [];
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    if (req.headers.authorization !== "Bearer tok") {
      res.statusCode = 401;
      return void res.end(JSON.stringify({ error: "WRONGPASS" }));
    }
    const args = JSON.parse(raw) as Array<string | number>;
    commands.push(args);
    const key = String(args[1]);
    let result: unknown = "OK";
    if (args[0] === "SET") data.set(key, String(args[2]));
    if (args[0] === "GET") result = data.get(key) ?? null;
    if (args[0] === "MGET") result = args.slice(1).map((k) => data.get(String(k)) ?? null);
    if (args[0] === "DEL") result = Number(data.delete(key));
    if (args[0] === "KEYS") result = [...data.keys()].filter((k) => k.startsWith(key.slice(0, -1)));
    res.end(JSON.stringify({ result }));
  });
});
let env: Record<string, string> = {};

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  env = {
    KV_REST_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    KV_REST_API_TOKEN: "tok",
  };
});
beforeEach(() => {
  data.clear();
  commands.length = 0;
});
after(() => {
  setCloudStoreForTests(null);
  server.closeAllConnections();
  server.close();
});

test("Redis store round-trips JSON, text, and binary PDFs, and expires private data", async () => {
  const store = createRedisStore("jobs", env);
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  await store.set("pdf:1", new Blob([bytes]));
  await store.setJSON("job:1", { state: "PAID" });
  await store.set("ref:order_1", "1");
  await store.setJSON("station:default", { ok: true });

  assert.deepEqual(new Uint8Array((await store.get("pdf:1", { type: "arrayBuffer" })) as ArrayBuffer), bytes);
  assert.deepEqual(await store.get("job:1", { type: "json" }), { state: "PAID" });
  assert.equal(await store.get("ref:order_1", { type: "text" }), "1");
  assert.equal(await store.get("missing", { type: "json" }), null);
  assert.deepEqual(await store.getManyJSON!(["missing", "job:1"]), [null, { state: "PAID" }]);
  assert.deepEqual(await store.list({ prefix: "job:" }), { blobs: [{ key: "job:1" }] });
  const pdfSet = commands.find((c) => c[0] === "SET" && c[1] === "jobs/pdf:1");
  assert.deepEqual(pdfSet?.slice(3), ["EX", 86400]);
  assert.equal(commands.find((c) => c[1] === "jobs/station:default")?.length, 3);
  await store.delete("pdf:1");
  assert.equal(await store.get("pdf:1", { type: "arrayBuffer" }), null);
});

test("Redis errors are thrown, and local runs never use it", async () => {
  const store = createRedisStore("jobs", { ...env, KV_REST_API_TOKEN: "bad" });
  await assert.rejects(store.get("job:1", { type: "json" }), /401/);
  assert.equal(isRedisEnabled(env), false);
  assert.equal(isRedisEnabled({ ...env, VERCEL: "1" }), true);
});

test("idle agent polls stay cheap: 3 reads, and no write while the heartbeat is fresh", async () => {
  setCloudStoreForTests((name) => createRedisStore(name, env));
  const db = createDatabase(":memory:");
  const heartbeat = { hostname: "pc", availablePrinters: ["Epson L3250"] };
  await claimNextPrintJob(db, getConfig({}), heartbeat);
  commands.length = 0;
  await claimNextPrintJob(db, getConfig({}), heartbeat);
  assert.deepEqual(commands.map((c) => c[0]).sort(), ["GET", "GET", "KEYS"]);
  db.close();
});
