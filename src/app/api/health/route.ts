import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import { ensureExpirySweeper, sweepExpiredJobs } from "@/lib/expiry";
import { getEffectivePrinterHealth, getQueueSummary } from "@/lib/station-store";
import { withStorageGuard } from "@/lib/storage-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleGet() {
  const t0 = Date.now();
  const config = getConfig();
  ensureExpirySweeper();
  await sweepExpiredJobs();
  const t1 = Date.now();
  const [printer, queue] = await Promise.all([
    getEffectivePrinterHealth(config),
    getQueueSummary(getDb()),
  ]);
  console.log("[kiosk-health]", {
    sweepMs: t1 - t0,
    printerMs: Date.now() - t1,
    driver: printer.driver,
    online: printer.online,
  });

  return NextResponse.json({
    demoMode: config.demoMode,
    provider: config.paymentProvider,
    razorpayKeyId:
      config.paymentProvider === "razorpay"
        ? config.razorpayKeyId
        : undefined,
    pricingBwPaise: config.pricingBwPaise,
    pricingColorPaise: config.pricingColorPaise,
    maxFileBytes: config.maxFileBytes,
    maxPages: config.maxPages,
    maxCopies: config.maxCopies,
    jobTtlMs: config.jobTtlMs,
    upiPayeeVpa: config.upiPayeeVpa,
    upiPayeeName: config.upiPayeeName,
    printer,
    queue,
  });
}

export const GET = withStorageGuard(handleGet);
