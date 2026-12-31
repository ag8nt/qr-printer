import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import { verifyAgentBearer } from "@/lib/station-auth";
import { readJobPdfBytes } from "@/lib/station-store";
import { withStorageGuard } from "@/lib/storage-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleGet(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const config = getConfig();
  if (!verifyAgentBearer(req, config)) {
    return NextResponse.json({ error: "Unauthorized agent token." }, { status: 401 });
  }

  const { id } = await context.params;
  const db = getDb();
  const result = await readJobPdfBytes(db, id);
  if (!result) {
    return NextResponse.json({ error: "PDF not found or already purged." }, { status: 404 });
  }

  const copy = new Uint8Array(result.bytes.byteLength);
  copy.set(result.bytes);

  return new NextResponse(copy.buffer, {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${result.job.id}.pdf"`,
      "Cache-Control": "no-store",
    },
  });
}

export const GET = withStorageGuard(handleGet);
