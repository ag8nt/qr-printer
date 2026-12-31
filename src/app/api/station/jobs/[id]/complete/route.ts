import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import { getDb, toPublicJob } from "@/lib/db";
import { verifyAgentBearer } from "@/lib/station-auth";
import { completeRemotePrintJob } from "@/lib/station-store";
import { withStorageGuard } from "@/lib/storage-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handlePost(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const config = getConfig();
  if (!verifyAgentBearer(req, config)) {
    return NextResponse.json({ error: "Unauthorized agent token." }, { status: 401 });
  }

  let body: { status?: unknown; errorMessage?: unknown };
  try {
    body = (await req.json()) as { status?: unknown; errorMessage?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const status =
    body.status === "FAILED_REFUND" ? "FAILED_REFUND" : "DONE";
  const errorMessage =
    typeof body.errorMessage === "string" ? body.errorMessage : undefined;

  const { id } = await context.params;
  const db = getDb();
  const job = await completeRemotePrintJob(db, config, {
    jobId: id,
    status,
    errorMessage,
  });

  if (!job) {
    return NextResponse.json({ error: "Print job not found." }, { status: 404 });
  }

  return NextResponse.json(
    { ok: true, job: toPublicJob(job) },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export const POST = withStorageGuard(handlePost);
