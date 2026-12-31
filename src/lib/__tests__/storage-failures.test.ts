import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, afterEach, before, beforeEach } from "node:test";
import { POST as stationLogin } from "@/app/api/station/auth/route";
import { GET as jobStatus } from "@/app/api/jobs/[id]/status/route";
import { POST as verifyPayment } from "@/app/api/verify-payment/route";
import { POST as paymentWebhook } from "@/app/api/webhooks/payment/route";
import { getConfig } from "../config";
import {
  createDatabase,
  getDb,
  getJobById,
  insertUploadedJob,
  setJobAwaitingPayment,
  updateJobQuote,
  type PrintJob,
} from "../db";
import { sweepExpiredJobs } from "../expiry";
import {
  readPdfFromNetlifyBlobs,
  savePdfToNetlifyBlobs,
  setCloudStoreForTests,
  syncJobToNetlifyBlobs,
  type CloudBlobStore,
} from "../netlify-blobs-sync";
import {
  claimNextPrintJob,
  completeRemotePrintJob,
  getEffectivePrinterHealth,
  estimatePrintSeconds,
  getQueueSummary,
  getStationState,
  needsOperatorAttention,
  readJobPdfBytes,
  renewPrintLease,
  saveStationState,
  updateStationSettings,
} from "../station-store";
import { StorageUnavailableError } from "../storage-errors";

const SECRET = "rzp-secret-for-tests";
const WEBHOOK_SECRET = "webhook-secret-for-tests";
const blobs = new Map<string, string | Uint8Array>();
let failWhen: (op: "read" | "write", key: string) => boolean = () => false;
let tmpDir = "";

function fakeStore(name: string): CloudBlobStore {
  const guard = (op: "read" | "write", key: string) => {
    if (failWhen(op, key)) throw new Error("simulated outage");
  };
  return {
    async get(key, { type }) {
      guard("read", key);
      const value = blobs.get(`${name}/${key}`);
      if (value === undefined) return null;
      if (type === "json") return JSON.parse(value as string);
      return type === "arrayBuffer" ? new Uint8Array(value as Uint8Array).buffer : value;
    },
    async set(key, value) {
      guard("write", key);
      const data = typeof value === "string" ? value : new Uint8Array(await value.arrayBuffer());
      blobs.set(`${name}/${key}`, data);
    },
    async setJSON(key, value) {
      guard("write", key);
      blobs.set(`${name}/${key}`, JSON.stringify(value));
    },
    async delete(key) {
      guard("write", key);
      blobs.delete(`${name}/${key}`);
    },
    async list(options) {
      const prefix = `${name}/${options?.prefix ?? ""}`;
      guard("read", options?.prefix ?? "");
      return {
        blobs: [...blobs.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((k) => ({ key: k.slice(name.length + 1) })),
      };
    },
  };
}

const cloudJob = (id: string) =>
  JSON.parse(blobs.get(`kiosk-jobs-v1/job:${id}`) as string) as PrintJob;
const queueKeys = () => [...blobs.keys()].filter((k) => k.includes("/queue/"));

async function createUnpaidJob(id: string, ttlMs = 60_000): Promise<void> {
  const db = getDb();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  insertUploadedJob(db, {
    id,
    originalName: `${id}.pdf`,
    mimeType: "application/pdf",
    filePath: path.join(tmpDir, `${id}.pdf`),
    pages: 1,
    expiresAt,
  });
  updateJobQuote(db, { id, copies: 1, color: false, amountPaise: 200 });
  const job = setJobAwaitingPayment(db, {
    id,
    provider: "razorpay",
    providerRef: `order_${id}`,
    upiLink: "",
    qrPayload: null,
    expiresAt,
  });
  await savePdfToNetlifyBlobs(id, new Uint8Array([1, 2, 3]));
  await syncJobToNetlifyBlobs(job);
}

function pay(id: string): Promise<Response> {
  const orderId = `order_${id}`;
  const paymentId = `pay_${id}`;
  return verifyPayment(
    new Request("https://kiosk.test/api/verify-payment", {
      method: "POST",
      body: JSON.stringify({
        jobId: id,
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: crypto
          .createHmac("sha256", SECRET)
          .update(`${orderId}|${paymentId}`)
          .digest("hex"),
      }),
    }),
  );
}

function webhook(orderId: string, amount = 200, secret = WEBHOOK_SECRET): Promise<Response> {
  const body = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: { id: orderId.replace("order_", "pay_"), order_id: orderId, amount } } },
  });
  return paymentWebhook(
    new Request("https://kiosk.test/api/webhooks/payment", {
      method: "POST",
      headers: {
        "x-razorpay-signature": crypto.createHmac("sha256", secret).update(body).digest("hex"),
      },
      body,
    }),
  );
}

async function queueOf(id: string): Promise<{ position: number; etaSeconds: number } | null> {
  const res = await jobStatus(new Request("https://kiosk.test"), {
    params: Promise.resolve({ id }),
  });
  return ((await res.json()) as { queue: { position: number; etaSeconds: number } | null }).queue;
}

before(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "kiosk-outage-"));
  Object.assign(process.env, {
    KIOSK_DATA_DIR: tmpDir,
    KIOSK_DB_PATH: ":memory:",
    RAZORPAY_KEY_SECRET: SECRET,
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    PAYMENT_PROVIDER: "razorpay",
    PRINTER_DRIVER: "test",
    KIOSK_STATION_PIN: "correct-pin",
    KIOSK_AGENT_SECRET: "agent-secret",
  });
  setCloudStoreForTests(fakeStore);
});

beforeEach(async () => {
  blobs.clear();
  getDb().exec("DELETE FROM jobs");
  await updateStationSettings(getConfig(), { driverMode: "remote" });
});

afterEach(() => {
  failWhen = () => false;
});

after(async () => {
  setCloudStoreForTests(null);
  getDb().close();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("unreadable station state never falls back to a simulated print", async () => {
  await createUnpaidJob("a");
  failWhen = (op, key) => op === "read" && key.startsWith("station:");

  assert.equal((await getEffectivePrinterHealth(getConfig())).online, false);
  assert.equal((await pay("a")).status, 503);
  assert.equal(cloudJob("a").state, "AWAITING_PAYMENT");
  assert.ok(await readPdfFromNetlifyBlobs("a"));

  failWhen = () => false;
  assert.equal((await pay("a")).status, 200);
  assert.equal(cloudJob("a").state, "PAID");
  assert.equal(queueKeys().length, 1);
});

test("an outage during an agent poll does not reset the station to test mode", async () => {
  failWhen = (op, key) => op === "read" && key.startsWith("station:");
  await assert.rejects(claimNextPrintJob(getDb(), getConfig(), {}), StorageUnavailableError);
  failWhen = () => false;
  assert.equal((await getStationState(getConfig())).driverMode, "remote");
});

test("a mode change survives a poll that read the old state", async () => {
  const config = getConfig();
  const stale = await getStationState(config);
  await updateStationSettings(config, { driverMode: "test" });
  await saveStationState(stale, config);
  assert.equal((await getStationState(config)).driverMode, "test");
});

test("a failed PAID save or enqueue is reported and completes on retry", async () => {
  for (const [id, prefix] of [["save", "job:"], ["enqueue", "queue/"]]) {
    await createUnpaidJob(id);
    failWhen = (op, key) => op === "write" && key.startsWith(prefix);
    assert.equal((await pay(id)).status, 503);
    failWhen = () => false;
    assert.equal((await pay(id)).status, 200);
    assert.equal(cloudJob(id).state, "PAID");
    assert.equal(queueKeys().filter((k) => k.endsWith(`_${id}`)).length, 1);
  }
});

test("a brief storage blip is absorbed by retries", async () => {
  await createUnpaidJob("blip");
  let failures = 1;
  failWhen = (op, key) => op === "write" && key.startsWith("job:") && failures-- > 0;
  assert.equal((await pay("blip")).status, 200);
});

test("a repeated confirmation does not roll back a job that is already printing", async () => {
  await createUnpaidJob("dup");
  await pay("dup");
  const stalePaid = getJobById(getDb(), "dup")!;
  const otherContainer = createDatabase(":memory:");
  const { job } = await claimNextPrintJob(otherContainer, getConfig(), {});
  assert.equal(job?.id, "dup");
  assert.equal(stalePaid.state, "PAID");
  assert.equal((await pay("dup")).status, 200);
  assert.equal(cloudJob("dup").state, "PRINTING");
  otherContainer.close();
});

test("a failed claim can be retried and a failed completion keeps the PDF", async () => {
  const db = getDb();
  const config = getConfig();
  await createUnpaidJob("c");
  await pay("c");

  failWhen = (op, key) => op === "write" && key.startsWith("job:");
  await assert.rejects(claimNextPrintJob(db, config, {}), StorageUnavailableError);
  failWhen = () => false;
  assert.equal((await claimNextPrintJob(db, config, {})).job?.id, "c");

  failWhen = (op, key) => op === "write" && key.startsWith("job:");
  const done = { jobId: "c", status: "DONE" } as const;
  await assert.rejects(completeRemotePrintJob(db, config, done), StorageUnavailableError);
  assert.ok(await readPdfFromNetlifyBlobs("c"));
  failWhen = () => false;
  await completeRemotePrintJob(db, config, done);
  assert.equal(cloudJob("c").state, "DONE");
  assert.equal(await readPdfFromNetlifyBlobs("c"), null);
  assert.equal(queueKeys().length, 0);
});

test("expiry leaves a job alone while its cloud state is unknown", async () => {
  await createUnpaidJob("exp", -1000);
  failWhen = (op, key) => op === "read" && key.startsWith("job:");
  assert.equal(await sweepExpiredJobs(getDb()), 0);
  failWhen = (op, key) => op === "write" && key.startsWith("job:");
  assert.equal(await sweepExpiredJobs(getDb()), 0);
  assert.ok(await readPdfFromNetlifyBlobs("exp"));
  failWhen = () => false;
  assert.equal(await sweepExpiredJobs(getDb()), 1);
  assert.equal(cloudJob("exp").state, "EXPIRED");
  assert.equal(await readPdfFromNetlifyBlobs("exp"), null);
});

test("the blank local placeholder is never served as a customer's PDF", async () => {
  await createUnpaidJob("ph");
  await fs.writeFile(path.join(tmpDir, "ph.pdf"), "%PDF-1.4\n%%EOF\n");
  blobs.delete("kiosk-jobs-v1/pdf:ph");
  assert.equal(await readJobPdfBytes(getDb(), "ph"), null);
});

test("a print whose lease lapsed is flagged for the operator", async () => {
  await createUnpaidJob("stuck");
  await pay("stuck");
  const { job, station } = await claimNextPrintJob(getDb(), getConfig(), {});
  assert.equal(needsOperatorAttention(job!, station), false);
  assert.equal(needsOperatorAttention(job!, station, Date.now() + 91_000), true);
});

test("station PIN allows 5 tries per client, even in parallel", async () => {
  const login = (pin: string, ip: string) =>
    stationLogin(
      new Request("https://kiosk.test/api/station/auth", {
        method: "POST",
        headers: { "x-forwarded-for": ip },
        body: JSON.stringify({ pin }),
      }),
    );
  const statuses = await Promise.all(
    Array.from({ length: 20 }, () => login("wrong", "1.1.1.1").then((r) => r.status)),
  );
  assert.ok(statuses.filter((s) => s === 401).length <= 5);
  for (let i = 0; i < 6; i++) await login("wrong", "3.3.3.3");
  assert.equal((await login("correct-pin", "3.3.3.3")).status, 429);
  assert.equal((await login("correct-pin", "2.2.2.2")).status, 200);
});

test("each waiting student sees their own number and a growing wait, which moves up", async () => {
  for (const id of ["a", "b", "c"]) {
    await createUnpaidJob(id);
    assert.equal((await pay(id)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const [a, b, c] = [await queueOf("a"), await queueOf("b"), await queueOf("c")];
  assert.deepEqual([a?.position, b?.position, c?.position], [1, 2, 3]);
  assert.ok(a!.etaSeconds < b!.etaSeconds && b!.etaSeconds < c!.etaSeconds);
  assert.equal((await getQueueSummary(getDb())).jobs, 3);

  const { job } = await claimNextPrintJob(getDb(), getConfig(), { availablePrinters: ["Epson"] });
  assert.equal(job?.id, "a");
  assert.equal((await queueOf("b"))?.position, 2);
  await completeRemotePrintJob(getDb(), getConfig(), { jobId: "a", status: "DONE" });
  assert.equal(await queueOf("a"), null);
  assert.equal((await queueOf("b"))?.position, 1);
  assert.equal((await queueOf("c"))?.position, 2);
});

test("wait estimates count pages, copies, and colour, and shrink while printing", () => {
  const now = Date.now();
  const job = { pages: 2, copies: 3, color: 0, state: "PAID", updated_at: "" } as PrintJob;
  const full = estimatePrintSeconds([job], now);
  assert.ok(estimatePrintSeconds([{ ...job, color: 1 }], now) > full);
  const printing = { ...job, state: "PRINTING", updated_at: new Date(now - 30_000).toISOString() };
  assert.equal(estimatePrintSeconds([printing as PrintJob], now), full - 30);
});

test("a long print keeps its lease, so the next student is not started early", async () => {
  await createUnpaidJob("long");
  await pay("long");
  await claimNextPrintJob(getDb(), getConfig(), { availablePrinters: ["Epson"] });
  const state = await getStationState(getConfig());
  state.activeLeaseExpiresAt = new Date(Date.now() + 1000).toISOString();
  await saveStationState(state, getConfig());
  const renewed = await renewPrintLease(getConfig(), "long");
  assert.ok(Date.parse(renewed.activeLeaseExpiresAt!) > Date.now() + 60_000);
});

test("the webhook queues a paid job even if the student closed the page, and only once", async () => {
  await createUnpaidJob("closed");
  assert.equal((await webhook("order_closed", 200, "wrong")).status, 401);
  assert.equal(cloudJob("closed").state, "AWAITING_PAYMENT");
  assert.equal((await webhook("order_closed")).status, 200);
  assert.equal((await webhook("order_closed")).status, 200);
  assert.equal((await pay("closed")).status, 200);
  assert.equal(cloudJob("closed").state, "PAID");
  assert.equal(queueKeys().length, 1);
});

test("the webhook acknowledges payments it cannot print, without printing them", async () => {
  await createUnpaidJob("short");
  const res = await webhook("order_short", 100);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, ignored: "amount_mismatch" });
  assert.equal((await webhook("order_unknown")).status, 200);
  assert.equal(cloudJob("short").state, "AWAITING_PAYMENT");
  assert.equal(queueKeys().length, 0);
});
