import { NextResponse } from "next/server";
import { getConfig, isServerlessRuntime } from "@/lib/config";
import { getDb, getJobById, toPublicJob } from "@/lib/db";
import { sweepExpiredJobs } from "@/lib/expiry";
import {
  deletePdfFromNetlifyBlobs,
  hydrateJobByRefIntoSqlite,
  hydrateJobIntoSqlite,
  syncJobToNetlifyBlobs,
} from "@/lib/netlify-blobs-sync";
import { processVerifiedConfirmation } from "@/lib/payment-processor";
import { verifyRazorpayCheckoutSignature } from "@/lib/payments/razorpay-provider";
import {
  enqueueRemoteQueueJob,
  getEffectivePrinterHealth,
  getJobQueuePosition,
} from "@/lib/station-store";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const config = getConfig();
  const db = getDb();
  await sweepExpiredJobs(db);

  let body: {
    razorpay_order_id?: unknown;
    razorpay_payment_id?: unknown;
    razorpay_signature?: unknown;
    jobId?: unknown;
  };
  try {
    body = (await req.json()) as {
      razorpay_order_id?: unknown;
      razorpay_payment_id?: unknown;
      razorpay_signature?: unknown;
      jobId?: unknown;
    };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const orderId =
    typeof body.razorpay_order_id === "string" ? body.razorpay_order_id.trim() : "";
  const paymentId =
    typeof body.razorpay_payment_id === "string" ? body.razorpay_payment_id.trim() : "";
  const signature =
    typeof body.razorpay_signature === "string" ? body.razorpay_signature.trim() : "";
  const jobId = typeof body.jobId === "string" ? body.jobId.trim() : "";

  if (!orderId || !paymentId || !signature) {
    return NextResponse.json(
      { error: "Missing razorpay_order_id, razorpay_payment_id, or razorpay_signature." },
      { status: 400 },
    );
  }

  const valid = verifyRazorpayCheckoutSignature({
    orderId,
    paymentId,
    signature,
    secret: config.razorpayKeySecret,
  });

  if (!valid) {
    return NextResponse.json(
      { error: "Payment signature verification failed." },
      { status: 400 },
    );
  }

  // Bind strictly to the job associated with this Razorpay order_id (prevents cross-job replay).
  const job = await hydrateJobByRefIntoSqlite(db, orderId);
  if (jobId) {
    const requestedJob = await hydrateJobIntoSqlite(db, jobId);
    if (!requestedJob || requestedJob.provider_ref !== orderId) {
      return NextResponse.json(
        { error: "Order does not match this print job." },
        { status: 400 },
      );
    }
  }

  if (!job) {
    return NextResponse.json({ ok: true, verified: true });
  }

  const printer = await getEffectivePrinterHealth(config);
  const remoteStation = printer.driver === "remote";

  const { outcome, printPromise } = processVerifiedConfirmation(
    db,
    {
      providerRef: orderId,
      amountPaise: job.amount_paise,
      paymentId,
    },
    { config, skipLocalExecution: remoteStation },
  );

  switch (outcome.status) {
    case "paid":
    case "duplicate": {
      if (remoteStation && outcome.status === "paid") {
        await enqueueRemoteQueueJob(outcome.job);
      } else if (isServerlessRuntime() && printPromise) {
        await printPromise;
        await deletePdfFromNetlifyBlobs(outcome.job.id);
      }
      const latestJob = getJobById(db, outcome.job.id) ?? outcome.job;
      await syncJobToNetlifyBlobs(latestJob);
      const queuePosition =
        latestJob.state === "PAID" || latestJob.state === "PRINTING"
          ? await getJobQueuePosition(db, latestJob.id)
          : null;
      return NextResponse.json({
        ok: true,
        verified: true,
        job: toPublicJob(latestJob),
        queuePosition,
      });
    }
    case "late_refund":
      await syncJobToNetlifyBlobs(outcome.job);
      return NextResponse.json(
        {
          error: outcome.job.error_message || "Job expired before payment settled.",
          job: toPublicJob(outcome.job),
        },
        { status: 410 },
      );
    case "amount_mismatch":
      return NextResponse.json({ error: "Paid amount mismatch." }, { status: 400 });
    case "invalid_state":
      return NextResponse.json(
        { error: "Job is not awaiting payment." },
        { status: 409 },
      );
    case "not_found":
      return NextResponse.json({ error: "Job not found." }, { status: 404 });
  }
}
