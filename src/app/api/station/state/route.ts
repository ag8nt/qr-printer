import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import { getDb, toPublicJob } from "@/lib/db";
import { sweepExpiredJobs } from "@/lib/expiry";
import { verifyStationSessionCookie } from "@/lib/station-auth";
import {
  getQueuedPrintJobs,
  getStationState,
  isStationOnline,
  saveStationState,
} from "@/lib/station-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const config = getConfig();
  if (!verifyStationSessionCookie(req, config)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const db = getDb();
  await sweepExpiredJobs(db);
  const station = await getStationState(config);
  const queue = await getQueuedPrintJobs(db);

  return NextResponse.json(
    {
      station,
      online: isStationOnline(station),
      queue: queue.map((j, idx) => ({
        ...toPublicJob(j),
        queuePosition: idx + 1,
      })),
      agentSecret: config.agentSecret,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function PATCH(req: Request) {
  const config = getConfig();
  if (!verifyStationSessionCookie(req, config)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  let body: { driverMode?: unknown; activePrinter?: unknown };
  try {
    body = (await req.json()) as {
      driverMode?: unknown;
      activePrinter?: unknown;
    };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const station = await getStationState(config);

  if (body.driverMode === "test" || body.driverMode === "remote") {
    station.driverMode = body.driverMode;
  }

  if (typeof body.activePrinter === "string") {
    const trimmed = body.activePrinter.trim();
    station.activePrinter = trimmed || null;
  } else if (body.activePrinter === null) {
    station.activePrinter = null;
  }

  await saveStationState(station, config);

  return NextResponse.json(
    { station, online: isStationOnline(station) },
    { headers: { "Cache-Control": "no-store" } },
  );
}
