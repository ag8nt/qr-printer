import type { DatabaseSync } from "node:sqlite";
import { getDb, type PrintJob } from "./db";
import { safeDeleteFile } from "./files";
import { deletePdfFromNetlifyBlobs } from "./netlify-blobs-sync";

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

  for (const row of expired) {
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
  }

  return expired.length;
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
