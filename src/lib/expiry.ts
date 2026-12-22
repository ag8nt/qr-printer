import type { DatabaseSync } from "node:sqlite";
import { getDb, getJobById, type PrintJob } from "./db";
import { safeDeleteFile } from "./files";
import {
  deletePdfFromNetlifyBlobs,
  hydrateJobIntoSqlite,
  isNetlifyBlobsEnabled,
  syncJobToNetlifyBlobs,
} from "./netlify-blobs-sync";

const UNPAID_STATES = new Set(["UPLOADED", "QUOTED", "AWAITING_PAYMENT"]);

export async function sweepExpiredJobs(
  db: DatabaseSync = getDb(),
  now: Date = new Date(),
): Promise<number> {
  const nowIso = now.toISOString();
  const expired = db
    .prepare(
      `SELECT id, file_path
       FROM jobs
       WHERE state IN ('UPLOADED', 'QUOTED', 'AWAITING_PAYMENT')
         AND expires_at <= ?`,
    )
    .all(nowIso) as Array<Pick<PrintJob, "id" | "file_path">>;

  if (expired.length === 0) return 0;

  let expiredCount = 0;

  for (const row of expired) {
    if (isNetlifyBlobsEnabled()) {
      const fresh = await hydrateJobIntoSqlite(db, row.id);
      if (!fresh || !UNPAID_STATES.has(fresh.state) || fresh.expires_at > nowIso) {
        continue;
      }
    }

    await safeDeleteFile(row.file_path);
    await deletePdfFromNetlifyBlobs(row.id);
    db.prepare(
      `UPDATE jobs
       SET state = 'EXPIRED',
           file_path = NULL,
           updated_at = ?
       WHERE id = ?
         AND state IN ('UPLOADED', 'QUOTED', 'AWAITING_PAYMENT')`,
    ).run(nowIso, row.id);

    const expiredJob = getJobById(db, row.id);
    if (expiredJob) {
      await syncJobToNetlifyBlobs(expiredJob);
    }
    expiredCount += 1;
  }

  return expiredCount;
}

const globalForExpiry = globalThis as typeof globalThis & {
  __expirySweeperStarted?: boolean;
};

export function ensureExpirySweeper(): void {
  if (globalForExpiry.__expirySweeperStarted) return;
  globalForExpiry.__expirySweeperStarted = true;
  const timer = setInterval(() => {
    void sweepExpiredJobs().catch((err) => {
      console.error("[kiosk] Expiry sweep failed:", err);
    });
  }, 60_000);
  timer.unref?.();
}
