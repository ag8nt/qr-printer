#!/usr/bin/env node
/**
 * KioskPrint Station Agent for Windows PC and Raspberry Pi / Linux.
 * Connects outbound over HTTPS to /api/station/*, reports detected OS printers,
 * pulls queued PAID print jobs one-by-one in FIFO order, prints silently, and deletes temp files.
 *
 * Usage:
 *   KIOSK_SERVER_URL="https://qr-print-kiosk-eosin.vercel.app" KIOSK_AGENT_SECRET="..." node agent/kiosk-agent.mjs
 */

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SERVER_URL = (
  process.env.KIOSK_SERVER_URL || "https://qr-print-kiosk-eosin.vercel.app"
).replace(/\/+$/, "");
const AGENT_SECRET = (process.env.KIOSK_AGENT_SECRET || "").trim();
const SUMATRA_PATHS = [
  process.env.SUMATRA_PDF_PATH,
  "C:\\Program Files\\SumatraPDF\\SumatraPDF.exe",
  path.join(process.env.LOCALAPPDATA || "", "SumatraPDF", "SumatraPDF.exe"),
].filter(Boolean);
let sumatraPath = null;
const DRY_RUN = process.argv.includes("--dry-run") || process.env.KIOSK_AGENT_DRY_RUN === "1";
const POLL_MS = 5000;

if (!AGENT_SECRET) {
  console.error(
    "[agent] Missing KIOSK_AGENT_SECRET. Open /station on your site to copy your setup command.",
  );
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findSumatra() {
  for (const candidate of SUMATRA_PATHS) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try the next location.
    }
  }
  return null;
}

/** driver is null when nothing on this machine can print; that must never look like a print. */
async function detectPrintersAndDriver() {
  if (DRY_RUN) {
    return { driver: "test", printers: ["Simulated Test Printer"] };
  }

  if (process.platform === "win32") {
    let printers = [];
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-Command", "Get-Printer | Select-Object -ExpandProperty Name"],
        { timeout: 6000 },
      );
      printers = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      printers = [];
    }

    sumatraPath = await findSumatra();
    return { driver: sumatraPath ? "sumatra" : null, printers };
  }

  // Raspberry Pi / Linux / macOS CUPS
  let printers = [];
  let hasLp = false;
  try {
    const { stdout } = await execFileAsync("lpstat", ["-a"], { timeout: 5000 });
    hasLp = true;
    printers = stdout
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/)[0])
      .filter(Boolean);
  } catch {
    printers = [];
  }

  return { driver: hasLp ? "lp" : null, printers };
}

async function printFile({ filePath, printerName, driver, copies, color }) {
  if (DRY_RUN || driver === "test") {
    console.log(
      `[agent] Simulated print: ${copies}x ${color ? "colour" : "B&W"} -> "${printerName || "Test Spooler"}"`,
    );
    await sleep(900);
    return;
  }

  if (!printerName) {
    throw new Error("No printer selected in /station panel.");
  }

  if (driver === "sumatra") {
    const colorFlag = color ? "color" : "monochrome";
    await execFileAsync(
      sumatraPath,
      [
        "-print-to",
        printerName,
        "-print-settings",
        `${copies}x,${colorFlag},fit,paper=A4`,
        "-silent",
        filePath,
      ],
      { timeout: 60_000 },
    );
    return;
  }

  if (driver === "lp") {
    const args = ["-d", printerName, "-n", String(copies)];
    if (!color) {
      args.push("-o", "ColorModel=Gray");
    }
    args.push(filePath);
    await execFileAsync("lp", args, { timeout: 60_000 });
    return;
  }

  throw new Error(`Unsupported driver: ${driver}`);
}

async function authFetch(urlPath, init = {}) {
  return fetch(`${SERVER_URL}${urlPath}`, {
    ...init,
    headers: {
      ...(init.headers || {}),
      Authorization: `Bearer ${AGENT_SECRET}`,
    },
  });
}

/** Retries network errors and 5xx/408/429; returns the last response, or throws if none arrived. */
async function authFetchWithRetry(urlPath, init, attempts) {
  for (let attempt = 1; ; attempt++) {
    let failure;
    try {
      const res = await authFetch(urlPath, { ...init, signal: AbortSignal.timeout(30_000) });
      const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
      if (!retryable || attempt >= attempts) return res;
      failure = `HTTP ${res.status}`;
    } catch (err) {
      if (attempt >= attempts) throw err;
      failure = err instanceof Error ? err.message : String(err);
    }
    const delay = Math.min(30_000, 1000 * 2 ** (attempt - 1));
    console.warn(`[agent] ${urlPath} failed (${failure}); retrying in ${delay / 1000}s...`);
    await sleep(delay);
  }
}

/** Keeps trying for about 10 minutes: only the agent knows whether the paper came out. */
async function reportResult(job, result) {
  const id = job.id.slice(0, 8);
  try {
    const res = await authFetchWithRetry(
      `/api/station/jobs/${job.id}/complete`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(result),
      },
      24,
    );
    if (res.ok) {
      console.log(`[agent] Reported job ${id} as ${result.status}.`);
      return;
    }
    console.error(`[agent] Server rejected the ${result.status} report for ${id} (${res.status}).`);
  } catch (err) {
    console.error(`[agent] Could not report ${id}:`, err instanceof Error ? err.message : err);
  }
  console.error(`[agent] Job ${id} is ${result.status}. Resolve it by hand in /station.`);
}

async function processJob(job, station) {
  const tmpFile = path.join(os.tmpdir(), `kiosk-${job.id}.pdf`);
  console.log(
    `[agent] Printing job ${job.id.slice(0, 8)}: "${job.originalName}" (${job.pages}p x ${job.copies}, ${job.color ? "Colour" : "B&W"})`,
  );

  let result = { status: "DONE" };
  try {
    const pdfRes = await authFetchWithRetry(`/api/station/jobs/${job.id}/pdf`, {}, 5);
    if (!pdfRes.ok) {
      throw new Error(`Failed to fetch PDF (${pdfRes.status})`);
    }
    const bytes = new Uint8Array(await pdfRes.arrayBuffer());
    await fs.writeFile(tmpFile, bytes);

    const { driver } = await detectPrintersAndDriver();
    await printFile({
      filePath: tmpFile,
      printerName: station.activePrinter,
      driver,
      copies: job.copies,
      color: job.color,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Print failed on station.";
    console.error(`[agent] Print failed for ${job.id.slice(0, 8)}:`, message);
    result = { status: "FAILED_REFUND", errorMessage: message };
  } finally {
    await fs.unlink(tmpFile).catch(() => undefined);
  }
  // Outside the try: a failed report must never turn a finished print into a refund.
  await reportResult(job, result);
}

async function main() {
  console.log(`[agent] Starting KioskPrint Station Agent -> ${SERVER_URL}`);
  const initial = await detectPrintersAndDriver();
  console.log(
    `[agent] Detected platform=${process.platform}, driver=${initial.driver}, printers=${JSON.stringify(initial.printers)}`,
  );

  if (!initial.driver) {
    console.error(
      process.platform === "win32"
        ? "[agent] SumatraPDF not found. Install it with: winget install SumatraPDF.SumatraPDF"
        : "[agent] CUPS not found. Install it with: sudo apt install cups",
    );
    console.error("[agent] To simulate printing instead, add --dry-run.");
    process.exit(1);
  }

  let lastPrinterScan = 0;
  let cachedCaps = initial;

  while (true) {
    try {
      const now = Date.now();
      if (now - lastPrinterScan > 15_000) {
        cachedCaps = await detectPrintersAndDriver();
        lastPrinterScan = now;
      }
      if (!cachedCaps.driver) {
        console.error("[agent] Print software is unavailable; not accepting jobs.");
        await sleep(5000);
        continue;
      }

      const pollRes = await authFetch("/api/station/poll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hostname: os.hostname(),
          platform: process.platform,
          agentDriver: cachedCaps.driver,
          availablePrinters: cachedCaps.printers,
        }),
      });

      if (pollRes.status === 401) {
        console.error("[agent] 401 Unauthorized — check KIOSK_AGENT_SECRET.");
        await sleep(5000);
        continue;
      }

      if (!pollRes.ok) {
        console.warn(`[agent] Poll returned ${pollRes.status}; retrying...`);
        await sleep(POLL_MS);
        continue;
      }

      const data = await pollRes.json();
      if (data.job) {
        await processJob(data.job, data.station || {});
        continue; // Immediately check for next FIFO job in queue!
      }
    } catch (err) {
      console.warn(
        "[agent] Network poll error:",
        err instanceof Error ? err.message : String(err),
      );
    }

    await sleep(POLL_MS);
  }
}

void main();
