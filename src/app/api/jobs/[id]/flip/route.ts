import { NextResponse } from "next/server";
import { getDb, toPublicJob } from "@/lib/db";
import { advanceFlip } from "@/lib/station-store";
import { withStorageGuard } from "@/lib/storage-errors";

export const runtime = "nodejs";

/** The student has turned the paper over, so the backs can print. */
async function handlePost(
  _req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const job = await advanceFlip(getDb(), id, 1, 2);
  if (!job) {
    return NextResponse.json({ error: "Print job not found." }, { status: 404 });
  }
  return NextResponse.json({ job: toPublicJob(job) });
}

export const POST = withStorageGuard(handlePost);
