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
    case "amount_mismatch":
      return NextResponse.json({ error: "Paid amount mismatch." }, { status: 400 });
    case "not_found":
      return NextResponse.json({ error: "Job not found." }, { status: 404 });
    case "invalid_state":
      return NextResponse.json({ error: "Job is not awaiting payment." }, { status: 409 });
  }
}

export const POST = withStorageGuard(handlePost);
