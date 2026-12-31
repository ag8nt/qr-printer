import { NextResponse } from "next/server";

/** Cloud storage could not be read or written, even after retries. Callers must not guess. */
export class StorageUnavailableError extends Error {
  constructor(operation: string, cause?: unknown) {
    super(`Storage unavailable during ${operation}.`, { cause });
    this.name = "StorageUnavailableError";
  }
}

const RETRY_DELAYS_MS = [150, 500];

export async function withStorageRetry<T>(
  operation: string,
  run: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (attempt >= RETRY_DELAYS_MS.length) {
        console.error(`[kiosk-storage] ${operation} failed after retries:`, err);
        throw new StorageUnavailableError(operation, err);
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
    }
  }
}

/** Turns a storage outage into a retryable 503 instead of acting on stale or default data. */
export function withStorageGuard<Args extends unknown[]>(
  handler: (...args: Args) => Promise<Response>,
): (...args: Args) => Promise<Response> {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (err) {
      if (!(err instanceof StorageUnavailableError)) throw err;
      return NextResponse.json(
        { error: "Kiosk storage is temporarily unavailable. Please try again.", retryable: true },
        { status: 503, headers: { "Retry-After": "2", "Cache-Control": "no-store" } },
      );
    }
  };
}
