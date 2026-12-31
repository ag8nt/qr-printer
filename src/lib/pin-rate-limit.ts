import crypto from "node:crypto";
import type { KioskConfig } from "./config";
import { isNetlifyBlobsEnabled, openNetlifyBlobStore } from "./netlify-blobs-sync";

const STORE = "kiosk-station-v1";
const PREFIX = "auth/";
export const PIN_MAX_ATTEMPTS = 5;
export const PIN_WINDOW_MS = 15 * 60 * 1000;

const localAttempts = new Set<string>();

function clientHash(req: Request, config: KioskConfig): string {
  // Platform-set headers only where available: they cannot be spoofed by the client.
  const ip =
    (process.env.VERCEL && req.headers.get("x-real-ip")) ||
    (process.env.NETLIFY && req.headers.get("x-nf-client-connection-ip")) ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown";
  return crypto
    .createHmac("sha256", config.agentSecret || config.stationPin)
    .update(ip)
    .digest("hex")
    .slice(0, 24);
}

function attemptStore() {
  if (isNetlifyBlobsEnabled()) {
    const store = openNetlifyBlobStore(STORE);
    return {
      add: (key: string) => store.set(key, "1"),
      remove: (key: string) => store.delete(key),
      keys: async () => (await store.list({ prefix: PREFIX })).blobs.map((b) => b.key),
    };
  }
  return {
    add: async (key: string) => localAttempts.add(key),
    remove: async (key: string) => void localAttempts.delete(key),
    keys: async () => [...localAttempts],
  };
}

/**
 * Records an attempt BEFORE the PIN is checked, one key per attempt, so parallel
 * requests on different containers cannot all slip in under the limit.
 */
export async function registerPinAttempt(
  req: Request,
  config: KioskConfig,
  nowMs: number = Date.now(),
): Promise<{ allowed: boolean; retryAfterSec: number; clear: () => Promise<void> }> {
  const store = attemptStore();
  const client = clientHash(req, config);
  const ownKey = `${PREFIX}${client}_${nowMs}_${crypto.randomUUID()}`;
  await store.add(ownKey);

  const recent: Array<{ key: string; at: number }> = [];
  for (const key of await store.keys()) {
    const [hash, at] = key.slice(PREFIX.length).split("_");
    if (nowMs - Number(at) >= PIN_WINDOW_MS) await store.remove(key);
    else if (hash === client) recent.push({ key, at: Number(at) });
  }

  const allowed = recent.length <= PIN_MAX_ATTEMPTS;
  if (!allowed) await store.remove(ownKey);
  const oldest = Math.min(nowMs, ...recent.map((r) => r.at));
  return {
    allowed,
    retryAfterSec: Math.max(1, Math.ceil((oldest + PIN_WINDOW_MS - nowMs) / 1000)),
    clear: async () => {
      for (const { key } of recent) await store.remove(key);
    },
  };
}
