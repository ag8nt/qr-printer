import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import {
  createDatabase,
  getJobById,
  insertUploadedJob,
  transitionJobPrintState,
  updateJobQuote,
  upsertJobRecord,
  type PrintJob,
} from "../db";
import { applyPrintOptions } from "../files";
import { canPrintFrontAndBack } from "../print-options";
import { advanceFlip } from "../station-store";

async function samplePdf(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([400, 600]).drawText(`Page ${i + 1}`);
  return doc.save();
}

test("resizing keeps the paper size and the middle of the page in the middle", async () => {
  const resized = await PDFDocument.load(
    await applyPrintOptions(await samplePdf(2), { scalePercent: 50, duplex: false }),
  );
  assert.equal(resized.getPageCount(), 2);
  for (const page of resized.getPages()) {
    // The old middle (200, 300) is now at (100, 150), which must be the middle of the window.
    assert.deepEqual(page.getCropBox(), { x: -100, y: -150, width: 400, height: 600 });
    assert.deepEqual(page.getMediaBox(), page.getCropBox());
  }
});

test("front and back adds a blank back only when the last sheet has none", async () => {
  const count = async (pages: number) =>
    (
      await PDFDocument.load(
        await applyPrintOptions(await samplePdf(pages), { scalePercent: 100, duplex: true }),
      )
    ).getPageCount();
  assert.equal(await count(3), 4);
  assert.equal(await count(4), 4);
  const original = await samplePdf(3);
  assert.equal(await applyPrintOptions(original, { scalePercent: 100, duplex: false }), original);
});

test("front and back is offered only above two pages and through the station agent", () => {
  assert.equal(canPrintFrontAndBack(2, "remote"), false);
  assert.equal(canPrintFrontAndBack(3, "remote"), true);
  assert.equal(canPrintFrontAndBack(3, "lp"), false);
});

test("a front-and-back job waits for the paper and ignores taps at any other time", async () => {
  const db = createDatabase(":memory:");
  insertUploadedJob(db, {
    id: "flip",
    originalName: "a.pdf",
    mimeType: "application/pdf",
    filePath: "a.pdf",
    pages: 3,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  updateJobQuote(db, { id: "flip", copies: 1, color: false, duplex: true, scalePercent: 80, amountPaise: 600 });
  assert.equal((await advanceFlip(db, "flip", 0, 1))?.flip_state, 0);

  upsertJobRecord(db, { ...getJobById(db, "flip")!, state: "PRINTING" });
  assert.equal((await advanceFlip(db, "flip", 1, 2))?.flip_state, 0);
  assert.equal((await advanceFlip(db, "flip", 0, 1))?.flip_state, 1);
  assert.equal((await advanceFlip(db, "flip", 1, 2))?.flip_state, 2);
  assert.equal(getJobById(db, "flip")?.scale_percent, 80);

  // A tap that arrives late must not bring a finished job back.
  transitionJobPrintState(db, "flip", "PRINTING", "DONE");
  assert.equal((await advanceFlip(db, "flip", 2, 1))?.state, "DONE");
  db.close();
});

test("databases and cloud jobs from before these options still work", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kiosk-upgrade-"));
  const file = path.join(dir, "kiosk.db");
  const fresh = createDatabase(file);
  for (const column of ["duplex", "scale_percent", "flip_state"]) {
    fresh.exec(`ALTER TABLE jobs DROP COLUMN ${column}`);
  }
  fresh.close();

  const db: DatabaseSync = createDatabase(file);
  const now = new Date().toISOString();
  upsertJobRecord(db, {
    id: "old", original_name: "a.pdf", mime_type: "application/pdf", file_path: null, pages: 1,
    copies: 1, color: 0, amount_paise: 200, state: "PAID", provider: null, provider_ref: null,
    provider_payment_id: null, upi_link: null, qr_payload: null, error_message: null,
    expires_at: now, created_at: now, updated_at: now,
  } as PrintJob);
  const job = getJobById(db, "old");
  assert.deepEqual([job?.duplex, job?.scale_percent, job?.flip_state], [0, 100, 0]);
  db.close();
  await fs.rm(dir, { recursive: true, force: true });
});
