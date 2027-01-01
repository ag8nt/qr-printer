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
const HEARTBEAT_MS = 8000;
const FLIP_WAIT_MS = 3 * 60_000;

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

const LINUX_ENV = { ...process.env, LC_ALL: "C" };

/** Any printer on USB right now? Unknown counts as yes, so an odd system can still print. */
async function linuxUsbPrinterPresent() {
  const root = "/sys/bus/usb/devices";
  try {
    for (const entry of await fs.readdir(root)) {
      const cls = await fs.readFile(`${root}/${entry}/bInterfaceClass`, "utf8").catch(() => "");
      if (cls.trim() === "07") return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Lists only real printers that are connected now, so students are never charged for a print
 * that cannot come out. driver is null when nothing on this machine can print.
 */
async function detectPrintersAndDriver() {
  if (DRY_RUN) {
    return { driver: "test", printers: ["Simulated Test Printer"] };
  }

  if (process.platform === "win32") {
    let printers = [];
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "Get-CimInstance Win32_Printer | Where-Object { -not $_.WorkOffline } | ForEach-Object { $_.Name }",
        ],
        { timeout: 15_000 },
      );
      printers = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((name) => name && !/onenote|print to pdf|xps|fax/i.test(name));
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
    const { stdout } = await execFileAsync("lpstat", ["-v"], { timeout: 5000, env: LINUX_ENV });
    hasLp = true;
    const usbPresent = await linuxUsbPrinterPresent();
    printers = [...stdout.matchAll(/^device for (.+?): (\S+)/gm)]
      .filter(([, , uri]) => usbPresent || !uri.startsWith("usb:"))
      .map(([, name]) => name);
  } catch (err) {
    // lpstat also fails when CUPS is installed but has no printers yet.
    hasLp = err?.code !== "ENOENT";
  }

  return { driver: hasLp ? "lp" : null, printers };
}

async function windowsPrintJobIds(printerName) {
  const { stdout } = await execFileAsync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "Get-PrintJob -PrinterName $env:KIOSK_PRINTER -ErrorAction Stop | ForEach-Object { $_.Id }",
    ],
    { timeout: 15_000, env: { ...process.env, KIOSK_PRINTER: printerName } },
  );
  return stdout.split(/\s+/).filter(Boolean);
}

/** SumatraPDF returns once Windows has the job; wait until the printer has taken all of it. */
async function waitForWindowsPrint(printerName, earlierIds, sheets) {
  const deadline = Date.now() + 5 * 60_000 + sheets * 20_000;
  const warnAt = Date.now() + 60_000 + sheets * 15_000;
  let warned = false;
  for (;;) {
    let pending;
    try {
      pending = (await windowsPrintJobIds(printerName)).filter((id) => !earlierIds.includes(id));
    } catch {
      console.warn("[agent] Could not read the Windows print queue; assuming the job printed.");
      return;
    }
    if (pending.length === 0) return;
    if (!warned && Date.now() > warnAt) {
      warned = true;
      console.warn("[agent] Still printing. Check the printer for paper, ink, or a jam.");
    }
    if (Date.now() > deadline) {
      // Cancel it, so a refunded job does not print later when paper is added.
      for (const id of pending) {
        await execFileAsync(
          "powershell.exe",
          ["-NoProfile", "-Command", `Remove-PrintJob -PrinterName $env:KIOSK_PRINTER -ID ${Number(id)}`],
          { timeout: 15_000, env: { ...process.env, KIOSK_PRINTER: printerName } },
        ).catch(() => undefined);
      }
      throw new Error("The printer did not finish. Check paper, ink, or a jam.");
    }
    await sleep(2000);
  }
}

/** lp returns once CUPS has the job; wait until the printer has taken all of it. */
async function waitForCupsPrint(printerName, requestId, sheets) {
  const deadline = Date.now() + 5 * 60_000 + sheets * 20_000;
  const list = async (which, ...extra) => {
    const { stdout } = await execFileAsync(
      "lpstat",
      [...extra, "-W", which, "-o", printerName],
      { timeout: 15_000, env: LINUX_ENV },
    );
    return stdout;
  };
  const isListed = (text) => text.split("\n").some((line) => line.split(/\s+/)[0] === requestId);

  for (;;) {
    let pending = true;
    try {
      pending = isListed(await list("not-completed"));
    } catch {
      // CUPS is briefly unavailable: keep waiting until the deadline.
    }
    if (!pending) break;
    if (Date.now() > deadline) {
      // Cancel it, so a refunded job does not print later when paper is added.
      await execFileAsync("cancel", [requestId], { timeout: 15_000 }).catch(() => undefined);
      throw new Error("The printer did not finish. Check paper, ink, or a jam.");
    }
    await sleep(2000);
  }

  // Each job starts at column 0; its details follow on indented lines.
  const history = await list("completed", "-l").catch(() => "");
  const details = history.split(/\n(?=\S)/).find(isListed) ?? "";
  if (/aborted|cancell?ed/i.test(details)) {
    throw new Error("The printer rejected the job.");
  }
}

/** side is "odd" or "even" to print only the fronts or backs; leave it out for every page. */
async function printFile({ filePath, printerName, driver, copies, color, pages, side }) {
  if (DRY_RUN || driver === "test") {
    console.log(
      `[agent] Simulated print: ${copies}x ${color ? "colour" : "B&W"}${side ? ` (${side} pages)` : ""} -> "${printerName || "Test Spooler"}"`,
    );
    await sleep(900);
    return;
  }

  if (!printerName) {
    throw new Error("No printer selected in /station panel.");
  }

  if (driver === "sumatra") {
    const colorFlag = color ? "color" : "monochrome";
    const earlierIds = await windowsPrintJobIds(printerName).catch(() => []);
    await execFileAsync(
      sumatraPath,
      [
        "-print-to",
        printerName,
        "-print-settings",
        `${copies}x,${colorFlag},fit,paper=A4${side ? `,${side}` : ""}`,
        "-silent",
        filePath,
      ],
      { timeout: 60_000 },
    );
    await waitForWindowsPrint(printerName, earlierIds, pages * copies);
    return;
  }

  if (driver === "lp") {
    const args = ["-d", printerName, "-n", String(copies)];
    args.push("-o", "media=A4", "-o", "fit-to-page");
    if (!color) {
      // Drivers name this differently (Epson uses Ink) and ignore names they do not know.
      args.push("-o", "Ink=MONO", "-o", "ColorModel=Gray");
    }
    if (side) args.push("-o", `page-set=${side}`);
    args.push(filePath);
    const { stdout } = await execFileAsync("lp", args, { timeout: 60_000, env: LINUX_ENV });
    const requestId = stdout.match(/request id is (\S+)/)?.[1];
    if (requestId) await waitForCupsPrint(printerName, requestId, pages * copies);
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

/**
 * The Epson L3250 cannot turn paper over, so the student does it and taps a button on their phone.
 * If nobody taps, print anyway: unturned paper only means the backs come out on fresh sheets.
 */
async function waitForFlip(job) {
  const report = async (flip) => {
    const res = await authFetch("/api/station/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ busyJobId: job.id, flip }),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok && (await res.json()).flipped === true;
  };
  console.log("[agent] Fronts printed. Waiting for the paper to be turned over...");
  const deadline = Date.now() + FLIP_WAIT_MS;
  while (Date.now() < deadline) {
    if (await report("waiting").catch(() => false)) return;
    await sleep(3000);
  }
  console.warn("[agent] Nobody confirmed turning the paper over. Printing the backs anyway.");
  await report("done").catch(() => false);
}

async function processJob(job, station) {
  const tmpFile = path.join(os.tmpdir(), `kiosk-${job.id}.pdf`);
  console.log(
    `[agent] Printing job ${job.id.slice(0, 8)}: "${job.originalName}" (${job.pages}p x ${job.copies}, ${job.color ? "Colour" : "B&W"})`,
  );

  // Without this the kiosk would look offline to other students during a long print.
  let heartbeat = Promise.resolve();
  const heartbeatTimer = setInterval(() => {
    heartbeat = authFetch("/api/station/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ busyJobId: job.id }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }, HEARTBEAT_MS);

  let result = { status: "DONE" };
  try {
    const pdfRes = await authFetchWithRetry(`/api/station/jobs/${job.id}/pdf`, {}, 5);
    if (!pdfRes.ok) {
      throw new Error(`Failed to fetch PDF (${pdfRes.status})`);
    }
    const bytes = new Uint8Array(await pdfRes.arrayBuffer());
    await fs.writeFile(tmpFile, bytes);

    const { driver } = await detectPrintersAndDriver();
    const print = (side) =>
      printFile({
        filePath: tmpFile,
        printerName: station.activePrinter,
        driver,
        copies: job.copies,
        color: job.color,
        pages: job.pages,
        side,
      });
    if (job.duplex) {
      await print("odd");
      await waitForFlip(job);
      await print("even");
    } else {
      await print();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "Print failed on station.";
    console.error(`[agent] Print failed for ${job.id.slice(0, 8)}:`, message);
    result = { status: "FAILED_REFUND", errorMessage: message };
  } finally {
    clearInterval(heartbeatTimer);
    await heartbeat;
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

  let printerReady = true;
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

      // Not polling takes the kiosk offline within 20 seconds, which stops new payments.
      if (cachedCaps.printers.length === 0) {
        if (printerReady) {
          console.error("[agent] No printer connected. The kiosk is paused. Check power and USB.");
        }
        printerReady = false;
        await sleep(POLL_MS);
        continue;
      }
      if (!printerReady) console.log(`[agent] Printer connected: ${cachedCaps.printers[0]}`);
      printerReady = true;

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
