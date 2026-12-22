import crypto from "node:crypto";
import type { KioskConfig } from "./config";

export const STATION_COOKIE_NAME = "kiosk_station_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function timingSafeEqualStrings(a: string, b: string): boolean {
  if (!a || !b) return false;
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function getSigningKey(config: KioskConfig): string {
  const base = config.agentSecret || config.stationPin;
  if (!base) return "";
  return crypto.createHmac("sha256", base).update("kiosk-station-cookie-v1").digest("hex");
}

export function verifyStationPin(pin: string, config: KioskConfig): boolean {
  if (!config.stationPin) return false;
  return timingSafeEqualStrings(pin.trim(), config.stationPin.trim());
}

export function verifyAgentBearer(req: Request, config: KioskConfig): boolean {
  if (!config.agentSecret) return false;
  const header = req.headers.get("authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match?.[1]) return false;
  return timingSafeEqualStrings(match[1].trim(), config.agentSecret.trim());
}

export function signStationSessionToken(
  config: KioskConfig,
  nowMs: number = Date.now(),
): string | null {
  const key = getSigningKey(config);
  if (!key) return null;
  const payload = Buffer.from(
    JSON.stringify({ exp: nowMs + SESSION_TTL_MS, v: 1 }),
    "utf8",
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", key).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

export function verifyStationSessionCookie(
  req: Request,
  config: KioskConfig,
  nowMs: number = Date.now(),
): boolean {
  const key = getSigningKey(config);
  if (!key) return false;
  const cookieHeader = req.headers.get("cookie") || "";
  const cookies = cookieHeader.split(";").map((part) => part.trim());
  const entry = cookies.find((part) => part.startsWith(`${STATION_COOKIE_NAME}=`));
  if (!entry) return false;

  const rawValue = decodeURIComponent(entry.slice(STATION_COOKIE_NAME.length + 1));
  const dotIdx = rawValue.indexOf(".");
  if (dotIdx <= 0) return false;

  const payload = rawValue.slice(0, dotIdx);
  const sig = rawValue.slice(dotIdx + 1);
  const expectedSig = crypto.createHmac("sha256", key).update(payload).digest("hex");
  if (!timingSafeEqualStrings(sig, expectedSig)) return false;

  try {
    const decoded = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as { exp?: number };
    return typeof decoded.exp === "number" && decoded.exp > nowMs;
  } catch {
    return false;
  }
}

export function buildStationCookieHeader(
  token: string,
  maxAgeSec: number = Math.floor(SESSION_TTL_MS / 1000),
): string {
  const isProd =
    process.env.NODE_ENV === "production" ||
    Boolean(process.env.VERCEL) ||
    Boolean(process.env.NETLIFY);
  const parts = [
    `${STATION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSec}`,
  ];
  if (isProd) parts.push("Secure");
  return parts.join("; ");
}
