import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import {
  calculateQuotePaise,
  getDb,
  toPublicJob,
  updateJobQuote,
} from "@/lib/db";
import { sweepExpiredJobs } from "@/lib/expiry";
import { hydrateJobIntoSqlite, syncJobToNetlifyBlobs } from "@/lib/netlify-blobs-sync";
import { withStorageGuard } from "@/lib/storage-errors";

export const runtime = "nodejs";

async function handlePost(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const config = getConfig();
  const db = getDb();
  await sweepExpiredJobs(db);

  let body: { copies?: unknown; color?: unknown };
  try {
    body = (await req.json()) as { copies?: unknown; color?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const copies = Number(body.copies);
  const color = Boolean(body.color);
  if (!Number.isInteger(copies) || copies < 1 || copies > config.maxCopies) {
    return NextResponse.json(
      { error: `Copies must be a whole number between 1 and ${config.maxCopies}.` },
      { status: 400 },
    );
  }

  const existing = await hydrateJobIntoSqlite(db, id);
  if (!existing) {
    return NextResponse.json({ error: "Print job not found." }, { status: 404 });
  }
  if (existing.state === "EXPIRED") {
    return NextResponse.json(
      { error: "This print job expired. Upload your file again." },
      { status: 410 },
    );
  }

  const amountPaise = calculateQuotePaise(existing.pages, copies, color, config);
  const updated = updateJobQuote(db, { id, copies, color, amountPaise });
  if (!updated) {
    return NextResponse.json(
      { error: "Print job can no longer be modified." },
      { status: 409 },
    );
  }

  await syncJobToNetlifyBlobs(updated);

  return NextResponse.json({
    job: toPublicJob(updated),
    ratePerPagePaise: color ? config.pricingColorPaise : config.pricingBwPaise,
  });
}

export const POST = withStorageGuard(handlePost);
