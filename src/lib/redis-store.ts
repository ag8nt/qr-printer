import type { CloudBlobStore } from "./netlify-blobs-sync";

type Env = Record<string, string | undefined>;

function redisCredentials(env: Env): { url: string; token: string } | null {
  const url = (env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || "").trim();
  const token = (env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  return url && token ? { url, token } : null;
}

/** Cloud only, so local dev and tests never touch the live queue. */
export function isRedisEnabled(env: Env = process.env): boolean {
  return Boolean((env.VERCEL === "1" || env.VERCEL_ENV) && redisCredentials(env));
}

const HOUR = 3600;

/** Safety net: files and records disappear even if normal cleanup never runs. */
function ttlSeconds(key: string): number | null {
  if (key.startsWith("station:")) return null;
  if (key.startsWith("auth/")) return HOUR;
  if (key.startsWith("pdf:")) return 24 * HOUR;
  return 7 * 24 * HOUR;
}

export function createRedisStore(storeName: string, env: Env = process.env): CloudBlobStore {
  const credentials = redisCredentials(env);
  if (!credentials) throw new Error("Redis is not configured.");
  const prefix = `${storeName}/`;

  async function command(...args: Array<string | number>): Promise<unknown> {
    const res = await fetch(credentials!.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credentials!.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json()) as { result?: unknown; error?: string };
    if (!res.ok || data.error) {
      throw new Error(`Redis ${args[0]} failed (${res.status}): ${data.error ?? "unknown error"}`);
    }
    return data.result;
  }

  async function write(key: string, value: string): Promise<void> {
    const ttl = ttlSeconds(key);
    await command("SET", prefix + key, value, ...(ttl ? ["EX", ttl] : []));
  }

  return {
    async get(key, { type }) {
      const value = (await command("GET", prefix + key)) as string | null;
      if (value === null) return null;
      if (type === "json") return JSON.parse(value);
      if (type === "text") return value;
      return new Uint8Array(Buffer.from(value, "base64")).buffer;
    },
    async getManyJSON(keys) {
      const values = (await command("MGET", ...keys.map((key) => prefix + key))) as Array<string | null>;
      return values.map((value) => (value === null ? null : JSON.parse(value)));
    },
    async set(key, value) {
      await write(
        key,
        typeof value === "string"
          ? value
          : Buffer.from(await value.arrayBuffer()).toString("base64"),
      );
    },
    async setJSON(key, value) {
      await write(key, JSON.stringify(value));
    },
    async delete(key) {
      await command("DEL", prefix + key);
    },
    async list(options) {
      // KEYS is one billed command, and expiry keeps the keyspace small.
      const keys = (await command("KEYS", `${prefix}${options?.prefix ?? ""}*`)) as string[];
      return { blobs: keys.map((key) => ({ key: key.slice(prefix.length) })) };
    },
  };
}
