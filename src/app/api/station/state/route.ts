import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import { getDb, toPublicJob } from "@/lib/db";
import { sweepExpiredJobs } from "@/lib/expiry";
import { verifyStationSessionCookie } from "@/lib/station-auth";
import {
  getQueuedPrintJobs,
  getStationState,
  isStationOnline,
  needsOperatorAttention,
  updateStationSettings,
  type StationSettings,
} from "@/lib/station-store";
import { withStorageGuard } from "@/lib/storage-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleGet(req: Request) {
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
        needsAttention: needsOperatorAttention(j, station),
      })),
      agentSecret: config.agentSecret,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

async function handlePatch(req: Request) {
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

  const patch: StationSettings = {};

  if (body.driverMode === "test" || body.driverMode === "remote") {
    patch.driverMode = body.driverMode;
  }

  if (typeof body.activePrinter === "string") {
    const trimmed = body.activePrinter.trim();
    patch.activePrinter = trimmed || null;
  } else if (body.activePrinter === null) {
    patch.activePrinter = null;
  }

  const station = await updateStationSettings(config, patch);

  return NextResponse.json(
    { station, online: isStationOnline(station) },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export const GET = withStorageGuard(handleGet);
export const PATCH = withStorageGuard(handlePatch);
