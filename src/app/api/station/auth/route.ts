import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import { registerPinAttempt } from "@/lib/pin-rate-limit";
import {
  buildStationCookieHeader,
  signStationSessionToken,
  verifyStationPin,
  verifyStationSessionCookie,
} from "@/lib/station-auth";
import { withStorageGuard } from "@/lib/storage-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const config = getConfig();
  const authenticated = verifyStationSessionCookie(req, config);
  return NextResponse.json(
    { authenticated, configured: Boolean(config.stationPin) },
    { headers: { "Cache-Control": "no-store" } },
  );
}

async function handlePost(req: Request) {
  const config = getConfig();
  if (!config.stationPin) {
    return NextResponse.json(
      { error: "KIOSK_STATION_PIN is not configured on the server." },
      { status: 503 },
    );
  }

  let body: { pin?: unknown };
  try {
    body = (await req.json()) as { pin?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const pin = typeof body.pin === "string" ? body.pin : "";
  const attempt = await registerPinAttempt(req, config);
  if (!attempt.allowed) {
    const minutes = Math.ceil(attempt.retryAfterSec / 60);
    return NextResponse.json(
      { error: `Too many PIN attempts. Try again in ${minutes} min.` },
      { status: 429, headers: { "Retry-After": String(attempt.retryAfterSec) } },
    );
  }
  if (!verifyStationPin(pin, config)) {
    return NextResponse.json({ error: "Incorrect station PIN." }, { status: 401 });
  }
  await attempt.clear();

  const token = signStationSessionToken(config);
  if (!token) {
    return NextResponse.json(
      { error: "Station session secret is not configured." },
      { status: 503 },
    );
  }

  return NextResponse.json(
    { ok: true, authenticated: true },
    {
      headers: {
        "Set-Cookie": buildStationCookieHeader(token),
        "Cache-Control": "no-store",
      },
    },
  );
}

export async function DELETE() {
  return NextResponse.json(
    { ok: true, authenticated: false },
    {
      headers: {
        "Set-Cookie": buildStationCookieHeader("", 0),
        "Cache-Control": "no-store",
      },
    },
  );
}

export const POST = withStorageGuard(handlePost);
