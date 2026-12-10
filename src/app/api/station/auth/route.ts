import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import {
  buildStationCookieHeader,
  signStationSessionToken,
  verifyStationPin,
  verifyStationSessionCookie,
} from "@/lib/station-auth";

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

export async function POST(req: Request) {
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
  if (!verifyStationPin(pin, config)) {
    return NextResponse.json({ error: "Incorrect station PIN." }, { status: 401 });
  }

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
