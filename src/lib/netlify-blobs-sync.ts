import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getStore } from "@netlify/blobs";
import {
  del as vercelDel,
  get as vercelGet,
  list as vercelList,
  put as vercelPut,
} from "@vercel/blob";
import { getJobById, getJobByPaymentRef, upsertJobRecord, type PrintJob } from "./db";
import { createRedisStore, isRedisEnabled } from "./redis-store";
import { withStorageRetry } from "./storage-errors";

const STORE_NAME = "kiosk-jobs-v1";
let loggedContextOnce = false;
let storeOverrideForTests: ((name: string) => CloudBlobStore) | null = null;

export function setCloudStoreForTests(
  factory: ((name: string) => CloudBlobStore) | null,
): void {
  storeOverrideForTests = factory;
}

export interface CloudBlobStore {
  get(
    key: string,
    options: { type: "json" | "text" | "arrayBuffer"; consistency?: "strong" | "eventual" },
  ): Promise<unknown>;
  /** Reads many JSON values in one request, where the backend supports it. */
  getManyJSON?(keys: string[]): Promise<unknown[]>;
  set(key: string, value: string | Blob): Promise<unknown>;
  setJSON(key: string, value: unknown): Promise<unknown>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string }): Promise<{ blobs: Array<{ key: string }> }>;
}

export function isVercelBlobEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(
    (env.VERCEL === "1" || env.VERCEL_ENV || env.KIOSK_STORAGE_BACKEND === "vercel") &&
      env.BLOB_READ_WRITE_TOKEN,
  );
}

export function isNetlifyBlobsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    storeOverrideForTests !== null ||
    isRedisEnabled(env) ||
    isVercelBlobEnabled(env) ||
    Boolean(env.NETLIFY_BLOBS_CONTEXT || env.NETLIFY === "true")
  );
}

export function toVercelBlobPath(storeName: string, key: string): string {
  const safeKey = key.replace(/^\/+/, "").replaceAll(":", "-");
  return `${storeName}/${safeKey}`;
}

export function fromVercelBlobPath(storeName: string, pathname: string): string {
  const prefix = `${storeName}/`;
  return pathname.startsWith(prefix) ? pathname.slice(prefix.length) : pathname;
}

function createVercelBlobStore(storeName: string): CloudBlobStore {
  return {
    async get(key, options) {
      try {
        const res = await vercelGet(toVercelBlobPath(storeName, key), {
          access: "private",
          useCache: false,
          abortSignal: AbortSignal.timeout(8000),
        });
        if (!res) return null;
        if (res.statusCode !== 200 || !res.stream) {
          throw new Error(`Unexpected blob status ${res.statusCode}`);
        }
        const response = new Response(res.stream);
        if (options.type === "json") return await response.json();
        if (options.type === "arrayBuffer") return await response.arrayBuffer();
        return await response.text();
      } catch (err) {
        if (err instanceof Error && err.name === "BlobNotFoundError") {
          return null;
        }
        throw err;
      }
    },

    async set(key, value) {
      const contentType =
        value instanceof Blob && value.type
          ? value.type
          : typeof value === "string"
            ? "text/plain; charset=utf-8"
            : "application/octet-stream";
      return vercelPut(toVercelBlobPath(storeName, key), value, {
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType,
        abortSignal: AbortSignal.timeout(10000),
      });
    },

    async setJSON(key, value) {
      return vercelPut(toVercelBlobPath(storeName, key), JSON.stringify(value), {
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: "application/json",
        abortSignal: AbortSignal.timeout(8000),
      });
    },

    async delete(key) {
      try {
        await vercelDel(toVercelBlobPath(storeName, key), {
          abortSignal: AbortSignal.timeout(8000),
        });
      } catch (err) {
        if (err instanceof Error && err.name === "BlobNotFoundError") return;
        throw err;
      }
    },

    async list(options) {
      const prefix = options?.prefix
        ? toVercelBlobPath(storeName, options.prefix)
        : `${storeName}/`;
      const blobs: Array<{ key: string }> = [];
      let cursor: string | undefined;
      do {
        const page = await vercelList({
          prefix,
          cursor,
          abortSignal: AbortSignal.timeout(8000),
        });
        for (const item of page.blobs) {
          blobs.push({ key: fromVercelBlobPath(storeName, item.pathname) });
        }
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      return { blobs };
    },
  };
}

async function blobsFetchWithTimeout(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const start = Date.now();
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const safeTarget = (() => {
    try {
      const u = new URL(rawUrl);
      return `${u.host}${u.pathname}`;
    } catch {
      return "unknown-url";
    }
  })();

  const signal = init?.signal ?? AbortSignal.timeout(4000);
  try {
    const res = await fetch(input, { ...init, signal });
    if (!res.ok && res.status !== 404) {
      console.warn(`[kiosk-blobs] ${init?.method ?? "GET"} ${safeTarget} -> ${res.status} (${Date.now() - start}ms)`);
    }
    return res;
  } catch (err) {
    console.error(`[kiosk-blobs] ${init?.method ?? "GET"} ${safeTarget} error (${Date.now() - start}ms):`, err);
    throw err;
  }
}

export function openNetlifyBlobStore(name: string): CloudBlobStore {
  const store = openRawBlobStore(name);
  const retry = <T>(op: string, run: () => Promise<T>) =>
    withStorageRetry(`${op} ${name}`, run);
  return {
    get: (key, options) => retry("get", () => store.get(key, options)),
    getManyJSON: store.getManyJSON
      ? (keys) => retry("getMany", () => store.getManyJSON!(keys))
      : undefined,
    set: (key, value) => retry("set", () => store.set(key, value)),
    setJSON: (key, value) => retry("setJSON", () => store.setJSON(key, value)),
    delete: (key) => retry("delete", () => store.delete(key)),
    list: (options) => retry("list", () => store.list(options)),
  };
}

function openRawBlobStore(name: string): CloudBlobStore {
  if (storeOverrideForTests) return storeOverrideForTests(name);
  if (isRedisEnabled()) return createRedisStore(name);
  if (isVercelBlobEnabled()) {
    return createVercelBlobStore(name);
  }
  if (!loggedContextOnce) {
    loggedContextOnce = true;
    const g = globalThis as Record<string, unknown>;
    console.log("[kiosk-blobs-ctx]", {
      hasEnvCtx: Boolean(process.env.NETLIFY_BLOBS_CONTEXT),
      hasGlobalCtx: Boolean(g.netlifyBlobsContext),
      netlify: process.env.NETLIFY ?? null,
    });
  }
  const store = getStore({
    name,
    consistency: "strong",
    fetch: blobsFetchWithTimeout,
  });
  return {
    get: (key, options) => {
      if (options.type === "json") {
        return store.get(key, { type: "json", consistency: options.consistency ?? "strong" });
      }
      if (options.type === "arrayBuffer") {
        return store.get(key, { type: "arrayBuffer", consistency: options.consistency ?? "strong" });
      }
      return store.get(key, { type: "text", consistency: options.consistency ?? "strong" });
    },
    set: (key, value) => store.set(key, value),
    setJSON: (key, value) => store.setJSON(key, value),
    delete: (key) => store.delete(key),
    list: async (options) => {
      const res = await store.list(options);
      return { blobs: res.blobs.map((b) => ({ key: b.key })) };
    },
  };
}

function getJobsStore() {
  return openNetlifyBlobStore(STORE_NAME);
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

/** Throws StorageUnavailableError when the job could not be saved. */
export async function syncJobToNetlifyBlobs(job: PrintJob | null | undefined): Promise<void> {
  if (!job || !isNetlifyBlobsEnabled()) return;
  const store = getJobsStore();
  // Index first: once the job itself is saved, its payment ref is known to resolve.
  if (job.provider_ref) {
    await store.set(`ref:${job.provider_ref}`, job.id);
  }
  await store.setJSON(`job:${job.id}`, job);
}

/** Saves the job unless the cloud copy is already as new, so a late writer cannot roll it back. */
export async function ensureJobSynced(job: PrintJob): Promise<void> {
  if (!isNetlifyBlobsEnabled()) return;
  const remote = (await getJobsStore().get(`job:${job.id}`, {
    type: "json",
    consistency: "strong",
  })) as PrintJob | null;
  if (remote && shouldPreferRemoteJob(job, remote)) return;
  await syncJobToNetlifyBlobs(job);
}

export function shouldPreferRemoteJob(local: PrintJob, remote: PrintJob): boolean {
  const localMs = Date.parse(local.updated_at);
  const remoteMs = Date.parse(remote.updated_at);
  if (Number.isFinite(localMs) && Number.isFinite(remoteMs)) {
    return remoteMs >= localMs;
  }
  return true;
}

export async function hydrateJobIntoSqlite(
  db: DatabaseSync,
  id: string,
): Promise<PrintJob | null> {
  const local = getJobById(db, id);
  if (!isNetlifyBlobsEnabled()) return local;

  const remote = (await getJobsStore().get(`job:${id}`, {
    type: "json",
    consistency: "strong",
  })) as PrintJob | null;
  return applyRemoteJob(db, id, remote);
}

/** Same as hydrating each job in turn, but one request where the backend allows it. */
export async function hydrateJobsIntoSqlite(
  db: DatabaseSync,
  ids: string[],
): Promise<Array<PrintJob | null>> {
  if (ids.length === 0) return [];
  const store = isNetlifyBlobsEnabled() ? getJobsStore() : null;
  if (!store?.getManyJSON) {
    return Promise.all(ids.map((id) => hydrateJobIntoSqlite(db, id)));
  }
  const remotes = (await store.getManyJSON(ids.map((id) => `job:${id}`))) as Array<PrintJob | null>;
  return Promise.all(ids.map((id, i) => applyRemoteJob(db, id, remotes[i])));
}

async function applyRemoteJob(
  db: DatabaseSync,
  id: string,
  remote: PrintJob | null,
): Promise<PrintJob | null> {
  const local = getJobById(db, id);
  if (!remote) return local;

  if (!local || shouldPreferRemoteJob(local, remote)) {
    upsertJobRecord(db, remote);
    await ensureLocalFileIfPresent(remote);
    return getJobById(db, id);
  }

  return local;
}

export async function hydrateJobByRefIntoSqlite(
  db: DatabaseSync,
  ref: string,
): Promise<PrintJob | null> {
  const local = getJobByPaymentRef(db, ref);
  if (!isNetlifyBlobsEnabled()) return local;

  if (local) {
    return await hydrateJobIntoSqlite(db, local.id);
  }

  const mappedId = (await getJobsStore().get(`ref:${ref}`, {
    type: "text",
    consistency: "strong",
  })) as string | null;
  return hydrateJobIntoSqlite(db, mappedId?.trim() || ref);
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
