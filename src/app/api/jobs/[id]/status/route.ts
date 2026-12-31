import { NextResponse } from "next/server";
import { getDb, toPublicJob } from "@/lib/db";
import { sweepExpiredJobs } from "@/lib/expiry";
import { hydrateJobIntoSqlite } from "@/lib/netlify-blobs-sync";
import { getJobQueuePosition } from "@/lib/station-store";
import { withStorageGuard } from "@/lib/storage-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleGet(
  _req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const db = getDb();
  await sweepExpiredJobs(db);

  const job = await hydrateJobIntoSqlite(db, id);
  if (!job) {
    return NextResponse.json({ error: "Print job not found." }, { status: 404 });
  }

  const queuePosition =
    job.state === "PAID" || job.state === "PRINTING"
      ? await getJobQueuePosition(db, job.id)
      : null;

  return NextResponse.json({ job: toPublicJob(job), queuePosition });
}

export const GET = withStorageGuard(handleGet);
