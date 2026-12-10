import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getStore } from "@netlify/blobs";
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
  hydrateJobIntoSqlite,
  isNetlifyBlobsEnabled,
  readPdfFromNetlifyBlobs,
  syncJobToNetlifyBlobs,
} from "./netlify-blobs-sync";
import { checkPrinterHealth, type PrinterHealth } from "./printer";

const STATION_STORE = "kiosk-station-v1";
const STATION_KEY = "station:default";
const QUEUE_PREFIX = "queue/";
const HEARTBEAT_TTL_MS = 20_000;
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
  return getStore({ name: STATION_STORE, consistency: "strong" });
}

function localStationFile(config: KioskConfig): string {
  return path.join(config.dataDir, "station-state.json");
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

export async function getStationState(config: KioskConfig): Promise<StationState> {
  const fallback = defaultStationState(config);

  if (isNetlifyBlobsEnabled()) {
    try {
      const store = getStationStore();
      const saved = (await store.get(STATION_KEY, {
        type: "json",
        consistency: "strong",
      })) as Partial<StationState> | null;
      if (!saved) return fallback;
      return {
        ...fallback,
        ...saved,
        availablePrinters: Array.isArray(saved.availablePrinters)
          ? saved.availablePrinters
          : [],
        recentJobs: Array.isArray(saved.recentJobs) ? saved.recentJobs : [],
      };
    } catch {
      return fallback;
    }
  }

  try {
    const raw = await fs.readFile(localStationFile(config), "utf8");
    const saved = JSON.parse(raw) as Partial<StationState>;
    return {
      ...fallback,
      ...saved,
      availablePrinters: Array.isArray(saved.availablePrinters)
        ? saved.availablePrinters
        : [],
      recentJobs: Array.isArray(saved.recentJobs) ? saved.recentJobs : [],
    };
  } catch {
    return fallback;
  }
}

export async function saveStationState(
  state: StationState,
  config: KioskConfig,
): Promise<void> {
  if (isNetlifyBlobsEnabled()) {
    const store = getStationStore();
    await store.setJSON(STATION_KEY, state);
    return;
  }

  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(
    localStationFile(config),
    JSON.stringify(state, null, 2),
    "utf8",
  );
}

export async function getEffectivePrinterHealth(
  config: KioskConfig,
): Promise<PrinterHealth> {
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

    for (const item of sorted) {
      const idx = item.key.lastIndexOf("_");
      const jobId = idx >= 0 ? item.key.slice(idx + 1) : "";
      if (!jobId || seen.has(jobId)) continue;
      seen.add(jobId);

      const job = await hydrateJobIntoSqlite(db, jobId);
      if (!job || (job.state !== "PAID" && job.state !== "PRINTING")) {
        await store.delete(item.key).catch(() => undefined);
        continue;
      }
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

export async function getJobQueuePosition(
  db: DatabaseSync,
  jobId: string,
): Promise<number | null> {
  const queue = await getQueuedPrintJobs(db);
  const idx = queue.findIndex((j) => j.id === jobId);
  return idx >= 0 ? idx + 1 : null;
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
      await saveStationState(state, config);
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
    await saveStationState(state, config);
    return { station: state, job: null };
  }

  const claimed = transitionJobPrintState(db, nextPaid.id, "PAID", "PRINTING");
  if (!claimed) {
    await saveStationState(state, config);
    return { station: state, job: null };
  }

  const updatedJob = getJobById(db, nextPaid.id);
  if (updatedJob) {
    state.activeJobId = updatedJob.id;
    state.activeLeaseExpiresAt = new Date(nowMs + LEASE_DURATION_MS).toISOString();
    await syncJobToNetlifyBlobs(updatedJob);
  }

  await saveStationState(state, config);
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

  await safeDeleteFile(existing.file_path);
  await deletePdfFromNetlifyBlobs(existing.id);
  await removeQueueEntriesForJob(existing.id);

  const finalJob = getJobById(db, existing.id) ?? existing;
  await syncJobToNetlifyBlobs(finalJob);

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
    return job;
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
