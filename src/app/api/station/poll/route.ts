import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import { getDb, toPublicJob } from "@/lib/db";
import { sweepExpiredJobs } from "@/lib/expiry";
import { verifyAgentBearer } from "@/lib/station-auth";
import { claimNextPrintJob, renewPrintLease } from "@/lib/station-store";
import { withStorageGuard } from "@/lib/storage-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handlePost(req: Request) {
  const config = getConfig();
  if (!verifyAgentBearer(req, config)) {
    return NextResponse.json({ error: "Unauthorized agent token." }, { status: 401 });
  }

  let body: {
    hostname?: unknown;
    platform?: unknown;
    agentDriver?: unknown;
    availablePrinters?: unknown;
    busyJobId?: unknown;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    body = {};
  }

  // Mid-print heartbeat: never hands out another job.
  if (typeof body.busyJobId === "string" && body.busyJobId) {
    const station = await renewPrintLease(config, body.busyJobId);
    return NextResponse.json(
      {
        station: { driverMode: station.driverMode, activePrinter: station.activePrinter },
        job: null,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  const db = getDb();
  await sweepExpiredJobs(db);

  const agentDriver =
    body.agentDriver === "sumatra" ||
    body.agentDriver === "lp" ||
    body.agentDriver === "test"
      ? body.agentDriver
      : undefined;

  const { station, job } = await claimNextPrintJob(db, config, {
    hostname: typeof body.hostname === "string" ? body.hostname : undefined,
    platform: typeof body.platform === "string" ? body.platform : undefined,
    agentDriver,
    availablePrinters: Array.isArray(body.availablePrinters)
      ? body.availablePrinters
      : undefined,
  });

  return NextResponse.json(
    {
      station: {
        driverMode: station.driverMode,
        activePrinter: station.activePrinter,
      },
      job: job ? toPublicJob(job) : null,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export const POST = withStorageGuard(handlePost);
