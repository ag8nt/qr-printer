import { NextResponse } from "next/server";
import { getConfig, isServerlessRuntime } from "@/lib/config";
import { getDb } from "@/lib/db";
import { sweepExpiredJobs } from "@/lib/expiry";
import {
  deletePdfFromNetlifyBlobs,
  hydrateJobByRefIntoSqlite,
  syncJobToNetlifyBlobs,
} from "@/lib/netlify-blobs-sync";
import { getPaymentProvider } from "@/lib/payments";
import { processVerifiedConfirmation } from "@/lib/payment-processor";
import {
  isRemoteStation,
  persistPaidJob,
} from "@/lib/station-store";
import { withStorageGuard } from "@/lib/storage-errors";

export const runtime = "nodejs";

async function handlePost(req: Request) {
  const config = getConfig();
  const db = getDb();
  await sweepExpiredJobs(db);

  const rawBody = Buffer.from(await req.arrayBuffer());
  const provider = getPaymentProvider(config);
  const verified = await provider.verifyConfirmation(rawBody, req.headers);

  if (!verified) {
    return NextResponse.json({ error: "Invalid payment signature." }, { status: 401 });
  }

  await hydrateJobByRefIntoSqlite(db, verified.providerRef);
  const remoteStation = await isRemoteStation(config);

  const { outcome, printPromise } = processVerifiedConfirmation(db, verified, {
    config,
    skipLocalExecution: remoteStation,
  });

  switch (outcome.status) {
    case "paid": {
      if (isServerlessRuntime() && printPromise) {
        await printPromise;
        await deletePdfFromNetlifyBlobs(outcome.job.id);
      }
      const latestJob = await persistPaidJob(db, outcome.job, remoteStation);
      return NextResponse.json({ ok: true, state: latestJob.state });
    }
    case "duplicate": {
      const latestJob = await persistPaidJob(db, outcome.job, remoteStation);
      return NextResponse.json({ ok: true, duplicate: true, state: latestJob.state });
    }
    case "late_refund":
      await syncJobToNetlifyBlobs(outcome.job);
      return NextResponse.json(
        { ok: true, lateRefund: true, state: outcome.job.state },
        { status: 202 },
      );
    // Genuine payments that a retry cannot fix. Acknowledge them: providers disable
    // webhooks that keep failing. The log line is what the operator refunds from.
    case "amount_mismatch":
    case "not_found":
    case "invalid_state":
      console.error(
        `[kiosk] Payment ${verified.paymentId} for ${verified.providerRef} not printed: ${outcome.status}`,
      );
      return NextResponse.json({ ok: true, ignored: outcome.status });
  }
}

export const POST = withStorageGuard(handlePost);
