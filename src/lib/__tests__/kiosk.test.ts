import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { getConfig, isServerlessRuntime } from "../config";
import {
  calculateQuotePaise,
  createDatabase,
  getJobById,
  insertUploadedJob,
  setJobAwaitingPayment,
  updateJobQuote,
} from "../db";
import { sweepExpiredJobs } from "../expiry";
import { FileValidationError, validateAndPreparePdf, writeJobPdf } from "../files";
import {
  fromVercelBlobPath,
  isNetlifyBlobsEnabled,
  isVercelBlobEnabled,
  shouldPreferRemoteJob,
  toVercelBlobPath,
} from "../netlify-blobs-sync";
import { processVerifiedConfirmation } from "../payment-processor";
import { NoxPayProvider } from "../payments/noxpay-provider";
import {
  createRazorpayOrder,
  RazorpayOrderError,
  verifyRazorpayCheckoutSignature,
} from "../payments/razorpay-provider";
import { YoupiPaymentProvider } from "../payments/youpi-provider";
import {
  signStationSessionToken,
  STATION_COOKIE_NAME,
  verifyAgentBearer,
  verifyStationPin,
  verifyStationSessionCookie,
} from "../station-auth";
import {
  claimNextPrintJob,
  completeRemotePrintJob,
  getEffectivePrinterHealth,
  getJobQueuePosition,
  saveStationState,
} from "../station-store";

// Minimal 1x1 valid PNG bytes
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function makeSamplePdf(pageCount: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    doc.addPage([400, 600]);
  }
  return doc.save();
}

test("validateAndPreparePdf counts PDF pages, converts PNG, and rejects invalid bytes", async () => {
  const pdfBytes = await makeSamplePdf(3);
  const res = await validateAndPreparePdf(pdfBytes, {
    maxFileBytes: 1024 * 1024,
    maxPages: 10,
  });
  assert.equal(res.mimeType, "application/pdf");
  assert.equal(res.pages, 3);

  const imgRes = await validateAndPreparePdf(TINY_PNG, {
    maxFileBytes: 1024 * 1024,
    maxPages: 10,
  });
  assert.equal(imgRes.mimeType, "image/png");
  assert.equal(imgRes.pages, 1);
  const convertedDoc = await PDFDocument.load(imgRes.pdfBytes);
  assert.equal(convertedDoc.getPageCount(), 1);

  await assert.rejects(
    () =>
      validateAndPreparePdf(Buffer.from("not a pdf"), {
        maxFileBytes: 1024 * 1024,
        maxPages: 10,
      }),
    FileValidationError,
  );

  await assert.rejects(
    () =>
      validateAndPreparePdf(pdfBytes, {
        maxFileBytes: 1024 * 1024,
        maxPages: 2,
      }),
    FileValidationError,
  );
});

test("calculateQuotePaise computes exact B&W and colour amounts", () => {
  const rates = { pricingBwPaise: 200, pricingColorPaise: 1000 };
  assert.equal(calculateQuotePaise(3, 2, false, rates), 1200);
  assert.equal(calculateQuotePaise(3, 2, true, rates), 6000);
});

test("NoxPayProvider verifies HMAC-SHA256 raw body signatures and rejects tampering", async () => {
  const config = getConfig({
    DEMO_MODE: "false",
    PAYMENT_PROVIDER: "noxpay",
    NOXPAY_WEBHOOK_SECRET: "whsec_test_secret_123",
  });
  const provider = new NoxPayProvider(config);

  const payload = JSON.stringify({
    event: "payment.success",
    data: {
      id: "intent-uuid-1",
      order_id: "job-123",
      amount: 20.0,
      currency: "UPI",
      status: "settled",
      utr: "412345678901",
    },
  });
  const rawBody = Buffer.from(payload, "utf8");
  const validSig = crypto
    .createHmac("sha256", config.noxpayWebhookSecret)
    .update(rawBody)
    .digest("hex");

  const verified = await provider.verifyConfirmation(
    rawBody,
    new Headers({ "x-noxpay-signature": validSig }),
  );
  assert.deepEqual(verified, {
    providerRef: "job-123",
    amountPaise: 2000,
    paymentId: "412345678901",
  });

  const tampered = await provider.verifyConfirmation(
    Buffer.from(payload.replace("20", "1"), "utf8"),
    new Headers({ "x-noxpay-signature": validSig }),
  );
  assert.equal(tampered, null);
});

test("YoupiPaymentProvider verifies V1/V2 signatures and enforces event rules", async () => {
  const secret = "youpi_whsec_test_999";
  const config = getConfig({
    DEMO_MODE: "false",
    PAYMENT_PROVIDER: "youpi",
    YOUPI_WEBHOOK_SECRET: secret,
    YOUPI_REQUIRE_RECONCILED: "false",
  });
  const provider = new YoupiPaymentProvider(config);

  const observedPayload = JSON.stringify({
    event: "OBSERVED_SUCCESS",
    settlementState: "NOT_RECONCILED",
    paymentId: "youpi-sess-1",
    orderId: "job-youpi-1",
    amount: "40.00",
    amountPaise: 4000,
    currency: "INR",
    method: "UPI",
    utr: "609912345678",
  });
  const rawBody = Buffer.from(observedPayload, "utf8");
  const sigV1 =
    "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");

  const okV1 = await provider.verifyConfirmation(
    rawBody,
    new Headers({ "x-gateway-signature": sigV1 }),
  );
  assert.deepEqual(okV1, {
    providerRef: "job-youpi-1",
    amountPaise: 4000,
    paymentId: "609912345678",
  });

  // V2 timestamped signature check
  const ts = "1796498134564";
  const sigV2 =
    "sha256=" +
    crypto
      .createHmac("sha256", secret)
      .update(`${ts}.${observedPayload}`)
      .digest("hex");
  const okV2 = await provider.verifyConfirmation(
    rawBody,
    new Headers({
      "x-gateway-signature-v2": sigV2,
      "x-gateway-timestamp": ts,
    }),
  );
  assert.equal(okV2?.paymentId, "609912345678");

  // Tampered payload fails
  const bad = await provider.verifyConfirmation(
    Buffer.from(observedPayload.replace("4000", "100"), "utf8"),
    new Headers({ "x-gateway-signature": sigV1 }),
  );
  assert.equal(bad, null);

  // Strict RECONCILED-only config rejects OBSERVED_SUCCESS
  const strictProvider = new YoupiPaymentProvider(
    getConfig({
      DEMO_MODE: "false",
      PAYMENT_PROVIDER: "youpi",
      YOUPI_WEBHOOK_SECRET: secret,
      YOUPI_REQUIRE_RECONCILED: "true",
    }),
  );
  const rejectedObserved = await strictProvider.verifyConfirmation(
    rawBody,
    new Headers({ "x-gateway-signature": sigV1 }),
  );
  assert.equal(rejectedObserved, null);
});

test("Razorpay verification checks HMAC-SHA256(order_id|payment_id) and rejects < 100 paise", async () => {
  const secret = "rzp_test_secret_abc";
  const orderId = "order_Test123";
  const paymentId = "pay_Test456";
  const validSig = crypto
    .createHmac("sha256", secret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");

  assert.equal(
    verifyRazorpayCheckoutSignature({
      orderId,
      paymentId,
      signature: validSig,
      secret,
    }),
    true,
  );
  assert.equal(
    verifyRazorpayCheckoutSignature({
      orderId,
      paymentId,
      signature: validSig.replace(/^./, validSig[0] === "a" ? "b" : "a"),
      secret,
    }),
    false,
  );

  const config = getConfig({
    DEMO_MODE: "false",
    PAYMENT_PROVIDER: "razorpay",
    RAZORPAY_KEY_ID: "rzp_test_dummy",
    RAZORPAY_KEY_SECRET: secret,
  });

  await assert.rejects(
    () =>
      createRazorpayOrder({
        amountPaise: 99,
        receipt: "rcpt_min",
        config,
      }),
    (err: unknown) => err instanceof RazorpayOrderError && err.statusCode === 400,
  );
});

test("payment verification enforces amount match, idempotency, serial printing, and file deletion", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "kiosk-test-"));
  try {
    const db = createDatabase(":memory:");
    const config = getConfig({
      DEMO_MODE: "true",
      PAYMENT_PROVIDER: "mock",
      KIOSK_DATA_DIR: tmpDir,
      PRINTER_DRIVER: "test",
    });

    const pdfBytes = await makeSamplePdf(2);
    const jobId = "job-serial-1";
    const filePath = await writeJobPdf(config.uploadDir, jobId, pdfBytes);

    insertUploadedJob(db, {
      id: jobId,
      originalName: "notes.pdf",
      mimeType: "application/pdf",
      filePath,
      pages: 2,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    updateJobQuote(db, { id: jobId, copies: 2, color: false, amountPaise: 800 });
    setJobAwaitingPayment(db, {
      id: jobId,
      provider: "mock",
      providerRef: jobId,
      upiLink: "upi://pay?pa=kiosk@upi&am=8.00",
      qrPayload: null,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    // Reject wrong amount
    const mismatch = processVerifiedConfirmation(
      db,
      { providerRef: jobId, amountPaise: 400, paymentId: "pay_wrong" },
      { config },
    );
    assert.equal(mismatch.outcome.status, "amount_mismatch");
    assert.equal(getJobById(db, jobId)?.state, "AWAITING_PAYMENT");

    // Accept exact amount and run print job
    let printedCount = 0;
    const paid = processVerifiedConfirmation(
      db,
      { providerRef: jobId, amountPaise: 800, paymentId: "pay_ok_1" },
      {
        config,
        executor: async () => {
          printedCount += 1;
        },
      },
    );
    assert.equal(paid.outcome.status, "paid");
    await paid.printPromise;

    const finalJob = getJobById(db, jobId);
    assert.equal(finalJob?.state, "DONE");
    assert.equal(finalJob?.file_path, null);
    assert.equal(printedCount, 1);

    // Uploaded file must be deleted from disk
    await assert.rejects(() => fs.access(filePath));

    // Duplicate webhook must be ignored without printing again
    const dup = processVerifiedConfirmation(
      db,
      { providerRef: jobId, amountPaise: 800, paymentId: "pay_ok_1" },
      {
        config,
        executor: async () => {
          printedCount += 1;
        },
      },
    );
    assert.equal(dup.outcome.status, "duplicate");
    assert.equal(printedCount, 1);
    db.close();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("print queue serializes concurrent jobs and deletes files even on printer failure", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "kiosk-queue-"));
  try {
    const db = createDatabase(":memory:");
    const config = getConfig({ DEMO_MODE: "true", KIOSK_DATA_DIR: tmpDir });
    const pdfBytes = await makeSamplePdf(1);

    for (const id of ["j1", "j2"]) {
      const fp = await writeJobPdf(config.uploadDir, id, pdfBytes);
      insertUploadedJob(db, {
        id,
        originalName: `${id}.pdf`,
        mimeType: "application/pdf",
        filePath: fp,
        pages: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      updateJobQuote(db, { id, copies: 1, color: false, amountPaise: 200 });
      setJobAwaitingPayment(db, {
        id,
        provider: "mock",
        providerRef: id,
        upiLink: "upi://pay",
        qrPayload: null,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    }

    let active = 0;
    let maxActive = 0;
    const executor = async (job: { id: string }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      if (job.id === "j2") {
        throw new Error("Paper jam");
      }
    };

    const p1 = processVerifiedConfirmation(
      db,
      { providerRef: "j1", amountPaise: 200, paymentId: "p1" },
      { config, executor },
    ).printPromise;
    const p2 = processVerifiedConfirmation(
      db,
      { providerRef: "j2", amountPaise: 200, paymentId: "p2" },
      { config, executor },
    ).printPromise;

    await Promise.all([p1, p2]);
    assert.equal(maxActive, 1);
    assert.equal(getJobById(db, "j1")?.state, "DONE");
    assert.equal(getJobById(db, "j2")?.state, "FAILED_REFUND");
    assert.equal(getJobById(db, "j2")?.file_path, null);
    await assert.rejects(() => fs.access(path.join(config.uploadDir, "j2.pdf")));
    db.close();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("expiry sweep deletes files and flags late payments for manual refund", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "kiosk-expiry-"));
  try {
    const db = createDatabase(":memory:");
    const config = getConfig({ DEMO_MODE: "true", KIOSK_DATA_DIR: tmpDir });
    const pdfBytes = await makeSamplePdf(1);
    const filePath = await writeJobPdf(config.uploadDir, "exp-1", pdfBytes);

    insertUploadedJob(db, {
      id: "exp-1",
      originalName: "id-card.pdf",
      mimeType: "application/pdf",
      filePath,
      pages: 1,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    updateJobQuote(db, { id: "exp-1", copies: 1, color: false, amountPaise: 200 });
    setJobAwaitingPayment(db, {
      id: "exp-1",
      provider: "mock",
      providerRef: "exp-1",
      upiLink: "upi://pay",
      qrPayload: null,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });

    const swept = await sweepExpiredJobs(db, new Date());
    assert.equal(swept, 1);
    assert.equal(getJobById(db, "exp-1")?.state, "EXPIRED");
    assert.equal(getJobById(db, "exp-1")?.file_path, null);
    await assert.rejects(() => fs.access(filePath));

    const late = processVerifiedConfirmation(
      db,
      { providerRef: "exp-1", amountPaise: 200, paymentId: "late_pay_1" },
      { config },
    );
    assert.equal(late.outcome.status, "late_refund");
    assert.equal(getJobById(db, "exp-1")?.state, "FAILED_REFUND");
    db.close();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("station auth verifies PIN, signs session cookies, and validates Bearer token", () => {
  const config = getConfig({
    KIOSK_STATION_PIN: "test-pin-0000",
    KIOSK_AGENT_SECRET: "agent-secret-token-xyz",
  });

  assert.equal(verifyStationPin("test-pin-0000", config), true);
  assert.equal(verifyStationPin("wrongpin", config), false);

  const token = signStationSessionToken(config);
  assert.ok(token);
  const authedReq = new Request("https://example.com/api/station/state", {
    headers: { cookie: `${STATION_COOKIE_NAME}=${encodeURIComponent(token)}` },
  });
  assert.equal(verifyStationSessionCookie(authedReq, config), true);

  const tamperedReq = new Request("https://example.com/api/station/state", {
    headers: { cookie: `${STATION_COOKIE_NAME}=${encodeURIComponent(token + "x")}` },
  });
  assert.equal(verifyStationSessionCookie(tamperedReq, config), false);

  const validBearer = new Request("https://example.com/api/station/poll", {
    headers: { authorization: "Bearer agent-secret-token-xyz" },
  });
  const badBearer = new Request("https://example.com/api/station/poll", {
    headers: { authorization: "Bearer nope" },
  });
  assert.equal(verifyAgentBearer(validBearer, config), true);
  assert.equal(verifyAgentBearer(badBearer, config), false);
});

test("remote station FIFO queue serializes simultaneous payers and purges PDFs", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "kiosk-remote-q-"));
  try {
    const db = createDatabase(":memory:");
    const config = getConfig({
      DEMO_MODE: "true",
      PAYMENT_PROVIDER: "mock",
      PRINTER_DRIVER: "remote",
      PRINTER_NAME: "HP LaserJet Shop",
      KIOSK_DATA_DIR: tmpDir,
    });

    // Offline initially before agent heartbeat
    const offlineHealth = await getEffectivePrinterHealth(config);
    assert.equal(offlineHealth.online, false);
    assert.equal(offlineHealth.driver, "remote");

    const pdfBytes = await makeSamplePdf(1);
    const file1 = await writeJobPdf(config.uploadDir, "q-1", pdfBytes);
    const file2 = await writeJobPdf(config.uploadDir, "q-2", pdfBytes);

    for (const [id, filePath] of [
      ["q-1", file1],
      ["q-2", file2],
    ] as const) {
      insertUploadedJob(db, {
        id,
        originalName: `${id}.pdf`,
        mimeType: "application/pdf",
        filePath,
        pages: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      updateJobQuote(db, { id, copies: 1, color: false, amountPaise: 200 });
      setJobAwaitingPayment(db, {
        id,
        provider: "mock",
        providerRef: id,
        upiLink: "upi://pay",
        qrPayload: null,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      processVerifiedConfirmation(
        db,
        { providerRef: id, amountPaise: 200, paymentId: `pay_${id}` },
        { config, skipLocalExecution: true },
      );
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(await getJobQueuePosition(db, "q-1"), 1);
    assert.equal(await getJobQueuePosition(db, "q-2"), 2);

    // First agent poll registers heartbeat, selects printer, and claims oldest job (q-1)
    const claim1 = await claimNextPrintJob(db, config, {
      hostname: "shop-pi",
      platform: "linux",
      agentDriver: "lp",
      availablePrinters: ["HP LaserJet Shop", "Microsoft Print to PDF"],
    });
    assert.equal(claim1.job?.id, "q-1");
    assert.equal(getJobById(db, "q-1")?.state, "PRINTING");

    const onlineHealth = await getEffectivePrinterHealth(config);
    assert.equal(onlineHealth.online, true);

    // Second poll while q-1 is still printing must NOT claim q-2 yet (strict FIFO)
    const blockedClaim = await claimNextPrintJob(db, config, {
      hostname: "shop-pi",
      platform: "linux",
      agentDriver: "lp",
    });
    assert.equal(blockedClaim.job, null);

    // Completing q-1 deletes file1 and unlocks q-2
    const done1 = await completeRemotePrintJob(db, config, {
      jobId: "q-1",
      status: "DONE",
    });
    assert.equal(done1?.state, "DONE");
    assert.equal(done1?.file_path, null);
    await assert.rejects(() => fs.access(file1));

    const claim2 = await claimNextPrintJob(db, config, {
      hostname: "shop-pi",
      platform: "linux",
      agentDriver: "lp",
    });
    assert.equal(claim2.job?.id, "q-2");
    await completeRemotePrintJob(db, config, { jobId: "q-2", status: "DONE" });
    await assert.rejects(() => fs.access(file2));
    assert.equal((await getEffectivePrinterHealth(config)).online, true);

    // Save station state helper smoke check
    await saveStationState(claim2.station, config);
    db.close();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("shouldPreferRemoteJob replaces stale local SQLite rows with newer Blob state", () => {
  const baseJob = {
    id: "job-stale-check",
    original_name: "doc.pdf",
    mime_type: "application/pdf",
    file_path: "/tmp/doc.pdf",
    pages: 1,
    copies: 1,
    color: 0,
    duplex: 0,
    scale_percent: 100,
    flip_state: 0,
    amount_paise: 200,
    state: "AWAITING_PAYMENT" as const,
    provider: "razorpay",
    provider_ref: "order_123",
    provider_payment_id: null,
    upi_link: "",
    qr_payload: null,
    error_message: null,
    expires_at: "2026-12-22T07:17:15.000Z",
    created_at: "2026-12-22T07:07:10.000Z",
    updated_at: "2026-12-22T07:07:15.000Z",
  };

  // Remote moved ahead to PRINTING / DONE on another Lambda container
  assert.equal(
    shouldPreferRemoteJob(baseJob, {
      ...baseJob,
      state: "PRINTING",
      updated_at: "2026-12-22T07:07:20.000Z",
    }),
    true,
  );
  assert.equal(
    shouldPreferRemoteJob(baseJob, {
      ...baseJob,
      state: "DONE",
      file_path: null,
      updated_at: "2026-12-22T07:07:25.000Z",
    }),
    true,
  );
  // Operator requeue moves PRINTING -> PAID with newer updated_at
  assert.equal(
    shouldPreferRemoteJob(
      { ...baseJob, state: "PRINTING", updated_at: "2026-12-22T07:07:20.000Z" },
      { ...baseJob, state: "PAID", updated_at: "2026-12-22T07:07:30.000Z" },
    ),
    true,
  );
  // Older remote snapshot does not overwrite strictly newer local write
  assert.equal(
    shouldPreferRemoteJob(
      { ...baseJob, state: "DONE", updated_at: "2026-12-22T07:07:25.000Z" },
      { ...baseJob, state: "AWAITING_PAYMENT", updated_at: "2026-12-22T07:07:15.000Z" },
    ),
    false,
  );
});

test("Vercel serverless detection and Blob path roundtrips keep FIFO ordering", () => {
  assert.equal(isServerlessRuntime({ VERCEL: "1" }), true);
  assert.equal(isVercelBlobEnabled({ BLOB_READ_WRITE_TOKEN: "tok" }), false);
  assert.equal(
    isVercelBlobEnabled({ VERCEL: "1", BLOB_READ_WRITE_TOKEN: "tok" }),
    true,
  );
  assert.equal(
    isNetlifyBlobsEnabled({ VERCEL: "1", BLOB_READ_WRITE_TOKEN: "tok" }),
    true,
  );

  const q1 = toVercelBlobPath("kiosk-station-v1", "queue/2026-12-22T07:01:00.000Z_job-a");
  const q2 = toVercelBlobPath("kiosk-station-v1", "queue/2026-12-22T07:02:00.000Z_job-b");
  assert.equal(q1.includes(":"), false);
  assert.equal(q1.localeCompare(q2) < 0, true);
  const k1 = fromVercelBlobPath("kiosk-station-v1", q1);
  assert.equal(toVercelBlobPath("kiosk-station-v1", k1), q1);
  assert.equal(k1.slice(k1.lastIndexOf("_") + 1), "job-a");
});
