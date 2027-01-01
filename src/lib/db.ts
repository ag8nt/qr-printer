import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getConfig } from "./config";

export type JobState =
  | "UPLOADED"
  | "QUOTED"
  | "AWAITING_PAYMENT"
  | "PAID"
  | "PRINTING"
  | "DONE"
  | "EXPIRED"
  | "FAILED_REFUND";

export interface PrintJob {
  id: string;
  original_name: string;
  mime_type: string;
  file_path: string | null;
  pages: number;
  copies: number;
  color: number;
  duplex: number;
  scale_percent: number;
  /** Front-and-back jobs: 0 printing fronts, 1 waiting for the paper to be turned over, 2 turned. */
  flip_state: number;
  amount_paise: number;
  state: JobState;
  provider: string | null;
  provider_ref: string | null;
  provider_payment_id: string | null;
  upi_link: string | null;
  qr_payload: string | null;
  error_message: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface PublicJobView {
  id: string;
  originalName: string;
  mimeType: string;
  pages: number;
  copies: number;
  color: boolean;
  duplex: boolean;
  scalePercent: number;
  waitingForFlip: boolean;
  amountPaise: number;
  state: JobState;
  provider: string | null;
  upiLink: string | null;
  qrPayload: string | null;
  errorMessage: string | null;
  fileDeleted: boolean;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

// Added after the first release, so existing databases gain them too.
const ADDED_COLUMNS = {
  duplex: "INTEGER NOT NULL DEFAULT 0",
  scale_percent: "INTEGER NOT NULL DEFAULT 100",
  flip_state: "INTEGER NOT NULL DEFAULT 0",
};

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    original_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_path TEXT,
    pages INTEGER NOT NULL,
    copies INTEGER NOT NULL DEFAULT 1,
    color INTEGER NOT NULL DEFAULT 0,
    amount_paise INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    provider TEXT,
    provider_ref TEXT,
    provider_payment_id TEXT UNIQUE,
    upi_link TEXT,
    qr_payload TEXT,
    error_message TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_jobs_state_expires ON jobs(state, expires_at);
  CREATE INDEX IF NOT EXISTS idx_jobs_provider_ref ON jobs(provider_ref);
`;

export function createDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA_SQL);
  const existing = db.prepare("PRAGMA table_info(jobs)").all().map((column) => column.name);
  for (const [name, type] of Object.entries(ADDED_COLUMNS)) {
    if (!existing.includes(name)) db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`);
  }
  return db;
}

const globalForDb = globalThis as typeof globalThis & {
  __kioskDb?: DatabaseSync;
  __kioskDbPath?: string;
};

export function getDb(): DatabaseSync {
  const { dbPath } = getConfig();
  if (!globalForDb.__kioskDb || globalForDb.__kioskDbPath !== dbPath) {
    globalForDb.__kioskDb?.close();
    globalForDb.__kioskDb = createDatabase(dbPath);
    globalForDb.__kioskDbPath = dbPath;
  }
  return globalForDb.__kioskDb;
}

export function toPublicJob(job: PrintJob): PublicJobView {
  return {
    id: job.id,
    originalName: job.original_name,
    mimeType: job.mime_type,
    pages: job.pages,
    copies: job.copies,
    color: job.color === 1,
    duplex: job.duplex === 1,
    scalePercent: job.scale_percent,
    waitingForFlip: job.state === "PRINTING" && job.flip_state === 1,
    amountPaise: job.amount_paise,
    state: job.state,
    provider: job.provider,
    upiLink: job.upi_link,
    qrPayload: job.qr_payload,
    errorMessage: job.error_message,
    fileDeleted: job.file_path === null,
    expiresAt: job.expires_at,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
  };
}

export function getJobById(db: DatabaseSync, id: string): PrintJob | null {
  const stmt = db.prepare("SELECT * FROM jobs WHERE id = ?");
  const row = stmt.get(id) as PrintJob | undefined;
  return row ?? null;
}

export function getJobByPaymentRef(db: DatabaseSync, ref: string): PrintJob | null {
  const stmt = db.prepare("SELECT * FROM jobs WHERE id = ? OR provider_ref = ? LIMIT 1");
  const row = stmt.get(ref, ref) as PrintJob | undefined;
  return row ?? null;
}

export function getJobByPaymentId(db: DatabaseSync, paymentId: string): PrintJob | null {
  const stmt = db.prepare("SELECT * FROM jobs WHERE provider_payment_id = ? LIMIT 1");
  const row = stmt.get(paymentId) as PrintJob | undefined;
  return row ?? null;
}

export function insertUploadedJob(
  db: DatabaseSync,
  params: {
    id: string;
    originalName: string;
    mimeType: string;
    filePath: string;
    pages: number;
    expiresAt: string;
  },
): PrintJob {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO jobs (
      id, original_name, mime_type, file_path, pages, copies, color,
      amount_paise, state, expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 1, 0, 0, 'UPLOADED', ?, ?, ?)`,
  ).run(
    params.id,
    params.originalName,
    params.mimeType,
    params.filePath,
    params.pages,
    params.expiresAt,
    now,
    now,
  );
  return getJobById(db, params.id)!;
}

export function calculateQuotePaise(
  pages: number,
  copies: number,
  color: boolean,
  rates: { pricingBwPaise: number; pricingColorPaise: number },
): number {
  const rate = color ? rates.pricingColorPaise : rates.pricingBwPaise;
  return pages * copies * rate;
}

export function updateJobQuote(
  db: DatabaseSync,
  params: {
    id: string;
    copies: number;
    color: boolean;
    duplex?: boolean;
    scalePercent?: number;
    amountPaise: number;
  },
): PrintJob | null {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE jobs
       SET copies = ?,
           color = ?,
           duplex = ?,
           scale_percent = ?,
           amount_paise = ?,
           state = 'QUOTED',
           provider = NULL,
           provider_ref = NULL,
           upi_link = NULL,
           qr_payload = NULL,
           error_message = NULL,
           updated_at = ?
       WHERE id = ?
         AND state IN ('UPLOADED', 'QUOTED', 'AWAITING_PAYMENT')`,
    )
    .run(
      params.copies,
      params.color ? 1 : 0,
      params.duplex ? 1 : 0,
      params.scalePercent ?? 100,
      params.amountPaise,
      now,
      params.id,
    );

  if (result.changes === 0) return null;
  return getJobById(db, params.id);
}

export function setJobAwaitingPayment(
  db: DatabaseSync,
  params: {
    id: string;
    provider: string;
    providerRef: string;
    upiLink: string;
    qrPayload: string | null;
    expiresAt: string;
  },
): PrintJob | null {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE jobs
       SET state = 'AWAITING_PAYMENT',
           provider = ?,
           provider_ref = ?,
           upi_link = ?,
           qr_payload = ?,
           expires_at = ?,
           updated_at = ?
       WHERE id = ?
         AND state IN ('QUOTED', 'AWAITING_PAYMENT')`,
    )
    .run(
      params.provider,
      params.providerRef,
      params.upiLink,
      params.qrPayload,
      params.expiresAt,
      now,
      params.id,
    );

  if (result.changes === 0) return null;
  return getJobById(db, params.id);
}

export function markJobPaidAtomic(
  db: DatabaseSync,
  params: {
    id: string;
    amountPaise: number;
    paymentId: string;
  },
): { updated: boolean; job: PrintJob | null } {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE jobs
       SET state = 'PAID',
           provider_payment_id = ?,
           error_message = NULL,
           updated_at = ?
       WHERE id = ?
         AND state = 'AWAITING_PAYMENT'
         AND amount_paise = ?`,
    )
    .run(params.paymentId, now, params.id, params.amountPaise);

  return {
    updated: result.changes === 1,
    job: getJobById(db, params.id),
  };
}

export function transitionJobPrintState(
  db: DatabaseSync,
  id: string,
  fromState: JobState,
  toState: JobState,
  options?: { clearFilePath?: boolean; errorMessage?: string | null },
): boolean {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE jobs
       SET state = ?,
           file_path = CASE WHEN ? = 1 THEN NULL ELSE file_path END,
           error_message = COALESCE(?, error_message),
           updated_at = ?
       WHERE id = ? AND state = ?`,
    )
    .run(
      toState,
      options?.clearFilePath ? 1 : 0,
      options?.errorMessage ?? null,
      now,
      id,
      fromState,
    );

  return result.changes === 1;
}

export function flagLatePaymentRefund(
  db: DatabaseSync,
  id: string,
  paymentId: string,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE jobs
     SET state = 'FAILED_REFUND',
         provider_payment_id = COALESCE(provider_payment_id, ?),
         error_message = 'Payment arrived after the job expired and the file was purged. Contact kiosk desk for manual refund.',
         updated_at = ?
     WHERE id = ? AND state = 'EXPIRED'`,
  ).run(paymentId, now, id);
}

export function upsertJobRecord(db: DatabaseSync, job: PrintJob): void {
  db.prepare(
    `INSERT OR REPLACE INTO jobs (
      id, original_name, mime_type, file_path, pages, copies, color,
      amount_paise, state, provider, provider_ref, provider_payment_id,
      upi_link, qr_payload, error_message, expires_at, created_at, updated_at,
      duplex, scale_percent, flip_state
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    job.id,
    job.original_name,
    job.mime_type,
    job.file_path,
    job.pages,
    job.copies,
    job.color,
    job.amount_paise,
    job.state,
    job.provider,
    job.provider_ref,
    job.provider_payment_id,
    job.upi_link,
    job.qr_payload,
    job.error_message,
    job.expires_at,
    job.created_at,
    job.updated_at,
    // Jobs saved before these options existed do not have them.
    job.duplex ?? 0,
    job.scale_percent ?? 100,
    job.flip_state ?? 0,
  );
}
