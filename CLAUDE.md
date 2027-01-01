# CLAUDE.md — KioskPrint Handoff & Engineering Guide

This file is automatically read by Claude Code when working in `D:\Clude Agent\qr-print-kiosk`.

## Project Overview

**KioskPrint** is a phone-first, self-service QR print kiosk built with **Next.js 16.5.0** (App Router, Turbopack, TypeScript), Tailwind CSS v4, Motion, `pdf-lib`, `pdfjs-dist`, and Razorpay Standard Checkout.

- **Primary Live URL (Vercel):** `https://qr-print-kiosk-eosin.vercel.app`
- **Station Access Panel (Vercel):** `https://qr-print-kiosk-eosin.vercel.app/station` (PIN stored in `KIOSK_STATION_PIN`)
- **Vercel Project:** `blistr/qr-print-kiosk` (`prj_esYkQfd9zKCbr3xqerLWWbGeIdiP`, linked in `.vercel/project.json`)
- **Vercel Blob Store:** `kiosk-print-store` (`store_HWfRvlo13ULdlJgg`, region `iad1`, `--access private`)
- **Secondary Live URL (Netlify):** `https://qr-printer-tmk6.netlify.app` (site `qr-printer-tmk6`, separate Netlify Blobs stores `kiosk-jobs-v1` & `kiosk-station-v1`)
- **GitHub Remote (`origin`):** `https://github.com/ag8nt/qr-printer.git`

## Database & Storage Architecture

Storage switches automatically by runtime. On Vercel, **Upstash Redis** (`src/lib/redis-store.ts`, `KV_REST_API_URL` + `KV_REST_API_TOKEN`) is used when configured, with the same keys as below plus expiry times. Vercel Blob is only the fallback: agent polling exhausts its Hobby quota (2,000 advanced operations a month) and the store gets suspended. Keep polling cheap; Upstash's free plan allows 500K commands a month.

1. **Vercel (Production / Preview):**
   - Persistent source of truth: **Vercel Private Blob** (`@vercel/blob`, `access: "private"`, `useCache: false`, `allowOverwrite: true`) via `CloudBlobStore` in `src/lib/netlify-blobs-sync.ts`.
   - Path mapping (`toVercelBlobPath` replaces `:` with `-` for safe pathnames while preserving lexicographical FIFO sort order):
     - `kiosk-jobs-v1/job-<id>` — job JSON state
     - `kiosk-jobs-v1/ref-<providerRef>` — Razorpay `order_id` -> `job.id` index
     - `kiosk-jobs-v1/pdf-<id>` — temporary uploaded PDF bytes (deleted immediately on completion or expiry)
     - `kiosk-station-v1/station-default` — `/station` agent heartbeat, detected printers, active lease, recent jobs
     - `kiosk-station-v1/station-settings` — operator choices (driver mode, printer); separate so agent polls cannot overwrite them
     - `kiosk-station-v1/auth/<client>_<ts>_<uuid>` — PIN attempts (5 per client per 15 min)
     - `kiosk-station-v1/queue/<paidAt>_<id>` — FIFO queue entries for physical printing
   - Per-container SQLite cache: `/tmp/kiosk-data/kiosk.db` (`node:sqlite`). Every read refreshes from cloud Blob via `hydrateJobIntoSqlite` + `shouldPreferRemoteJob` so warm Lambda containers never serve stale rows.
2. **Netlify:**
   - Persistent source of truth: **Netlify Blobs** (`@netlify/blobs`, `consistency: "strong"`, 4s `AbortSignal.timeout`) + `/tmp/kiosk-data/kiosk.db`.
3. **Local Dev & Tests (`npm run dev` / `npm test`):**
   - Built-in `node:sqlite` at `.kiosk-data/kiosk.db`, temp uploads in `.kiosk-data/uploads/`, local station state in `.kiosk-data/station-state.json`.
   - `isVercelBlobEnabled()` requires BOTH `VERCEL=1` (or `VERCEL_ENV`) AND `BLOB_READ_WRITE_TOKEN`, so local dev/tests never touch cloud Blob storage even when `.env.local` has `BLOB_READ_WRITE_TOKEN`.

## Key Files Map

- `src/lib/config.ts` — Environment config, `isServerlessRuntime()` (Vercel/Netlify/Lambda), 4 MB serverless upload cap.
- `src/lib/db.ts` — SQLite `jobs` table schema, CRUD, `upsertJobRecord`.
- `src/lib/netlify-blobs-sync.ts` — Unified `CloudBlobStore` adapter (Vercel Private Blob + Netlify Blobs), `hydrateJobIntoSqlite`, `hydrateJobByRefIntoSqlite`, `shouldPreferRemoteJob`, PDF read/write/delete.
- `src/lib/storage-errors.ts` — `StorageUnavailableError`, retries, and `withStorageGuard` (route wrapper returning a retryable 503).
- `src/lib/pin-rate-limit.ts` — Station PIN attempt limit.
- `src/lib/expiry.ts` — `sweepExpiredJobs` (checks cloud Blob before expiring/deleting so stale containers never drop a paid job's PDF).
- `src/lib/files.ts` `applyPrintOptions` — applies the student's size (25-200%) and pads odd page counts when the agent downloads the PDF; the stored upload is never changed.
- **Front & back** (`src/lib/print-options.ts`, 3+ pages): the L3250 has no automatic duplex. The agent prints odd pages, sets `flip_state` 1, waits up to 3 minutes for the student's tap (`/api/jobs/[id]/flip`), then prints even pages.
- `src/lib/station-auth.ts` — Timing-safe PIN verification, HMAC-SHA256 `HttpOnly` session cookie (`kiosk_station_session`), agent Bearer token verification.
- `src/lib/station-store.ts` — Station state, 20s heartbeat online check, strict FIFO remote queue (`enqueueRemoteQueueJob`, `getQueuedPrintJobs`, `claimNextPrintJob` with 90s lease lock, `completeRemotePrintJob`, `operateQueuedJob`).
- `src/lib/payment-processor.ts` — Payment state machine (`AWAITING_PAYMENT` -> `PAID`), amount verification, idempotency, optional `skipLocalExecution` for remote station queue.
- `src/app/api/create-order/route.ts` & `src/app/api/verify-payment/route.ts` — Razorpay Standard Checkout order creation & HMAC-SHA256 signature verification. **Important:** after a confirmed payment call `persistPaidJob`, which saves the job *before* queueing it and is safe to repeat.
- `src/app/api/station/**` — Station auth (`auth`), dashboard state/settings (`state`), agent polling (`poll`), PDF download (`jobs/[id]/pdf`), completion (`jobs/[id]/complete`), and operator actions (`jobs/[id]/action`).
- `src/components/kiosk-app.tsx` — 6-step mobile UI (ElevenLabs aesthetic, `QuantityRuler`, PDF/image preview via `public/pdf.worker.min.mjs`, live `queuePosition`).
- `src/components/station-panel.tsx` & `src/app/station/page.tsx` — PIN-protected operator dashboard (`test` vs `remote` mode, printer picker, queue controls, agent command reveal/copy).
- `agent/kiosk-agent.mjs` — Zero-dependency Node.js bridge for Windows PC (`Get-Printer` + `SumatraPDF.exe`) or Raspberry Pi / Linux (CUPS `lpstat` + `lp`). Supports `--dry-run`. Stops polling (kiosk goes offline) when no real printer is connected. `agent/setup-pi.sh` installs it on a Raspberry Pi as the `kiosk-agent` service.

## Critical Rules & Invariants

1. **Secrets:** Never hardcode, log, commit, or expose in client bundles: `RAZORPAY_KEY_SECRET`, `KIOSK_AGENT_SECRET`, `KIOSK_STATION_PIN`, `BLOB_READ_WRITE_TOKEN`, `VERCEL_OIDC_TOKEN`. Keep `.env*` gitignored.
2. **Serverless consistency:** Always read/mutate jobs through `hydrateJobIntoSqlite` / `hydrateJobByRefIntoSqlite`, sync updated jobs to Blob (`syncJobToNetlifyBlobs`), and sync `PAID` state before enqueuing into `queue/`.
3. **Storage failures:** Never swallow a cloud read/write error or substitute defaults for paid jobs. Let `StorageUnavailableError` reach `withStorageGuard`, and use `isRemoteStation` (throws) rather than `getEffectivePrinterHealth` (display only) after payment.
4. **Privacy:** Always delete uploaded PDFs (disk + cloud Blob) immediately after printing or expiration.
5. **Test fixtures:** The GitHub repo is public. Never put a real PIN or key in tests.
6. **Windows PowerShell 5.1:** This machine uses Windows PowerShell 5.1 (avoid bash `&&` chaining; use `;` and `$LASTEXITCODE`).

## Common Commands

```powershell
# Typecheck, unit tests (42 tests), lint, and production build
npx tsc --noEmit
npm test
npm run lint
npm run build

# Deploy to Vercel production (already linked in .vercel/)
npx --yes vercel deploy --prod --yes

# Run local dev server
npm run dev

# Run Windows station printer bridge (set KIOSK_SERVER_URL & KIOSK_AGENT_SECRET from /station first)
node agent/kiosk-agent.mjs
```

## Notes

- Pre-existing lint output has 0 errors and 2 benign `react-hooks/exhaustive-deps` warnings in `src/components/kokonutui/wheel-picker.tsx`.
- Keep the Next.js managed block in `AGENTS.md` intact (Next.js re-adds it on `next dev`).
