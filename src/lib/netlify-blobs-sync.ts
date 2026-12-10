import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getStore } from "@netlify/blobs";
import { getJobById, getJobByPaymentRef, upsertJobRecord, type PrintJob } from "./db";

const STORE_NAME = "kiosk-jobs-v1";

export function isNetlifyBlobsEnabled(): boolean {
  return Boolean(process.env.NETLIFY_BLOBS_CONTEXT || process.env.NETLIFY === "true");
}

function getJobsStore() {
  return getStore({ name: STORE_NAME, consistency: "strong" });
}

async function ensureLocalFileIfPresent(job: PrintJob): Promise<void> {
  if (!job.file_path) return;
  try {
    await fs.access(job.file_path);
  } catch {
    try {
      await fs.mkdir(path.dirname(job.file_path), { recursive: true });
      await fs.writeFile(job.file_path, Buffer.from("%PDF-1.4\n%%EOF\n", "utf8"));
    } catch {
      // Ignore temp placeholder write failures.
    }
  }
}

export async function syncJobToNetlifyBlobs(job: PrintJob | null | undefined): Promise<void> {
  if (!job || !isNetlifyBlobsEnabled()) return;
  try {
    const store = getJobsStore();
    await store.setJSON(`job:${job.id}`, job);
    if (job.provider_ref) {
      await store.set(`ref:${job.provider_ref}`, job.id);
    }
  } catch (err) {
    console.warn("[kiosk] Netlify Blobs sync skipped:", err);
  }
}

export async function hydrateJobIntoSqlite(
  db: DatabaseSync,
  id: string,
): Promise<PrintJob | null> {
  const local = getJobById(db, id);
  if (local || !isNetlifyBlobsEnabled()) return local;

  try {
    const store = getJobsStore();
    const remote = (await store.get(`job:${id}`, {
      type: "json",
      consistency: "strong",
    })) as PrintJob | null;
    if (!remote) return null;

    upsertJobRecord(db, remote);
    await ensureLocalFileIfPresent(remote);
    return getJobById(db, id);
  } catch (err) {
    console.warn("[kiosk] Netlify Blobs hydrate failed:", err);
    return null;
  }
}

export async function hydrateJobByRefIntoSqlite(
  db: DatabaseSync,
  ref: string,
): Promise<PrintJob | null> {
  const local = getJobByPaymentRef(db, ref);
  if (local || !isNetlifyBlobsEnabled()) return local;

  try {
    const store = getJobsStore();
    const mappedId = await store.get(`ref:${ref}`, {
      type: "text",
      consistency: "strong",
    });
    const targetId = mappedId?.trim() || ref;
    return await hydrateJobIntoSqlite(db, targetId);
  } catch (err) {
    console.warn("[kiosk] Netlify Blobs ref hydrate failed:", err);
    return null;
  }
}

export async function savePdfToNetlifyBlobs(
  jobId: string,
  pdfBytes: Uint8Array,
): Promise<void> {
  if (!isNetlifyBlobsEnabled()) return;
  const store = getJobsStore();
  const copy = new Uint8Array(pdfBytes.byteLength);
  copy.set(pdfBytes);
  await store.set(`pdf:${jobId}`, new Blob([copy.buffer], { type: "application/pdf" }));
}

export async function readPdfFromNetlifyBlobs(
  jobId: string,
): Promise<Uint8Array | null> {
  if (!isNetlifyBlobsEnabled()) return null;
  const store = getJobsStore();
  const buf = (await store.get(`pdf:${jobId}`, {
    type: "arrayBuffer",
    consistency: "strong",
  })) as ArrayBuffer | null;
  if (!buf) return null;
  return new Uint8Array(buf);
}

export async function deletePdfFromNetlifyBlobs(jobId: string): Promise<void> {
  if (!isNetlifyBlobsEnabled()) return;
  try {
    const store = getJobsStore();
    await store.delete(`pdf:${jobId}`);
  } catch (err) {
    console.warn("[kiosk] Netlify Blobs PDF delete failed:", err);
  }
}
