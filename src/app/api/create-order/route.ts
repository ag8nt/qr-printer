import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import { getDb, setJobAwaitingPayment, toPublicJob } from "@/lib/db";
import { sweepExpiredJobs } from "@/lib/expiry";
import {
  ensureJobSynced,
  hydrateJobIntoSqlite,
  syncJobToNetlifyBlobs,
} from "@/lib/netlify-blobs-sync";
import { createRazorpayOrder, RazorpayOrderError } from "@/lib/payments/razorpay-provider";
import { StorageUnavailableError, withStorageGuard } from "@/lib/storage-errors";
import { getEffectivePrinterHealth } from "@/lib/station-store";

export const runtime = "nodejs";

async function handlePost(req: Request) {
  const config = getConfig();
  const db = getDb();
  await sweepExpiredJobs(db);

  let body: {
    jobId?: unknown;
    amount?: unknown;
    currency?: unknown;
    receipt?: unknown;
  };
  try {
    body = (await req.json()) as {
      jobId?: unknown;
      amount?: unknown;
      currency?: unknown;
      receipt?: unknown;
    };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const jobId = typeof body.jobId === "string" && body.jobId.trim() ? body.jobId.trim() : null;

  if (jobId) {
    const job = await hydrateJobIntoSqlite(db, jobId);
    if (!job) {
      return NextResponse.json({ error: "Print job not found." }, { status: 404 });
    }
    if (job.state === "EXPIRED") {
      return NextResponse.json(
        { error: "This print job expired. Upload your file again." },
        { status: 410 },
      );
    }
    if (job.state === "UPLOADED" || job.amount_paise <= 0) {
      return NextResponse.json(
        { error: "Choose copies and colour before paying." },
        { status: 400 },
      );
    }
    if (job.state !== "QUOTED" && job.state !== "AWAITING_PAYMENT") {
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

    // Reuse existing Razorpay order if already created for the same quoted amount
    if (job.state === "AWAITING_PAYMENT" && job.provider === "razorpay" && job.provider_ref) {
      await ensureJobSynced(job);
      return NextResponse.json({
        order_id: job.provider_ref,
        amount: job.amount_paise,
        currency: "INR",
        job: toPublicJob(job),
      });
    }

    try {
      const order = await createRazorpayOrder({
        amountPaise: job.amount_paise,
        currency: "INR",
        receipt: job.id,
        config,
      });

      const expiresAt = new Date(Date.now() + config.jobTtlMs);
      const updated = setJobAwaitingPayment(db, {
        id: job.id,
        provider: "razorpay",
        providerRef: order.order_id,
        upiLink: "",
        qrPayload: null,
        expiresAt: expiresAt.toISOString(),
      });

      if (!updated) {
        return NextResponse.json(
          { error: "Job state changed before payment could start." },
          { status: 409 },
        );
      }

      await syncJobToNetlifyBlobs(updated);

      return NextResponse.json({
        order_id: order.order_id,
        amount: order.amount,
        currency: order.currency,
        job: toPublicJob(updated),
      });
    } catch (err) {
      if (err instanceof StorageUnavailableError) throw err;
      if (err instanceof RazorpayOrderError) {
        return NextResponse.json({ error: err.message }, { status: err.statusCode });
      }
      return NextResponse.json(
        { error: "Failed to create Razorpay order." },
        { status: 500 },
      );
    }
  }

  // Standalone create-order support (validates minimum 100 paise)
  const amount = Number(body.amount);
  if (!Number.isInteger(amount) || amount < 100) {
    return NextResponse.json(
      { error: "Amount must be an integer >= 100 paise (₹1.00)." },
      { status: 400 },
    );
  }

  const currency = typeof body.currency === "string" && body.currency.trim()
    ? body.currency.trim().toUpperCase()
    : "INR";
  const receipt = typeof body.receipt === "string" && body.receipt.trim()
    ? body.receipt.trim()
    : `rcpt_${Date.now()}`;

  try {
    const order = await createRazorpayOrder({
      amountPaise: amount,
      currency,
      receipt,
      config,
    });
    return NextResponse.json(order);
  } catch (err) {
    if (err instanceof RazorpayOrderError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return NextResponse.json(
      { error: "Failed to create Razorpay order." },
      { status: 500 },
    );
  }
}

export const POST = withStorageGuard(handlePost);
