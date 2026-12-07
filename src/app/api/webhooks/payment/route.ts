import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import { sweepExpiredJobs } from "@/lib/expiry";
import { getPaymentProvider } from "@/lib/payments";
import { processVerifiedConfirmation } from "@/lib/payment-processor";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const config = getConfig();
  const db = getDb();
  await sweepExpiredJobs(db);

  const rawBody = Buffer.from(await req.arrayBuffer());
  const provider = getPaymentProvider(config);
  const verified = await provider.verifyConfirmation(rawBody, req.headers);

  if (!verified) {
    return NextResponse.json({ error: "Invalid payment signature." }, { status: 401 });
  }

  const { outcome } = processVerifiedConfirmation(db, verified, { config });

  switch (outcome.status) {
    case "paid":
      return NextResponse.json({ ok: true, state: outcome.job.state });
    case "duplicate":
      return NextResponse.json({ ok: true, duplicate: true, state: outcome.job.state });
    case "late_refund":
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
