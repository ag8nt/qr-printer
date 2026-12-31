import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import { getDb, setJobAwaitingPayment, toPublicJob } from "@/lib/db";
import { sweepExpiredJobs } from "@/lib/expiry";
import {
  ensureJobSynced,
  hydrateJobIntoSqlite,
  syncJobToNetlifyBlobs,
} from "@/lib/netlify-blobs-sync";
import { getPaymentProvider } from "@/lib/payments";
import { StorageUnavailableError, withStorageGuard } from "@/lib/storage-errors";
import { getEffectivePrinterHealth } from "@/lib/station-store";

export const runtime = "nodejs";

async function handlePost(
  _req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const config = getConfig();
  const db = getDb();
  await sweepExpiredJobs(db);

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
  if (existing.state === "UPLOADED" || existing.amount_paise <= 0) {
    return NextResponse.json(
      { error: "Choose copies and colour before paying." },
      { status: 400 },
    );
  }
  if (existing.state === "AWAITING_PAYMENT" && existing.upi_link) {
    await ensureJobSynced(existing);
    return NextResponse.json({ job: toPublicJob(existing) });
  }
  if (existing.state !== "QUOTED" && existing.state !== "AWAITING_PAYMENT") {
    return NextResponse.json(
      { error: "Payment has already been completed for this job." },
      { status: 409 },
    );
  }

  const printer = await getEffectivePrinterHealth(config);
  if (!printer.online) {
    return NextResponse.json(
      { error: printer.reason || "Printer is offline right now." },
      { status: 503 },
    );
  }

  try {
    const provider = getPaymentProvider(config);
    const expiresAt = new Date(Date.now() + config.jobTtlMs);
    const intent = await provider.createPayment({
      id: existing.id,
      amountPaise: existing.amount_paise,
      expiresAt,
    });

    const updated = setJobAwaitingPayment(db, {
      id: existing.id,
      provider: intent.provider,
      providerRef: intent.providerRef,
      upiLink: intent.upiLink,
      qrPayload: intent.qrPayload ?? intent.upiLink,
      expiresAt: intent.expiresAt.toISOString(),
    });

    if (!updated) {
      return NextResponse.json(
        { error: "Job state changed before payment could start." },
        { status: 409 },
      );
    }

    await syncJobToNetlifyBlobs(updated);

    return NextResponse.json({ job: toPublicJob(updated) });
  } catch (err) {
    if (err instanceof StorageUnavailableError) throw err;
    console.error("[kiosk] Payment creation failed:", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Could not initialize UPI payment.",
      },
      { status: 502 },
    );
  }
}

export const POST = withStorageGuard(handlePost);
