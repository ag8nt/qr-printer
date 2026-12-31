import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { getConfig, isServerlessRuntime } from "@/lib/config";
import { getDb, toPublicJob } from "@/lib/db";
import { sweepExpiredJobs } from "@/lib/expiry";
import {
  deletePdfFromNetlifyBlobs,
  hydrateJobIntoSqlite,
  syncJobToNetlifyBlobs,
} from "@/lib/netlify-blobs-sync";
import { processVerifiedConfirmation } from "@/lib/payment-processor";
import {
  isRemoteStation,
  persistPaidJob,
  getJobQueuePosition,
} from "@/lib/station-store";
import { withStorageGuard } from "@/lib/storage-errors";

export const runtime = "nodejs";

async function handlePost(req: Request) {
  const config = getConfig();
  if (!config.demoMode || config.paymentProvider !== "mock") {
    return NextResponse.json(
      { error: "Demo payment endpoint is disabled." },
      { status: 403 },
    );
  }

  const db = getDb();
  await sweepExpiredJobs(db);

  let body: { jobId?: string };
  try {
    body = (await req.json()) as { jobId?: string };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (!body.jobId) {
    return NextResponse.json({ error: "jobId is required." }, { status: 400 });
  }

  const job = await hydrateJobIntoSqlite(db, body.jobId);
  if (!job) {
    return NextResponse.json({ error: "Print job not found." }, { status: 404 });
  }

  const remoteStation = await isRemoteStation(config);

  const { outcome, printPromise } = processVerifiedConfirmation(
    db,
    {
      providerRef: job.id,
      amountPaise: job.amount_paise,
      paymentId: `demo_${crypto.randomUUID()}`,
    },
    { config, skipLocalExecution: remoteStation },
  );

  if (outcome.status === "paid" || outcome.status === "duplicate") {
    if (isServerlessRuntime() && printPromise) {
      await printPromise;
      await deletePdfFromNetlifyBlobs(outcome.job.id);
    }
    const latestJob = await persistPaidJob(db, outcome.job, remoteStation);
    const queuePosition =
      latestJob.state === "PAID" || latestJob.state === "PRINTING"
        ? await getJobQueuePosition(db, latestJob.id)
        : null;
    return NextResponse.json({ job: toPublicJob(latestJob), queuePosition });
  }
  if (outcome.status === "late_refund") {
    await syncJobToNetlifyBlobs(outcome.job);
    return NextResponse.json(
      { error: outcome.job.error_message, job: toPublicJob(outcome.job) },
      { status: 410 },
    );
  }
  return NextResponse.json(
    { error: "Job is not awaiting payment." },
    { status: 409 },
  );
}

export const POST = withStorageGuard(handlePost);
