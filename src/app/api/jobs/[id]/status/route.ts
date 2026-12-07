import { NextResponse } from "next/server";
import { getDb, getJobById, toPublicJob } from "@/lib/db";
import { sweepExpiredJobs } from "@/lib/expiry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const db = getDb();
  await sweepExpiredJobs(db);

  const job = getJobById(db, id);
  if (!job) {
    return NextResponse.json({ error: "Print job not found." }, { status: 404 });
  }

  return NextResponse.json({ job: toPublicJob(job) });
}
