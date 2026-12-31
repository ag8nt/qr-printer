import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { getConfig } from "@/lib/config";
import { getDb, insertUploadedJob, toPublicJob } from "@/lib/db";
import { ensureExpirySweeper, sweepExpiredJobs } from "@/lib/expiry";
import {
  FileValidationError,
  sanitizeDisplayName,
  validateAndPreparePdf,
  writeJobPdf,
} from "@/lib/files";
import {
  savePdfToNetlifyBlobs,
  syncJobToNetlifyBlobs,
} from "@/lib/netlify-blobs-sync";

import { StorageUnavailableError, withStorageGuard } from "@/lib/storage-errors";

export const runtime = "nodejs";

async function handlePost(req: Request) {
  const config = getConfig();
  ensureExpirySweeper();
  const db = getDb();
  await sweepExpiredJobs(db);

  let formData: FormData;
  try {
    formData = await req.formData();
  } catch {
    return NextResponse.json({ error: "Expected multipart form data." }, { status: 400 });
  }

  const file = formData.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "Attach a PDF, JPG, or PNG file." }, { status: 400 });
  }

  if (file.size > config.maxFileBytes) {
    const maxMb = Math.round(config.maxFileBytes / (1024 * 1024));
    return NextResponse.json(
      { error: `File exceeds the ${maxMb} MB size limit.` },
      { status: 413 },
    );
  }

  try {
    const rawBytes = new Uint8Array(await file.arrayBuffer());
    const prepared = await validateAndPreparePdf(rawBytes, {
      maxFileBytes: config.maxFileBytes,
      maxPages: config.maxPages,
    });

    const jobId = crypto.randomUUID();
    const filePath = await writeJobPdf(config.uploadDir, jobId, prepared.pdfBytes);
    await savePdfToNetlifyBlobs(jobId, prepared.pdfBytes);
    const expiresAt = new Date(Date.now() + config.jobTtlMs).toISOString();

    const job = insertUploadedJob(db, {
      id: jobId,
      originalName: sanitizeDisplayName(file.name),
      mimeType: prepared.mimeType,
      filePath,
      pages: prepared.pages,
      expiresAt,
    });

    await syncJobToNetlifyBlobs(job);

    return NextResponse.json({ job: toPublicJob(job) }, { status: 201 });
  } catch (err) {
    if (err instanceof StorageUnavailableError) throw err;
    if (err instanceof FileValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    console.error("[kiosk] Upload failed:", err);
    return NextResponse.json(
      { error: "Upload could not be processed. Try again." },
      { status: 500 },
    );
  }
}

export const POST = withStorageGuard(handlePost);
