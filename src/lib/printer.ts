import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { getConfig, type KioskConfig } from "./config";
import { getDb, getJobById, transitionJobPrintState, type PrintJob } from "./db";
import { applyPrintOptions, safeDeleteFile } from "./files";

const execFileAsync = promisify(execFile);

export interface PrinterHealth {
  online: boolean;
  driver: string;
  printerName: string;
  reason?: string;
}

export async function checkPrinterHealth(
  config: KioskConfig = getConfig(),
): Promise<PrinterHealth> {
  if (config.printerDriver === "test") {
    return {
      online: true,
      driver: "test",
      printerName: config.printerName,
    };
  }

  if (config.printerDriver === "sumatra") {
    try {
      await fs.access(config.sumatraPdfPath);
      return {
        online: true,
        driver: "sumatra",
        printerName: config.printerName,
      };
    } catch {
      return {
        online: false,
        driver: "sumatra",
        printerName: config.printerName,
        reason: `SumatraPDF.exe not found at ${config.sumatraPdfPath}`,
      };
    }
  }

  // Linux CUPS (lpstat)
  try {
    await execFileAsync("lpstat", ["-p", config.printerName], { timeout: 4000 });
    return { online: true, driver: "lp", printerName: config.printerName };
  } catch {
    return {
      online: false,
      driver: "lp",
      printerName: config.printerName,
      reason: `CUPS printer "${config.printerName}" is unavailable.`,
    };
  }
}

export type PrintExecutor = (job: PrintJob, config: KioskConfig) => Promise<void>;

export const defaultPrintExecutor: PrintExecutor = async (job, config) => {
  if (!job.file_path) {
    throw new Error("Print file is missing.");
  }

  if (config.printerDriver === "test") {
    // shortcut: test-mode spool simulates hardware print latency without physical ink.
    await new Promise((resolve) => setTimeout(resolve, 900));
    await fs.mkdir(config.dataDir, { recursive: true });
    const logLine = JSON.stringify({
      jobId: job.id,
      pages: job.pages,
      copies: job.copies,
      color: job.color === 1,
      printer: config.printerName,
      printedAt: new Date().toISOString(),
    });
    await fs.appendFile(path.join(config.dataDir, "print-log.jsonl"), `${logLine}\n`, "utf8");
    return;
  }

  await fs.writeFile(
    job.file_path,
    await applyPrintOptions(await fs.readFile(job.file_path), {
      scalePercent: job.scale_percent,
      duplex: false,
    }),
  );

  if (config.printerDriver === "sumatra") {
    const colorSetting = job.color === 1 ? "color" : "monochrome";
    await execFileAsync(
      config.sumatraPdfPath,
      [
        "-print-to",
        config.printerName,
        "-print-settings",
        `${job.copies}x,${colorSetting}`,
        "-silent",
        job.file_path,
      ],
      { timeout: 60_000 },
    );
    return;
  }

  await execFileAsync(
    "lp",
    ["-d", config.printerName, "-n", String(job.copies), job.file_path],
    { timeout: 60_000 },
  );
};

const globalForPrinter = globalThis as typeof globalThis & {
  __printQueue?: Promise<void>;
};

export async function runPrintJob(
  jobId: string,
  deps?: {
    db?: DatabaseSync;
    config?: KioskConfig;
    executor?: PrintExecutor;
  },
): Promise<void> {
  const db = deps?.db ?? getDb();
  const config = deps?.config ?? getConfig();
  const executor = deps?.executor ?? defaultPrintExecutor;

  const job = getJobById(db, jobId);
  if (!job || job.state !== "PAID") return;

  const movedToPrinting = transitionJobPrintState(db, jobId, "PAID", "PRINTING");
  if (!movedToPrinting) return;

  const currentJob = getJobById(db, jobId);
  if (!currentJob) return;

  let printError: string | null = null;
  try {
    await executor(currentJob, config);
  } catch (err) {
    printError = err instanceof Error ? err.message : "Printer command failed.";
  } finally {
    await safeDeleteFile(currentJob.file_path);
  }

  if (printError) {
    transitionJobPrintState(db, jobId, "PRINTING", "FAILED_REFUND", {
      clearFilePath: true,
      errorMessage: `Printer error: ${printError}. Contact kiosk desk for manual refund.`,
    });
  } else {
    transitionJobPrintState(db, jobId, "PRINTING", "DONE", {
      clearFilePath: true,
      errorMessage: null,
    });
  }
}

export function enqueuePrintJob(
  jobId: string,
  deps?: {
    db?: DatabaseSync;
    config?: KioskConfig;
    executor?: PrintExecutor;
  },
): Promise<void> {
  const previous = globalForPrinter.__printQueue ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => runPrintJob(jobId, deps));

  globalForPrinter.__printQueue = next;
  return next;
}
