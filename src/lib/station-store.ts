import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { KioskConfig } from "./config";
import {
  getJobById,
  transitionJobPrintState,
  upsertJobRecord,
  type JobState,
  type PrintJob,
} from "./db";
import { safeDeleteFile } from "./files";
import {
  deletePdfFromNetlifyBlobs,
  ensureJobSynced,
  hydrateJobIntoSqlite,
  hydrateJobsIntoSqlite,
  isNetlifyBlobsEnabled,
  openNetlifyBlobStore,
  readPdfFromNetlifyBlobs,
  syncJobToNetlifyBlobs,
} from "./netlify-blobs-sync";
import { checkPrinterHealth, type PrinterHealth } from "./printer";
import { StorageUnavailableError, withStorageRetry } from "./storage-errors";

const STATION_STORE = "kiosk-station-v1";
const STATION_KEY = "station:default";
// Operator choices live apart from the heartbeat, which the agent rewrites every poll.
const SETTINGS_KEY = "station:settings";
const QUEUE_PREFIX = "queue/";
const HEARTBEAT_TTL_MS = 20_000;
// Idle polls only save the heartbeat this often, to stay within storage quotas.
const HEARTBEAT_SAVE_MS = 9_000;
const LEASE_DURATION_MS = 90_000;

export type StationDriverMode = "test" | "remote";

export interface StationJobSummary {
  id: string;
  originalName: string;
  pages: number;
  copies: number;
  color: boolean;
  amountPaise: number;
  state: JobState;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StationState {
  driverMode: StationDriverMode;
  activePrinter: string | null;
  availablePrinters: string[];
  hostname: string | null;
  platform: string | null;
  agentDriver: "sumatra" | "lp" | "test" | null;
  lastSeenAt: string | null;
  activeJobId: string | null;
  activeLeaseExpiresAt: string | null;
  recentJobs: StationJobSummary[];
}

export interface StationSettings {
  driverMode?: StationDriverMode;
  activePrinter?: string | null;
}

export interface QueueEntry {
  key: string;
  jobId: string;
  paidAt: string;
}

function defaultStationState(config: KioskConfig): StationState {
  return {
    driverMode: config.printerDriver === "remote" ? "remote" : "test",
    activePrinter: config.printerName || null,
    availablePrinters: [],
    hostname: null,
    platform: null,
    agentDriver: null,
    lastSeenAt: null,
    activeJobId: null,
    activeLeaseExpiresAt: null,
    recentJobs: [],
  };
}

function getStationStore() {
  return openNetlifyBlobStore(STATION_STORE);
}

function localStationFile(config: KioskConfig, key: string): string {
  return path.join(
    config.dataDir,
    key === SETTINGS_KEY ? "station-settings.json" : "station-state.json",
  );
}

/** Returns null only when the document does not exist; a failed read throws. */
async function readStationDoc<T>(config: KioskConfig, key: string): Promise<T | null> {
  if (isNetlifyBlobsEnabled()) {
    return (await getStationStore().get(key, {
      type: "json",
      consistency: "strong",
    })) as T | null;
  }
  return withStorageRetry(`read ${key}`, async () => {
    try {
      return JSON.parse(await fs.readFile(localStationFile(config, key), "utf8")) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  });
}

async function writeStationDoc(
  config: KioskConfig,
  key: string,
  value: unknown,
): Promise<void> {
  if (isNetlifyBlobsEnabled()) {
    await getStationStore().setJSON(key, value);
    return;
  }
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(localStationFile(config, key), JSON.stringify(value, null, 2), "utf8");
}

function toJobSummary(job: PrintJob): StationJobSummary {
  return {
    id: job.id,
    originalName: job.original_name,
    pages: job.pages,
    copies: job.copies,
    color: job.color === 1,
    amountPaise: job.amount_paise,
    state: job.state,
    errorMessage: job.error_message,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
  };
}

export function isStationOnline(
  state: StationState,
  nowMs: number = Date.now(),
): boolean {
  if (!state.lastSeenAt) return false;
  const ts = new Date(state.lastSeenAt).getTime();
  return Number.isFinite(ts) && nowMs - ts <= HEARTBEAT_TTL_MS;
}

/** Throws StorageUnavailableError on a failed read: defaults would mean "test" mode. */
export async function getStationState(config: KioskConfig): Promise<StationState> {
  const [saved, settings] = await Promise.all([
    readStationDoc<Partial<StationState>>(config, STATION_KEY),
    readStationDoc<StationSettings>(config, SETTINGS_KEY),
  ]);
  const state: StationState = { ...defaultStationState(config), ...saved };
  if (!Array.isArray(state.availablePrinters)) state.availablePrinters = [];
  if (!Array.isArray(state.recentJobs)) state.recentJobs = [];

  if (settings?.driverMode) state.driverMode = settings.driverMode;
  if (
    settings?.activePrinter &&
    (state.availablePrinters.length === 0 ||
      state.availablePrinters.includes(settings.activePrinter))
  ) {
    state.activePrinter = settings.activePrinter;
  }
  return state;
}

export async function saveStationState(
  state: StationState,
  config: KioskConfig,
): Promise<void> {
  await writeStationDoc(config, STATION_KEY, state);
}

export async function updateStationSettings(
  config: KioskConfig,
  patch: StationSettings,
): Promise<StationState> {
  const current = await readStationDoc<StationSettings>(config, SETTINGS_KEY);
  await writeStationDoc(config, SETTINGS_KEY, { ...current, ...patch });
  return getStationState(config);
}

async function readPrinterHealth(config: KioskConfig): Promise<PrinterHealth> {
  if (config.printerDriver === "sumatra" || config.printerDriver === "lp") {
    return checkPrinterHealth(config);
  }

  const state = await getStationState(config);
  const effectiveDriver =
    config.printerDriver === "remote" ? "remote" : state.driverMode;

  if (effectiveDriver === "remote") {
    const online = isStationOnline(state);
    return {
      online,
      driver: "remote",
      printerName: state.activePrinter || config.printerName,
      reason: online
        ? undefined
        : "Print station PC/Pi is offline. Start kiosk-agent on the printer PC or switch to Test mode in /station.",
    };
  }

  return {
    online: true,
    driver: "test",
    printerName: state.activePrinter || config.printerName,
  };
}

/** For display and pre-payment checks: an unreadable station counts as offline. */
export async function getEffectivePrinterHealth(
  config: KioskConfig,
): Promise<PrinterHealth> {
  try {
    return await readPrinterHealth(config);
  } catch (err) {
    if (!(err instanceof StorageUnavailableError)) throw err;
    return {
      online: false,
      driver: "unavailable",
      printerName: config.printerName,
      reason: "Printer status is temporarily unavailable. Try again in a moment.",
    };
  }
}

/** For paid jobs: throws rather than guessing where a job should print. */
export async function isRemoteStation(config: KioskConfig): Promise<boolean> {
  return (await readPrinterHealth(config)).driver === "remote";
}

/** A job left in PRINTING without a live lease: the agent stopped before reporting back. */
export function needsOperatorAttention(
  job: PrintJob,
  state: StationState,
  nowMs: number = Date.now(),
): boolean {
  if (job.state !== "PRINTING") return false;
  const leaseLive =
    state.activeJobId === job.id &&
    state.activeLeaseExpiresAt !== null &&
    Date.parse(state.activeLeaseExpiresAt) > nowMs;
  return !leaseLive;
}

/** Saves a confirmed payment and queues it. Safe to repeat after a partial failure. */
export async function persistPaidJob(
  db: DatabaseSync,
  job: PrintJob,
  remoteStation: boolean,
): Promise<PrintJob> {
  await ensureJobSynced(getJobById(db, job.id) ?? job);
  const latest = (await hydrateJobIntoSqlite(db, job.id)) ?? job;
  if (remoteStation && latest.state === "PAID") {
    await enqueueRemoteQueueJob(latest);
  }
  return latest;
}

export async function enqueueRemoteQueueJob(job: PrintJob): Promise<void> {
  if (!isNetlifyBlobsEnabled()) return;
  const store = getStationStore();
  const key = `${QUEUE_PREFIX}${job.updated_at}_${job.id}`;
  await store.setJSON(key, {
    key,
    jobId: job.id,
    paidAt: job.updated_at,
  } satisfies QueueEntry);
}

async function removeQueueEntriesForJob(jobId: string): Promise<void> {
  if (!isNetlifyBlobsEnabled()) return;
  const store = getStationStore();
  const { blobs } = await store.list({ prefix: QUEUE_PREFIX });
  for (const item of blobs) {
    if (item.key.endsWith(`_${jobId}`)) {
      await store.delete(item.key);
    }
  }
}

export async function getQueuedPrintJobs(
  db: DatabaseSync,
): Promise<PrintJob[]> {
  if (isNetlifyBlobsEnabled()) {
    const store = getStationStore();
    const { blobs } = await store.list({ prefix: QUEUE_PREFIX });
    const sorted = [...blobs].sort((a, b) => a.key.localeCompare(b.key));
    const jobs: PrintJob[] = [];
    const seen = new Set<string>();
    const entries: Array<{ key: string; jobId: string }> = [];

    for (const item of sorted) {
      const idx = item.key.lastIndexOf("_");
      const jobId = idx >= 0 ? item.key.slice(idx + 1) : "";
      if (!jobId || seen.has(jobId)) continue;
      seen.add(jobId);
      entries.push({ key: item.key, jobId });
    }

    const hydrated = await hydrateJobsIntoSqlite(db, entries.map((e) => e.jobId));
    for (const [i, item] of entries.entries()) {
      const job = hydrated[i];
      if (!job || job.state === "DONE" || job.state === "EXPIRED" || job.state === "FAILED_REFUND") {
        await store.delete(item.key).catch(() => undefined);
        continue;
      }
      // Queued but not visibly paid yet: skip it, never drop it.
      if (job.state !== "PAID" && job.state !== "PRINTING") continue;
      jobs.push(job);
    }

    return jobs;
  }

  return db
    .prepare(
      `SELECT * FROM jobs
       WHERE state IN ('PAID', 'PRINTING')
       ORDER BY updated_at ASC, created_at ASC`,
    )
    .all() as unknown as PrintJob[];
}

// Epson L3250 class inkjet, rounded up so students are rarely told too little.
const SECONDS_PER_JOB = 20;
const SECONDS_PER_BW_PAGE = 8;
const SECONDS_PER_COLOR_PAGE = 15;
const SECONDS_TO_TURN_PAPER = 60;

/** Rough time until every listed job has printed. */
export function estimatePrintSeconds(jobs: PrintJob[], nowMs: number = Date.now()): number {
  return jobs.reduce((total, job) => {
    const perPage = job.color === 1 ? SECONDS_PER_COLOR_PAGE : SECONDS_PER_BW_PAGE;
    const full =
      SECONDS_PER_JOB +
      job.pages * job.copies * perPage +
      (job.duplex === 1 ? SECONDS_TO_TURN_PAPER : 0);
    const elapsed =
      job.state === "PRINTING" ? Math.max(0, (nowMs - Date.parse(job.updated_at)) / 1000) : 0;
    return total + Math.round(Math.max(5, full - elapsed));
  }, 0);
}

export interface JobQueueStatus {
  /** 1 means printing now or next. */
  position: number;
  /** Estimated seconds until this job has printed. */
  etaSeconds: number;
}

export async function getJobQueueStatus(
  db: DatabaseSync,
  jobId: string,
): Promise<JobQueueStatus | null> {
  try {
    const queue = await getQueuedPrintJobs(db);
    const idx = queue.findIndex((j) => j.id === jobId);
    if (idx < 0) return null;
    return { position: idx + 1, etaSeconds: estimatePrintSeconds(queue.slice(0, idx + 1)) };
  } catch (err) {
    // Display-only: a missing position must not fail a payment or status request.
    if (err instanceof StorageUnavailableError) return null;
    throw err;
  }
}

export async function getJobQueuePosition(
  db: DatabaseSync,
  jobId: string,
): Promise<number | null> {
  return (await getJobQueueStatus(db, jobId))?.position ?? null;
}

/** What someone who pays now would wait behind. */
export async function getQueueSummary(
  db: DatabaseSync,
): Promise<{ jobs: number; waitSeconds: number }> {
  try {
    const queue = await getQueuedPrintJobs(db);
    return { jobs: queue.length, waitSeconds: estimatePrintSeconds(queue) };
  } catch (err) {
    if (err instanceof StorageUnavailableError) return { jobs: 0, waitSeconds: 0 };
    throw err;
  }
}

/** Keeps the station online and the lease alive while the agent is busy with a long print. */
export async function renewPrintLease(config: KioskConfig, jobId: string): Promise<StationState> {
  const state = await getStationState(config);
  const nowMs = Date.now();
  state.lastSeenAt = new Date(nowMs).toISOString();
  if (state.activeJobId === jobId) {
    state.activeLeaseExpiresAt = new Date(nowMs + LEASE_DURATION_MS).toISOString();
  }
  await saveStationState(state, config);
  return state;
}

/** Moves a printing front-and-back job to the next flip_state; any other job is left alone. */
export async function advanceFlip(
  db: DatabaseSync,
  jobId: string,
  from: number,
  to: number,
): Promise<PrintJob | null> {
  const job = await hydrateJobIntoSqlite(db, jobId);
  if (!job || job.state !== "PRINTING" || job.duplex !== 1 || job.flip_state !== from) return job;
  const updated: PrintJob = { ...job, flip_state: to, updated_at: new Date().toISOString() };
  // Cloud first: a failed save must not leave only this container believing it.
  await syncJobToNetlifyBlobs(updated);
  upsertJobRecord(db, updated);
  return updated;
}

export async function claimNextPrintJob(
  db: DatabaseSync,
  config: KioskConfig,
  heartbeat: {
    hostname?: string;
    platform?: string;
    agentDriver?: "sumatra" | "lp" | "test";
    availablePrinters?: string[];
  },
): Promise<{ station: StationState; job: PrintJob | null }> {
  const state = await getStationState(config);
  const now = new Date();
  const nowMs = now.getTime();
  const before = JSON.stringify({ ...state, lastSeenAt: null });
  const lastSavedMs = state.lastSeenAt ? Date.parse(state.lastSeenAt) : 0;
  const saveIfNeeded = async () => {
    const changed = JSON.stringify({ ...state, lastSeenAt: null }) !== before;
    if (changed || nowMs - lastSavedMs >= HEARTBEAT_SAVE_MS) {
      await saveStationState(state, config);
    }
  };

  const printers = Array.isArray(heartbeat.availablePrinters)
    ? heartbeat.availablePrinters.filter(
        (p): p is string => typeof p === "string" && p.trim().length > 0,
      )
    : state.availablePrinters;

  state.lastSeenAt = now.toISOString();
  if (heartbeat.hostname) state.hostname = heartbeat.hostname.slice(0, 80);
  if (heartbeat.platform) state.platform = heartbeat.platform.slice(0, 40);
  if (heartbeat.agentDriver) state.agentDriver = heartbeat.agentDriver;
  state.availablePrinters = printers;

  if ((!state.activePrinter || !printers.includes(state.activePrinter)) && printers.length > 0) {
    const preferred =
      printers.find((p) => !/onenote|print to pdf|xps|fax/i.test(p)) ?? printers[0];
    state.activePrinter = preferred;
  }

  // Respect active lease so only one job prints at a time on the physical printer
  if (state.activeJobId) {
    const activeJob = await hydrateJobIntoSqlite(db, state.activeJobId);
    const leaseValid =
      state.activeLeaseExpiresAt &&
      new Date(state.activeLeaseExpiresAt).getTime() > nowMs;

    if (activeJob && activeJob.state === "PRINTING" && leaseValid) {
      await saveIfNeeded();
      return { station: state, job: null };
    }

    if (!activeJob || activeJob.state !== "PRINTING") {
      state.activeJobId = null;
      state.activeLeaseExpiresAt = null;
    }
  }

  const queue = await getQueuedPrintJobs(db);
  const nextPaid = queue.find((j) => j.state === "PAID") ?? null;
  if (!nextPaid) {
    await saveIfNeeded();
    return { station: state, job: null };
  }

  const claimed = transitionJobPrintState(db, nextPaid.id, "PAID", "PRINTING");
  if (!claimed) {
    await saveIfNeeded();
    return { station: state, job: null };
  }

  const updatedJob = getJobById(db, nextPaid.id);
  if (updatedJob) {
    state.activeJobId = updatedJob.id;
    state.activeLeaseExpiresAt = new Date(nowMs + LEASE_DURATION_MS).toISOString();
    try {
      await syncJobToNetlifyBlobs(updatedJob);
    } catch (err) {
      upsertJobRecord(db, nextPaid);
      throw err;
    }
  }

  try {
    await saveStationState(state, config);
  } catch (err) {
    // The job is already claimed, so the agent must still receive it.
    if (!(err instanceof StorageUnavailableError)) throw err;
  }
  return { station: state, job: updatedJob };
}

function recordRecentJob(state: StationState, job: PrintJob): void {
  const filtered = state.recentJobs.filter((item) => item.id !== job.id);
  state.recentJobs = [toJobSummary(job), ...filtered].slice(0, 15);
}

export async function completeRemotePrintJob(
  db: DatabaseSync,
  config: KioskConfig,
  params: {
    jobId: string;
    status: "DONE" | "FAILED_REFUND";
    errorMessage?: string;
  },
): Promise<PrintJob | null> {
  const existing = await hydrateJobIntoSqlite(db, params.jobId);
  if (!existing) return null;

  if (existing.state === "PAID" || existing.state === "PRINTING") {
    transitionJobPrintState(db, existing.id, existing.state, params.status, {
      clearFilePath: true,
      errorMessage:
        params.status === "FAILED_REFUND"
          ? params.errorMessage ||
            "Printer failed on station PC. Contact kiosk desk for manual refund."
          : null,
    });
  }

  const finalJob = getJobById(db, existing.id) ?? existing;
  await syncJobToNetlifyBlobs(finalJob);
  await safeDeleteFile(existing.file_path);
  await deletePdfFromNetlifyBlobs(existing.id);
  await removeQueueEntriesForJob(existing.id);

  const state = await getStationState(config);
  if (state.activeJobId === existing.id) {
    state.activeJobId = null;
    state.activeLeaseExpiresAt = null;
  }
  recordRecentJob(state, finalJob);
  await saveStationState(state, config);

  return finalJob;
}

export async function operateQueuedJob(
  db: DatabaseSync,
  config: KioskConfig,
  jobId: string,
  action: "requeue" | "complete" | "cancel",
): Promise<PrintJob | null> {
  const job = await hydrateJobIntoSqlite(db, jobId);
  if (!job) return null;

  if (action === "requeue") {
    if (job.state === "PRINTING") {
      const updated: PrintJob = {
        ...job,
        state: "PAID",
        flip_state: 0,
        error_message: null,
        updated_at: new Date().toISOString(),
      };
      upsertJobRecord(db, updated);
      await syncJobToNetlifyBlobs(updated);
      await enqueueRemoteQueueJob(updated);

      const state = await getStationState(config);
      if (state.activeJobId === job.id) {
        state.activeJobId = null;
        state.activeLeaseExpiresAt = null;
      }
      await saveStationState(state, config);
      return updated;
    }
    // Repeats a requeue whose save or enqueue failed halfway.
    return job.state === "PAID" ? persistPaidJob(db, job, true) : job;
  }

  return completeRemotePrintJob(db, config, {
    jobId,
    status: action === "complete" ? "DONE" : "FAILED_REFUND",
    errorMessage:
      action === "cancel"
        ? "Cancelled from kiosk station panel. Contact desk for manual refund."
        : undefined,
  });
}

export async function readJobPdfBytes(
  db: DatabaseSync,
  jobId: string,
): Promise<{ job: PrintJob; bytes: Uint8Array } | null> {
  const job = await hydrateJobIntoSqlite(db, jobId);
  if (!job) return null;

  const blobBytes = await readPdfFromNetlifyBlobs(job.id);
  if (blobBytes && blobBytes.byteLength > 0) {
    return { job, bytes: blobBytes };
  }
  // In the cloud the local file may be a blank placeholder, so never print it.
  if (isNetlifyBlobsEnabled()) return null;

  if (job.file_path) {
    try {
      const diskBytes = await fs.readFile(job.file_path);
      return { job, bytes: new Uint8Array(diskBytes) };
    } catch {
      return null;
    }
  }

  return null;
}
