import os from "node:os";
import path from "node:path";

export type PrinterDriver = "test" | "sumatra" | "lp" | "remote";
export type PaymentProviderName = "mock" | "noxpay" | "youpi" | "razorpay";

export interface KioskConfig {
  demoMode: boolean;
  paymentProvider: PaymentProviderName;
  pricingBwPaise: number;
  pricingColorPaise: number;
  maxFileBytes: number;
  maxPages: number;
  maxCopies: number;
  jobTtlMs: number;
  upiPayeeVpa: string;
  upiPayeeName: string;
  razorpayKeyId: string;
  razorpayKeySecret: string;
  razorpayWebhookSecret: string;
  noxpayUrl: string;
  noxpayClientId: string;
  noxpayClientSecret: string;
  noxpayWebhookSecret: string;
  youpiApiUrl: string;
  youpiMerchantId: string;
  youpiMerchantKey: string;
  youpiWebhookSecret: string;
  youpiRequireReconciled: boolean;
  printerDriver: PrinterDriver;
  printerName: string;
  sumatraPdfPath: string;
  stationPin: string;
  agentSecret: string;
  dataDir: string;
  uploadDir: string;
  dbPath: string;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function isServerlessRuntime(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(
    env.VERCEL ||
      env.VERCEL_ENV ||
      env.NETLIFY ||
      env.AWS_LAMBDA_FUNCTION_NAME ||
      env.LAMBDA_TASK_ROOT,
  );
}

export function getConfig(
  env: Record<string, string | undefined> = process.env,
): KioskConfig {
  const serverless = isServerlessRuntime(env);
  const demoMode = env.DEMO_MODE === "true";
  const requestedProvider = (
    env.PAYMENT_PROVIDER ?? (demoMode ? "mock" : "razorpay")
  ).toLowerCase();
  const paymentProvider: PaymentProviderName =
    requestedProvider === "mock" && demoMode
      ? "mock"
      : requestedProvider === "noxpay"
        ? "noxpay"
        : requestedProvider === "youpi"
          ? "youpi"
          : "razorpay";

  const requestedDriver = (env.PRINTER_DRIVER ?? "test").toLowerCase();
  const printerDriver: PrinterDriver =
    requestedDriver === "sumatra" ||
    requestedDriver === "lp" ||
    requestedDriver === "remote"
      ? requestedDriver
      : "test";

  const defaultDataDir = serverless
    ? path.join(/*turbopackIgnore: true*/ os.tmpdir(), "kiosk-data")
    : path.join(/*turbopackIgnore: true*/ process.cwd(), ".kiosk-data");
  const dataDir = path.resolve(
    /*turbopackIgnore: true*/ env.KIOSK_DATA_DIR || defaultDataDir,
  );

  return {
    demoMode,
    paymentProvider,
    pricingBwPaise: parsePositiveInt(env.PRICING_BW_PAISE, 200),
    pricingColorPaise: parsePositiveInt(env.PRICING_COLOR_PAISE, 1000),
    maxFileBytes: parsePositiveInt(
      env.MAX_FILE_BYTES,
      serverless ? 4 * 1024 * 1024 : 20 * 1024 * 1024,
    ),
    maxPages: parsePositiveInt(env.MAX_PAGES, 50),
    maxCopies: parsePositiveInt(env.MAX_COPIES, 25),
    jobTtlMs: parsePositiveInt(env.JOB_TTL_MS, 10 * 60 * 1000),
    upiPayeeVpa: env.UPI_PAYEE_VPA || "kiosk@upi",
    upiPayeeName: env.UPI_PAYEE_NAME || "Campus Print Kiosk",
    razorpayKeyId: (env.RAZORPAY_KEY_ID || "").trim(),
    razorpayKeySecret: (env.RAZORPAY_KEY_SECRET || "").trim(),
    razorpayWebhookSecret: (env.RAZORPAY_WEBHOOK_SECRET || "").trim(),
    noxpayUrl: (env.NOXPAY_URL || "").replace(/\/+$/, ""),
    noxpayClientId: env.NOXPAY_CLIENT_ID || "",
    noxpayClientSecret: env.NOXPAY_CLIENT_SECRET || "",
    noxpayWebhookSecret: env.NOXPAY_WEBHOOK_SECRET || "",
    youpiApiUrl: (env.YOUPI_API_URL || "http://127.0.0.1:6100").replace(/\/+$/, ""),
    youpiMerchantId: env.YOUPI_MERCHANT_ID || "",
    youpiMerchantKey: env.YOUPI_MERCHANT_KEY || "",
    youpiWebhookSecret: env.YOUPI_WEBHOOK_SECRET || "",
    youpiRequireReconciled: env.YOUPI_REQUIRE_RECONCILED === "true",
    printerDriver,
    printerName: env.PRINTER_NAME || "Microsoft Print to PDF",
    sumatraPdfPath: env.SUMATRA_PDF_PATH || "C:\\Program Files\\SumatraPDF\\SumatraPDF.exe",
    stationPin: env.KIOSK_STATION_PIN || "",
    agentSecret: env.KIOSK_AGENT_SECRET || "",
    dataDir,
    uploadDir: path.join(dataDir, "uploads"),
    dbPath: env.KIOSK_DB_PATH || path.join(dataDir, "kiosk.db"),
  };
}
