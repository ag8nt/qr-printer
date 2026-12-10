import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { getConfig, isServerlessRuntime } from "@/lib/config";
import { getDb, getJobById, toPublicJob } from "@/lib/db";
import { sweepExpiredJobs } from "@/lib/expiry";
import {
  deletePdfFromNetlifyBlobs,
  hydrateJobIntoSqlite,
  syncJobToNetlifyBlobs,
} from "@/lib/netlify-blobs-sync";
import { processVerifiedConfirmation } from "@/lib/payment-processor";
import {
  enqueueRemoteQueueJob,
  getEffectivePrinterHealth,
  getJobQueuePosition,
} from "@/lib/station-store";

export const runtime = "nodejs";

export async function POST(req: Request) {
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

  const printer = await getEffectivePrinterHealth(config);
  const remoteStation = printer.driver === "remote";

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
