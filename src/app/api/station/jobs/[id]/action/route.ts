import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import { getDb, toPublicJob } from "@/lib/db";
import { verifyStationSessionCookie } from "@/lib/station-auth";
import { operateQueuedJob } from "@/lib/station-store";
import { withStorageGuard } from "@/lib/storage-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handlePost(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const config = getConfig();
  if (!verifyStationSessionCookie(req, config)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  let body: { action?: unknown };
  try {
    body = (await req.json()) as { action?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (
    body.action !== "requeue" &&
    body.action !== "complete" &&
    body.action !== "cancel"
  ) {
    return NextResponse.json(
      { error: "action must be requeue, complete, or cancel." },
      { status: 400 },
    );
  }

  const { id } = await context.params;
  const db = getDb();
  const job = await operateQueuedJob(db, config, id, body.action);

  if (!job) {
    return NextResponse.json({ error: "Print job not found." }, { status: 404 });
  }

  return NextResponse.json(
    { ok: true, job: toPublicJob(job) },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export const POST = withStorageGuard(handlePost);
