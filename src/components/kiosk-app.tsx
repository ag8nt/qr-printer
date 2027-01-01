"use client";

import {
  AlertCircle,
  Check,
  ChevronDown,
  Copy,
  FileText,
  ImageIcon,
  Minus,
  Plus,
  Printer,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Upload,
  X,
} from "lucide-react";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import Script from "next/script";
import QRCode from "qrcode";
import {
  type ChangeEvent,
  type DragEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import AILoadingState, { type AgentStep } from "@/components/kokonutui/ai-loading";
import ReceiptPrinter from "@/components/kokonutui/receipt-printer";
import SlideToConfirm from "@/components/kokonutui/slide-to-confirm";
import FilePreview from "@/components/file-preview";
import QuantityRuler from "@/components/quantity-ruler";
import StudioOrb from "@/components/studio-orb";
import type { JobState, PublicJobView } from "@/lib/db";
import { canPrintFrontAndBack } from "@/lib/print-options";

type Step = 1 | 2 | 3 | 4 | 5 | 6;

interface RazorpaySuccessResponse {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
}

interface RazorpayInstance {
  open: () => void;
  on: (
    event: "payment.failed",
    cb: (resp: { error?: { description?: string } }) => void,
  ) => void;
}

interface RazorpayOptions {
  key: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  order_id: string;
  theme?: { color?: string };
  modal?: { ondismiss?: () => void };
  handler: (response: RazorpaySuccessResponse) => void | Promise<void>;
}

declare global {
  interface Window {
    Razorpay?: new (options: RazorpayOptions) => RazorpayInstance;
  }
}

interface HealthPayload {
  demoMode: boolean;
  provider: string;
  razorpayKeyId?: string;
  pricingBwPaise: number;
  pricingColorPaise: number;
  maxFileBytes: number;
  maxPages: number;
  maxCopies: number;
  jobTtlMs: number;
  upiPayeeVpa: string;
  upiPayeeName: string;
  printer: {
    online: boolean;
    driver: string;
    printerName: string;
    reason?: string;
  };
  queue?: { jobs: number; waitSeconds: number };
}

interface QueueStatus {
  position: number;
  etaSeconds: number;
}

function formatWait(seconds: number): string {
  if (seconds < 60) return "Less than 1 min";
  return `About ${Math.ceil(seconds / 60)} min`;
}

/** Shows a paid student their place in line and roughly how long is left. */
function QueueCard({ queue, printing }: { queue: QueueStatus; printing: boolean }) {
  const ahead = queue.position - 1;
  return (
    <div className="el-card p-5" role="status" aria-live="polite">
      <div className="flex items-end justify-between gap-4">
        <div>
          <p className="text-xs text-zinc-500">Your number in line</p>
          <p className="el-figure text-5xl">{queue.position}</p>
        </div>
        <div className="text-right">
          <p className="text-xs text-zinc-500">Estimated time</p>
          <p className="num text-lg font-semibold text-zinc-950">{formatWait(queue.etaSeconds)}</p>
        </div>
      </div>
      <p className="mt-3 border-t border-zinc-200 pt-3 text-sm text-zinc-600">
        {printing
          ? "Your pages are printing now."
          : ahead === 0
            ? "You're next. Please stay near the printer."
            : `${ahead} ${ahead === 1 ? "person is" : "people are"} ahead of you. Your place is saved.`}
      </p>
    </div>
  );
}

const DEFAULT_HEALTH: HealthPayload = {
  demoMode: true,
  provider: "mock",
  pricingBwPaise: 200,
  pricingColorPaise: 1000,
  maxFileBytes: 20 * 1024 * 1024,
  maxPages: 50,
  maxCopies: 25,
  jobTtlMs: 600_000,
  upiPayeeVpa: "kiosk@upi",
  upiPayeeName: "KioskPrint",
  printer: {
    online: true,
    driver: "test",
    printerName: "Microsoft Print to PDF",
  },
};

const EASE_OUT = [0.22, 1, 0.36, 1] as const;

function formatRupees(paise: number): string {
  return `₹${(paise / 100).toFixed(2)}`;
}

function formatCountdown(expiresAtIso: string, nowMs: number): string {
  const diff = Math.max(0, new Date(expiresAtIso).getTime() - nowMs);
  const totalSec = Math.floor(diff / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function ExpiryCountdown({ expiresAt }: { expiresAt: string }) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  return (
    <span className="num shrink-0 rounded-full border border-zinc-200 bg-zinc-100 px-3 py-1 text-xs font-medium text-zinc-800">
      {formatCountdown(expiresAt, nowMs)}
    </span>
  );
}

function buildStatusSteps(
  job: PublicJobView | null,
  queuePosition: number | null,
): AgentStep[] {
  const state: JobState | undefined = job?.state;
  const paidDone =
    state === "PAID" ||
    state === "PRINTING" ||
    state === "DONE" ||
    state === "FAILED_REFUND";
  const printDone = state === "DONE";
  const printError = state === "FAILED_REFUND";
  const printingNow = state === "PAID" || state === "PRINTING";

  const printLabel = printError
    ? "Printer error flagged for refund"
    : printDone
      ? `Printed ${job?.pages ?? 0} × ${job?.copies ?? 1} ${job?.color ? "colour" : "B&W"}`
      : state === "PAID" && queuePosition && queuePosition > 1
        ? `Queued for printer (#${queuePosition} in line)`
        : "Sending document to printer";

  const printDetail =
    state === "PRINTING"
      ? ["Spooling PDF to active printer"]
      : state === "PAID"
        ? [
            queuePosition && queuePosition > 1
              ? `Waiting behind ${queuePosition - 1} ${queuePosition - 1 === 1 ? "job" : "jobs"}`
              : "Next up in print queue",
          ]
        : undefined;

  return [
    {
      id: "payment",
      label: "Payment verified on server",
      status: paidDone ? "done" : state === "EXPIRED" ? "error" : "running",
      detail: paidDone
        ? [`Amount ${formatRupees(job?.amountPaise ?? 0)} confirmed`]
        : undefined,
    },
    {
      id: "print",
      label: printLabel,
      status: printError
        ? "error"
        : printDone
          ? "done"
          : printingNow
            ? "running"
            : "pending",
      detail: printDetail,
    },
    {
      id: "cleanup",
      label: "Uploaded file deleted",
      status: job?.fileDeleted ? "done" : "pending",
      detail: job?.fileDeleted ? ["Document removed from server"] : undefined,
    },
  ];
}

/** The customer has already paid, so outages are retried; throws if none succeed. */
async function postWithRetry(url: string, body: unknown): Promise<Response> {
  for (const delayMs of [1000, 2000, 4000, 8000, 0]) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.status < 500) return res;
    } catch {
      // Network drop: retry below.
    }
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error("Server unreachable");
}

export default function KioskApp() {
  const [step, setStep] = useState<Step>(1);
  const [health, setHealth] = useState<HealthPayload>(DEFAULT_HEALTH);
  const [job, setJob] = useState<PublicJobView | null>(null);
  const [copies, setCopies] = useState<number>(1);
  const [color, setColor] = useState<boolean>(false);
  const [duplex, setDuplex] = useState<boolean>(false);
  const [scalePercent, setScalePercent] = useState<number>(100);

  const [busy, setBusy] = useState<boolean>(false);
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<boolean>(false);
  const [showQrFallback, setShowQrFallback] = useState<boolean>(true);
  const [qrState, setQrState] = useState<{ payload: string; url: string } | null>(null);
  const [copiedVpa, setCopiedVpa] = useState<boolean>(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [showOptionsPreview, setShowOptionsPreview] = useState<boolean>(false);
  const [queue, setQueue] = useState<QueueStatus | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadHealth = useCallback(async () => {
    try {
      const res = await fetch("/api/health", { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as HealthPayload;
        setHealth(data);
      }
    } catch {
      // Keep last known health snapshot when offline momentarily.
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetch("/api/health", { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<HealthPayload>) : null))
      .then((data) => {
        if (active && data) setHealth(data);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const activeQrPayload = job?.qrPayload || job?.upiLink || null;
  const qrDataUrl =
    activeQrPayload && qrState?.payload === activeQrPayload ? qrState.url : null;

  // Generate local QR code fallback image when payment link arrives
  useEffect(() => {
    if (!activeQrPayload) return;
    let cancelled = false;
    QRCode.toDataURL(activeQrPayload, {
      width: 240,
      margin: 2,
      color: { dark: "#0a0a0d", light: "#ffffff" },
    })
      .then((url) => {
        if (!cancelled) setQrState({ payload: activeQrPayload, url });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activeQrPayload]);

  // Poll server job status during payment and printing
  useEffect(() => {
    if (!job?.id) return;
    const shouldPoll =
      job.state === "AWAITING_PAYMENT" ||
      job.state === "PAID" ||
      job.state === "PRINTING";
    if (!shouldPoll) return;

    let active = true;
    const poll = async () => {
      try {
        const res = await fetch(`/api/jobs/${job.id}/status`, {
          cache: "no-store",
        });
        if (!res.ok || !active) return;
        const data = (await res.json()) as {
          job: PublicJobView;
          queue?: QueueStatus | null;
        };
        if (!active) return;
        setJob(data.job);
        setQueue(data.queue ?? null);
        if (
          data.job.state === "PAID" ||
          data.job.state === "PRINTING" ||
          data.job.state === "DONE" ||
          data.job.state === "EXPIRED" ||
          data.job.state === "FAILED_REFUND"
        ) {
          setSelectedFile(null);
          setStep(6);
        }
      } catch {
        // Retry on next interval.
      }
    };

    const intervalId = window.setInterval(poll, 4000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void poll();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      active = false;
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [job?.id, job?.state]);

  const liveAmountPaise = useMemo(() => {
    if (!job) return 0;
    const rate = color ? health.pricingColorPaise : health.pricingBwPaise;
    return job.pages * copies * rate;
  }, [job, copies, color, health.pricingBwPaise, health.pricingColorPaise]);

  const handleFileUpload = async (file: File) => {
    setError(null);
    setBusy(true);
    setUploadProgress(28);
    const tick = window.setInterval(() => {
      setUploadProgress((p) => (p < 82 ? p + 12 : p));
    }, 140);

    try {
      const formData = new FormData();
      formData.append("file", file);
      const res = await fetch("/api/upload", {
        method: "POST",
        body: formData,
      });
      const data = (await res.json()) as { job?: PublicJobView; error?: string };
      if (!res.ok || !data.job) {
        setUploadProgress(0);
        setError(data.error || "Upload failed. Check your file and try again.");
        return;
      }
      setUploadProgress(100);
      setSelectedFile(file);
      setShowOptionsPreview(false);
      setJob(data.job);
      setCopies(1);
      setColor(false);
      setDuplex(false);
      setScalePercent(100);
    } catch {
      setUploadProgress(0);
      setError("Network error while uploading. Check your connection.");
    } finally {
      window.clearInterval(tick);
      setBusy(false);
    }
  };

  const onFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      void handleFileUpload(file);
    }
    e.target.value = "";
  };

  const onDropFile = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void handleFileUpload(file);
    }
  };

  const canDuplex = job ? canPrintFrontAndBack(job.pages, health.printer.driver) : false;

  const handleQuoteSubmit = async () => {
    if (!job) return;
    setError(null);
    setBusy(true);
    try {
      const res = await fetch(`/api/jobs/${job.id}/quote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ copies, color, duplex: duplex && canDuplex, scalePercent }),
      });
      const data = (await res.json()) as { job?: PublicJobView; error?: string };
      if (!res.ok || !data.job) {
        setError(data.error || "Could not calculate quote.");
        return;
      }
      setJob(data.job);
      setStep(4);
      // Refresh the wait time and printer status shown before paying.
      void loadHealth();
    } catch {
      setError("Network error while calculating price.");
    } finally {
      setBusy(false);
    }
  };

  const openRazorpayModal = useCallback(
    (params: {
      orderId: string;
      amount: number;
      currency: string;
      jobId: string;
      fileName: string;
      pages: number;
      copies: number;
    }) => {
      // Served by the API so it always matches the key that created the order.
      const key = health.razorpayKeyId || "";
      if (!key) {
        setError("Razorpay Key ID is not configured.");
        return;
      }
      if (!window.Razorpay) {
        setError("Razorpay Checkout is still loading. Tap Pay again in a second.");
        return;
      }

      const rzp = new window.Razorpay({
        key,
        amount: params.amount,
        currency: params.currency,
        name: health.upiPayeeName,
        description: `${params.fileName} (${params.pages}p × ${params.copies})`,
        order_id: params.orderId,
        theme: { color: "#0a0a0d" },
        modal: {
          ondismiss: () => {
            setBusy(false);
            setError("Payment cancelled. Tap Pay to try again.");
          },
        },
        handler: async (response) => {
          setBusy(true);
          setError(null);
          try {
            const verifyRes = await postWithRetry("/api/verify-payment", {
              jobId: params.jobId,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_order_id: response.razorpay_order_id,
              razorpay_signature: response.razorpay_signature,
            });
            const verifyData = (await verifyRes.json()) as {
              ok?: boolean;
              verified?: boolean;
              job?: PublicJobView;
              error?: string;
            };
            if (!verifyRes.ok || !verifyData.verified) {
              setError(verifyData.error || "Payment verification failed.");
              return;
            }
            if (verifyData.job) {
              setJob(verifyData.job);
            }
            setStep(6);
          } catch {
            setError(
              `Payment ${response.razorpay_payment_id} went through, but we could not confirm it yet. Do not pay again; show this to the kiosk desk.`,
            );
          } finally {
            setBusy(false);
          }
        },
      });

      rzp.on("payment.failed", (resp) => {
        setBusy(false);
        setError(resp?.error?.description || "Payment failed. Please try again.");
      });

      rzp.open();
    },
    [health.razorpayKeyId, health.upiPayeeName],
  );

  const handleStartPayment = async () => {
    if (!job) return;
    setError(null);
    setBusy(true);
    try {
      if (health.provider === "razorpay") {
        const res = await fetch("/api/create-order", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jobId: job.id }),
        });
        const data = (await res.json()) as {
          order_id?: string;
          amount?: number;
          currency?: string;
          job?: PublicJobView;
          error?: string;
        };
        if (!res.ok || !data.order_id || !data.amount || !data.job) {
          setError(data.error || "Could not create Razorpay order.");
          void loadHealth();
          return;
        }
        setJob(data.job);
        setStep(5);
        openRazorpayModal({
          orderId: data.order_id,
          amount: data.amount,
          currency: data.currency || "INR",
          jobId: data.job.id,
          fileName: data.job.originalName,
          pages: data.job.pages,
          copies: data.job.copies,
        });
        return;
      }

      const res = await fetch(`/api/jobs/${job.id}/pay`, {
        method: "POST",
      });
      const data = (await res.json()) as { job?: PublicJobView; error?: string };
      if (!res.ok || !data.job) {
        setError(data.error || "Could not start UPI payment.");
        void loadHealth();
        return;
      }
      setJob(data.job);
      setStep(5);
    } catch {
      setError("Network error while creating payment.");
    } finally {
      setBusy(false);
    }
  };

  const handleDemoConfirm = async () => {
    if (!job) return;
    setError(null);
    const res = await fetch("/api/demo/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobId: job.id }),
    });
    const data = (await res.json()) as { job?: PublicJobView; error?: string };
    if (!res.ok || !data.job) {
      setError(data.error || "Demo confirmation failed.");
      throw new Error(data.error || "Failed");
    }
    setJob(data.job);
    setStep(6);
  };

  const handlePaperTurned = async () => {
    if (!job) return;
    setError(null);
    setBusy(true);
    try {
      const res = await fetch(`/api/jobs/${job.id}/flip`, { method: "POST" });
      const data = (await res.json()) as { job?: PublicJobView; error?: string };
      if (!res.ok || !data.job) {
        setError(data.error || "Could not continue. Tap the button again.");
        return;
      }
      setJob(data.job);
    } catch {
      setError("Network error. Tap the button again.");
    } finally {
      setBusy(false);
    }
  };

  const handleCopyVpa = async () => {
    try {
      await navigator.clipboard.writeText(health.upiPayeeVpa);
      setCopiedVpa(true);
      window.setTimeout(() => setCopiedVpa(false), 1800);
    } catch {
      setError(`Copy manually in UPI app: ${health.upiPayeeVpa}`);
    }
  };

  const resetKiosk = () => {
    setJob(null);
    setSelectedFile(null);
    setShowOptionsPreview(false);
    setCopies(1);
    setColor(false);
    setDuplex(false);
    setScalePercent(100);
    setUploadProgress(0);
    setError(null);
    setShowQrFallback(true);
    setCopiedVpa(false);
    setQueue(null);
    setStep(1);
    void loadHealth();
  };

  const ratePerPagePaise = color ? health.pricingColorPaise : health.pricingBwPaise;
  const maxMb = Math.round(health.maxFileBytes / (1024 * 1024));
  const statusSteps = useMemo(
    () => buildStatusSteps(job, queue?.position ?? null),
    [job, queue],
  );

  return (
    <MotionConfig reducedMotion="user">
      <Script
        src="https://checkout.razorpay.com/v1/checkout.js"
        strategy="afterInteractive"
      />
      <div className="kiosk-shell relative flex flex-col items-center">
        <div
          aria-hidden="true"
          className="el-mesh-bg pointer-events-none fixed inset-0 z-0 overflow-hidden"
        >
          <div className="el-mesh-a" />
          <div className="el-mesh-b" />
        </div>
        <div className="relative z-10 flex w-full max-w-md flex-1 flex-col">
          {/* Clean floating studio header bar */}
          <header className="sticky top-0 z-[var(--z-sticky-nav)] px-4 pt-3 pb-2">
            <div className="el-header-pill flex h-13 items-center justify-between pr-3.5 pl-2">
              <button
                type="button"
                onClick={resetKiosk}
                className="flex min-h-[44px] items-center gap-2.5 rounded-full pr-2 text-left"
              >
                <span className="el-prismatic-badge size-9 shrink-0">
                  <span aria-hidden="true" className="el-prismatic-ring-spin" />
                  <span className="relative z-10 flex size-full items-center justify-center rounded-full bg-[#111115] text-white">
                    <Printer aria-hidden="true" className="size-4" />
                  </span>
                </span>
                <span className="font-semibold text-[15px] tracking-tight text-zinc-950">
                  KioskPrint
                </span>
              </button>

              <div className="flex items-center gap-2.5 text-sm">
                <span
                  role="status"
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-600"
                >
                  <span
                    aria-hidden="true"
                    className={`size-2 rounded-full ${
                      health.printer.online ? "bg-emerald-500" : "bg-red-500"
                    }`}
                  />
                  {health.printer.online
                    ? health.printer.driver === "test"
                      ? "Test spool"
                      : "Ready"
                    : "Offline"}
                </span>
                <span className="num rounded-full border border-zinc-200 bg-zinc-100 px-2.5 py-0.5 text-xs font-medium text-zinc-800">
                  {step}/6
                </span>
              </div>
            </div>

            {/* Minimal solid black hairline progress bar */}
            <div
              className="mx-3 mt-2 h-[3px] overflow-hidden rounded-full bg-zinc-200"
              aria-hidden="true"
            >
              <div
                className="h-full w-full origin-left rounded-full bg-[#0a0a0d] transition-transform duration-200 ease-out"
                style={{ transform: `scaleX(${step / 6})` }}
              />
            </div>
          </header>

          {/* Main content area */}
          <main className="flex-1 px-4 pt-3 pb-8">
            {!health.printer.online ? (
              <div
                role="alert"
                className="mb-4 flex items-start gap-3 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-900"
              >
                <AlertCircle
                  aria-hidden="true"
                  className="mt-0.5 size-4 shrink-0 text-red-600"
                />
                <div>
                  <p className="font-medium">Printer offline</p>
                  <p className="text-red-700">
                    {health.printer.reason ||
                      "Check the USB cable and paper tray before paying."}
                  </p>
                </div>
              </div>
            ) : null}

            {error ? (
              <div
                role="alert"
                className="mb-4 flex items-start gap-3 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-900"
              >
                <AlertCircle
                  aria-hidden="true"
                  className="mt-0.5 size-4 shrink-0 text-red-600"
                />
                <div className="flex-1">
                  <p>{error}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setError(null)}
                  className="flex size-8 shrink-0 items-center justify-center rounded-full bg-red-100 text-red-700 hover:bg-red-200"
                  aria-label="Dismiss error"
                >
                  <X aria-hidden="true" className="size-4" />
                </button>
              </div>
            ) : null}

            <AnimatePresence mode="wait" initial={false}>
              {step === 1 && (
                <motion.section
                  key="step-1"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.16, ease: EASE_OUT }}
                  className="space-y-4"
                >
                  <div className="el-card p-6">
                    <div className="space-y-3">
                      <div className="flex items-center justify-between gap-3">
                        <span className="inline-flex items-center rounded-full border border-zinc-200 bg-zinc-100 px-2.5 py-0.5 text-xs font-medium text-zinc-700">
                          Self-service kiosk
                        </span>
                        <StudioOrb size="md" active />
                      </div>
                      <h1 className="el-display text-[1.95rem]">
                        Print from your phone.
                      </h1>
                      <p className="text-[15px] leading-relaxed text-zinc-500">
                        Upload a PDF or image, pay seamlessly, and collect your pages right away.
                      </p>
                    </div>

                    <dl className="mt-6 divide-y divide-zinc-200/80 text-sm">
                      <div className="flex items-center justify-between py-3 first:pt-0">
                        <dt className="text-zinc-500">Black &amp; white</dt>
                        <dd className="num font-medium text-zinc-950">
                          {formatRupees(health.pricingBwPaise)} / page
                        </dd>
                      </div>
                      <div className="flex items-center justify-between py-3">
                        <dt className="text-zinc-500">Colour</dt>
                        <dd className="num font-medium text-zinc-950">
                          {formatRupees(health.pricingColorPaise)} / page
                        </dd>
                      </div>
                      <div className="flex items-center justify-between py-3">
                        <dt className="text-zinc-500">Supported files</dt>
                        <dd className="num font-medium text-zinc-950">
                          PDF, JPG, PNG up to {maxMb} MB
                        </dd>
                      </div>
                      <div className="flex items-center justify-between py-3 last:pb-0">
                        <dt className="text-zinc-500">Privacy</dt>
                        <dd className="font-medium text-zinc-700">
                          Deleted right after printing
                        </dd>
                      </div>
                    </dl>
                  </div>

                  {health.demoMode ? (
                    <div className="el-surface-muted flex items-center gap-3 px-4 py-3 text-sm text-zinc-700">
                      <ShieldCheck
                        aria-hidden="true"
                        className="size-4 shrink-0 text-zinc-900"
                      />
                      <span>
                        Demo mode active: simulate confirmation or connect your live payment gateway.
                      </span>
                    </div>
                  ) : null}
                </motion.section>
              )}

              {step === 2 && (
                <motion.section
                  key="step-2"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.16, ease: EASE_OUT }}
                  className="space-y-4"
                >
                  <div className="space-y-1 px-0.5">
                    <h2 className="el-display text-2xl">Upload your file</h2>
                    <p className="text-sm text-zinc-500">
                      Pick a PDF or image from Files, Gallery, or Camera.
                    </p>
                  </div>

                  <input
                    ref={fileInputRef}
                    id="kiosk-file-input"
                    type="file"
                    accept="application/pdf,image/*"
                    onChange={onFileInputChange}
                    className="sr-only"
                  />

                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={onDropFile}
                    className={`el-card relative p-5 transition-colors duration-150 ${
                      dragOver ? "border-zinc-950 bg-zinc-50" : ""
                    }`}
                  >
                    {job && !busy ? (
                      <button
                        type="button"
                        onClick={() => {
                          setJob(null);
                          setSelectedFile(null);
                          setShowOptionsPreview(false);
                          setUploadProgress(0);
                        }}
                        aria-label="Remove uploaded file"
                        className="absolute top-4 right-4 flex size-9 items-center justify-center rounded-full border border-zinc-200 bg-zinc-100 text-zinc-700 hover:bg-zinc-200"
                      >
                        <X aria-hidden="true" className="size-4" />
                      </button>
                    ) : null}

                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => fileInputRef.current?.click()}
                      className="flex min-h-[120px] w-full items-center gap-4 rounded-xl border border-dashed border-zinc-300 bg-zinc-50/70 px-4 py-3 text-left transition-colors hover:border-zinc-400 hover:bg-zinc-100/70"
                    >
                      <span className="relative flex size-16 shrink-0 items-center justify-center rounded-2xl bg-[#0a0a0d] text-white">
                        {job?.mimeType === "application/pdf" ? (
                          <FileText aria-hidden="true" className="size-6" />
                        ) : job ? (
                          <ImageIcon aria-hidden="true" className="size-6" />
                        ) : (
                          <Upload aria-hidden="true" className="size-6" />
                        )}
                        <span className="absolute -bottom-1.5 -left-1.5 rounded-md border border-zinc-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-zinc-900 shadow-xs">
                          {job
                            ? job.mimeType === "application/pdf"
                              ? "PDF"
                              : "IMG"
                            : "FILE"}
                        </span>
                      </span>

                      <span className="min-w-0 flex-1 pr-6">
                        <span className="block truncate font-semibold text-[15px] text-zinc-950">
                          {busy
                            ? "Uploading and counting..."
                            : job
                              ? job.originalName
                              : "Tap to choose PDF or photo"}
                        </span>
                        <span className="num mt-1 block text-xs text-zinc-500">
                          {job
                            ? `${job.pages} ${job.pages === 1 ? "page" : "pages"} verified`
                            : `Max ${maxMb} MB and ${health.maxPages} pages`}
                        </span>
                      </span>
                    </button>

                    {(busy || uploadProgress > 0) && (
                      <div className="el-surface-muted mt-4 p-3.5">
                        <div className="mb-2 flex items-center justify-between text-xs font-medium text-zinc-800">
                          <span className="inline-flex items-center gap-2">
                            {busy ? (
                              <RefreshCw
                                aria-hidden="true"
                                className="size-3.5 animate-spin text-zinc-900"
                              />
                            ) : (
                              <Check
                                aria-hidden="true"
                                className="size-3.5 text-emerald-600"
                              />
                            )}
                            <span>{busy ? "Uploading..." : "Ready to configure"}</span>
                          </span>
                          <span className="num text-zinc-600">
                            {uploadProgress}%
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-200">
                          <div
                            className="h-full w-full origin-left rounded-full bg-[#0a0a0d] transition-transform duration-200 ease-out"
                            style={{ transform: `scaleX(${uploadProgress / 100})` }}
                          />
                        </div>
                      </div>
                    )}
                  </div>

                  {job && !busy && selectedFile ? (
                    <motion.div
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.18, ease: EASE_OUT }}
                      className="el-card p-4"
                    >
                      <FilePreview
                        file={selectedFile}
                        mimeType={job.mimeType}
                        totalPages={job.pages}
                        scalePercent={scalePercent}
                        onScaleChange={setScalePercent}
                      />
                    </motion.div>
                  ) : null}
                </motion.section>
              )}

              {step === 3 && job && (
                <motion.section
                  key="step-3"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.16, ease: EASE_OUT }}
                  className="space-y-4"
                >
                  <div className="flex items-start justify-between gap-3 px-0.5">
                    <div className="min-w-0 space-y-1">
                      <h2 className="el-display text-2xl">Print options</h2>
                      <p className="truncate text-sm text-zinc-500">
                        {job.originalName} ({job.pages} {job.pages === 1 ? "page" : "pages"})
                      </p>
                    </div>
                    {selectedFile ? (
                      <button
                        type="button"
                        aria-expanded={showOptionsPreview}
                        onClick={() => setShowOptionsPreview((prev) => !prev)}
                        className="el-btn-secondary !min-h-[38px] shrink-0 !px-3 text-xs"
                      >
                        <span>{showOptionsPreview ? "Hide" : "Preview"}</span>
                        <ChevronDown
                          aria-hidden="true"
                          className={`size-3.5 transition-transform duration-150 ${
                            showOptionsPreview ? "rotate-180" : ""
                          }`}
                        />
                      </button>
                    ) : null}
                  </div>

                  {showOptionsPreview && selectedFile ? (
                    <div className="el-card p-4">
                      <FilePreview
                        file={selectedFile}
                        mimeType={job.mimeType}
                        totalPages={job.pages}
                        grayscale={!color}
                        scalePercent={scalePercent}
                        onScaleChange={setScalePercent}
                      />
                    </div>
                  ) : null}

                  {/* Copies selector (lollipop ruler scrubber + precision tap buttons) */}
                  <div className="el-card p-5 pb-3">
                    <div className="mb-1 flex items-center justify-between gap-4">
                      <div>
                        <p className="font-semibold text-[15px] text-zinc-950">
                          Number of copies
                        </p>
                        <p className="text-xs text-zinc-500">
                          Slide ruler or tap
                        </p>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          aria-label="Decrease copies"
                          disabled={copies <= 1}
                          onClick={() => setCopies((c) => Math.max(1, c - 1))}
                          className="el-btn-secondary !min-h-[40px] !w-10 !px-0"
                        >
                          <Minus aria-hidden="true" className="size-4" />
                        </button>

                        <button
                          type="button"
                          aria-label="Increase copies"
                          disabled={copies >= health.maxCopies}
                          onClick={() =>
                            setCopies((c) => Math.min(health.maxCopies, c + 1))
                          }
                          className="el-btn-secondary !min-h-[40px] !w-10 !px-0"
                        >
                          <Plus aria-hidden="true" className="size-4" />
                        </button>
                      </div>
                    </div>

                    <QuantityRuler
                      value={copies}
                      min={1}
                      max={health.maxCopies}
                      onChange={setCopies}
                      ariaLabel="Number of copies"
                    />
                  </div>

                  {/* Colour segmented choice */}
                  <div className="space-y-2">
                    <p className="px-0.5 font-medium text-xs uppercase tracking-wider text-zinc-500">
                      Print mode
                    </p>
                    <div className="grid grid-cols-2 gap-3" role="group" aria-label="Print mode">
                      <button
                        type="button"
                        aria-pressed={!color}
                        onClick={() => setColor(false)}
                        className="el-mode-card"
                      >
                        {!color ? (
                          <motion.span
                            layoutId="mode-indicator"
                            transition={{ type: "spring", stiffness: 520, damping: 36 }}
                            aria-hidden="true"
                            className="absolute top-3 right-3 size-2.5 rounded-full bg-[#0a0a0d]"
                          />
                        ) : null}
                        <span className="block font-semibold text-sm text-zinc-950">
                          Black &amp; white
                        </span>
                        <span className="num mt-1 block text-xs text-zinc-500">
                          {formatRupees(health.pricingBwPaise)} / page
                        </span>
                      </button>

                      <button
                        type="button"
                        aria-pressed={color}
                        onClick={() => setColor(true)}
                        className="el-mode-card"
                      >
                        {color ? (
                          <motion.span
                            layoutId="mode-indicator"
                            transition={{ type: "spring", stiffness: 520, damping: 36 }}
                            aria-hidden="true"
                            className="absolute top-3 right-3 size-2.5 rounded-full bg-[#0a0a0d]"
                          />
                        ) : null}
                        <span className="block font-semibold text-sm text-zinc-950">
                          Colour
                        </span>
                        <span className="num mt-1 block text-xs text-zinc-500">
                          {formatRupees(health.pricingColorPaise)} / page
                        </span>
                      </button>
                    </div>
                  </div>

                  {canDuplex ? (
                    <div className="space-y-2">
                      <p className="px-0.5 font-medium text-xs uppercase tracking-wider text-zinc-500">
                        Sides
                      </p>
                      <div className="grid grid-cols-2 gap-3" role="group" aria-label="Sides">
                        <button
                          type="button"
                          aria-pressed={!duplex}
                          onClick={() => setDuplex(false)}
                          className="el-mode-card"
                        >
                          {!duplex ? (
                            <motion.span
                              layoutId="sides-indicator"
                              transition={{ type: "spring", stiffness: 520, damping: 36 }}
                              aria-hidden="true"
                              className="absolute top-3 right-3 size-2.5 rounded-full bg-[#0a0a0d]"
                            />
                          ) : null}
                          <span className="block font-semibold text-sm text-zinc-950">One side</span>
                          <span className="num mt-1 block text-xs text-zinc-500">
                            {job.pages * copies} sheets
                          </span>
                        </button>

                        <button
                          type="button"
                          aria-pressed={duplex}
                          onClick={() => setDuplex(true)}
                          className="el-mode-card"
                        >
                          {duplex ? (
                            <motion.span
                              layoutId="sides-indicator"
                              transition={{ type: "spring", stiffness: 520, damping: 36 }}
                              aria-hidden="true"
                              className="absolute top-3 right-3 size-2.5 rounded-full bg-[#0a0a0d]"
                            />
                          ) : null}
                          <span className="block font-semibold text-sm text-zinc-950">Front &amp; back</span>
                          <span className="num mt-1 block text-xs text-zinc-500">
                            {Math.ceil(job.pages / 2) * copies} sheets
                          </span>
                        </button>
                      </div>
                      {duplex ? (
                        <p className="px-0.5 text-xs leading-relaxed text-zinc-500">
                          Same price. The printer stops halfway and your phone shows you how to
                          turn the paper over.
                        </p>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Live price strip */}
                  <div className="el-card flex items-baseline justify-between gap-4 px-5 py-4">
                    <span className="num text-xs text-zinc-500">
                      {job.pages} {job.pages === 1 ? "page" : "pages"} × {copies}{" "}
                      {copies === 1 ? "copy" : "copies"} × {formatRupees(ratePerPagePaise)}
                    </span>
                    <AnimatePresence mode="popLayout" initial={false}>
                      <motion.span
                        key={liveAmountPaise}
                        initial={{ opacity: 0.45, y: 5 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -5 }}
                        transition={{ duration: 0.14, ease: EASE_OUT }}
                        className="el-figure text-3xl"
                      >
                        {formatRupees(liveAmountPaise)}
                      </motion.span>
                    </AnimatePresence>
                  </div>
                </motion.section>
              )}

              {step === 4 && job && (
                <motion.section
                  key="step-4"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.16, ease: EASE_OUT }}
                  className="space-y-4"
                >
                  <div className="space-y-1 px-0.5">
                    <h2 className="el-display text-2xl">Order summary</h2>
                    <p className="text-sm text-zinc-500">
                      Printing begins automatically once payment is verified.
                    </p>
                  </div>

                  <div className="el-card p-5">
                    <dl className="divide-y divide-zinc-200/80 text-sm">
                      <div className="flex items-center justify-between gap-4 py-3 first:pt-0">
                        <dt className="text-zinc-500">File</dt>
                        <dd className="max-w-[60%] truncate font-medium text-zinc-950">
                          {job.originalName}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between py-3">
                        <dt className="text-zinc-500">Pages</dt>
                        <dd className="num font-medium text-zinc-950">{job.pages}</dd>
                      </div>
                      <div className="flex items-center justify-between py-3">
                        <dt className="text-zinc-500">Copies</dt>
                        <dd className="num font-medium text-zinc-950">{job.copies}</dd>
                      </div>
                      <div className="flex items-center justify-between py-3">
                        <dt className="text-zinc-500">Mode</dt>
                        <dd className="font-medium text-zinc-950">
                          {job.color ? "Colour" : "Black & white"}
                        </dd>
                      </div>
                      {job.duplex ? (
                        <div className="flex items-center justify-between py-3">
                          <dt className="text-zinc-500">Sides</dt>
                          <dd className="font-medium text-zinc-950">Front &amp; back</dd>
                        </div>
                      ) : null}
                      {job.scalePercent !== 100 ? (
                        <div className="flex items-center justify-between py-3">
                          <dt className="text-zinc-500">Size on paper</dt>
                          <dd className="num font-medium text-zinc-950">{job.scalePercent}%</dd>
                        </div>
                      ) : null}
                      <div className="flex items-center justify-between py-3">
                        <dt className="text-zinc-500">Rate</dt>
                        <dd className="num font-medium text-zinc-950">
                          {formatRupees(
                            job.color ? health.pricingColorPaise : health.pricingBwPaise,
                          )}{" "}
                          / page
                        </dd>
                      </div>
                      <div className="flex items-baseline justify-between pt-4">
                        <dt className="font-semibold text-[15px] text-zinc-950">
                          Total payable
                        </dt>
                        <dd className="el-figure text-3xl">
                          {formatRupees(job.amountPaise)}
                        </dd>
                      </div>
                    </dl>
                  </div>

                  {health.queue && health.queue.jobs > 0 ? (
                    <p className="el-surface-muted px-4 py-3 text-sm text-zinc-700" role="status">
                      {health.queue.jobs} {health.queue.jobs === 1 ? "print is" : "prints are"} ahead
                      of you. Wait: {formatWait(health.queue.waitSeconds).toLowerCase()}.
                    </p>
                  ) : null}

                  <p className="px-0.5 text-xs leading-relaxed text-zinc-500">
                    Uploaded files are permanently deleted right after printing or after 10 minutes if unpaid.
                  </p>
                </motion.section>
              )}

              {step === 5 && job && (
                <motion.section
                  key="step-5"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.16, ease: EASE_OUT }}
                  className="space-y-4"
                >
                  <div className="flex items-start justify-between gap-4 px-0.5">
                    <div className="space-y-1">
                      <h2 className="el-display text-2xl">
                        Pay {formatRupees(job.amountPaise)}
                      </h2>
                      <p className="text-sm text-zinc-500">
                        {health.provider === "razorpay"
                          ? "Complete UPI, card, or wallet payment in Razorpay Checkout."
                          : health.provider === "youpi"
                            ? "Pay in the YouPI checkout tab, then return here."
                            : `Pay to ${health.upiPayeeName} via UPI, then return here.`}
                      </p>
                    </div>
                    <ExpiryCountdown expiresAt={job.expiresAt} />
                  </div>

                  {health.provider === "razorpay" ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleStartPayment}
                      className="el-btn-primary w-full"
                    >
                      <Smartphone aria-hidden="true" className="size-4" />
                      <span>
                        {busy
                          ? "Opening Razorpay…"
                          : `Pay ${formatRupees(job.amountPaise)} with Razorpay`}
                      </span>
                    </button>
                  ) : null}

                  {health.provider !== "razorpay" && job.upiLink ? (
                    <a
                      href={job.upiLink}
                      target={health.provider === "youpi" ? "_blank" : undefined}
                      rel={health.provider === "youpi" ? "noopener noreferrer" : undefined}
                      className="el-btn-primary w-full"
                    >
                      <Smartphone aria-hidden="true" className="size-4" />
                      <span>
                        {health.provider === "youpi"
                          ? `Pay ${formatRupees(job.amountPaise)} via YouPI Checkout`
                          : `Pay ${formatRupees(job.amountPaise)} with UPI app`}
                      </span>
                    </a>
                  ) : null}

                  {health.provider !== "razorpay" && health.provider !== "youpi" ? (
                    <div className="el-card space-y-3 p-4">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-xs text-zinc-500">
                            UPI ID ({health.upiPayeeName})
                          </p>
                          <p className="truncate font-semibold text-[15px] text-zinc-950">
                            {health.upiPayeeVpa}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={handleCopyVpa}
                          className="el-btn-secondary !min-h-[42px] shrink-0 !px-4 text-sm"
                        >
                          {copiedVpa ? (
                            <>
                              <Check
                                aria-hidden="true"
                                className="size-4 text-emerald-600"
                              />
                              <span>Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy aria-hidden="true" className="size-4" />
                              <span>Copy</span>
                            </>
                          )}
                        </button>
                      </div>

                      <div className="border-t border-zinc-200 pt-3">
                        <button
                          type="button"
                          aria-expanded={showQrFallback}
                          onClick={() => setShowQrFallback((prev) => !prev)}
                          className="flex min-h-[44px] w-full items-center justify-between text-sm font-medium text-zinc-700"
                        >
                          <span className="inline-flex items-center gap-2">
                            <QrCode aria-hidden="true" className="size-4" />
                            <span>UPI QR code</span>
                          </span>
                          <ChevronDown
                            aria-hidden="true"
                            className={`size-4 transition-transform duration-150 ${
                              showQrFallback ? "rotate-180" : ""
                            }`}
                          />
                        </button>

                        {showQrFallback && qrDataUrl ? (
                          <div className="mt-3 flex flex-col items-center gap-2 rounded-2xl border border-zinc-200 bg-zinc-50 p-4">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={qrDataUrl}
                              alt={`UPI payment QR code for ${formatRupees(job.amountPaise)}`}
                              width={196}
                              height={196}
                              className="h-[196px] w-[196px] rounded-lg"
                            />
                            <p className="num text-xs font-medium text-zinc-600">
                              {health.upiPayeeVpa} (Ref {job.id.slice(0, 8)})
                            </p>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  <div className="el-surface-muted flex items-center gap-3 px-4 py-3 text-sm text-zinc-700">
                    <StudioOrb size="sm" active />
                    <span>Waiting for server payment confirmation…</span>
                  </div>

                  {health.demoMode && health.provider === "mock" ? (
                    <div className="el-card space-y-2.5 p-4">
                      <p className="text-sm font-semibold text-zinc-950">
                        Demo confirmation
                      </p>
                      <p className="text-xs text-zinc-500">
                        Enabled while DEMO_MODE=true. Triggers server verification and printing.
                      </p>
                      <SlideToConfirm
                        label={`Slide to simulate ${formatRupees(job.amountPaise)}`}
                        confirmingLabel="Verifying payment"
                        doneLabel="Verified"
                        resetAfter={null}
                        onConfirm={handleDemoConfirm}
                        className="max-w-none"
                      />
                    </div>
                  ) : null}
                </motion.section>
              )}

              {step === 6 && job && (
                <motion.section
                  key="step-6"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.16, ease: EASE_OUT }}
                  className="space-y-4"
                >
                  <div className="flex items-start justify-between gap-3 px-0.5">
                    <div className="space-y-1">
                      <h2 className="el-display text-2xl">
                        {job.state === "DONE"
                          ? "Pages printed"
                          : job.state === "FAILED_REFUND"
                            ? "Print failed"
                            : job.state === "EXPIRED"
                              ? "Session expired"
                              : job.state === "PAID" && queue && queue.position > 1
                                ? "You're in the queue"
                                : job.waitingForFlip
                                  ? "Turn the paper over"
                                  : "Printing your job"}
                      </h2>
                      <p className="text-sm text-zinc-500">
                        {job.state === "DONE"
                          ? "Collect your pages from the printer tray. Your uploaded file has been deleted."
                          : job.state === "FAILED_REFUND" || job.state === "EXPIRED"
                            ? job.errorMessage || "Your uploaded file has been deleted."
                            : "Keep this page open to follow your print."}
                      </p>
                    </div>
                    <StudioOrb
                      size="md"
                      active={job.state === "PAID" || job.state === "PRINTING"}
                    />
                  </div>

                  {job.waitingForFlip ? (
                    <div className="el-card space-y-4 p-5" role="status">
                      <ol className="list-decimal space-y-2 pl-5 text-sm leading-relaxed text-zinc-700">
                        <li>Wait for the last sheet, then take your pages. Keep them in order.</li>
                        <li>
                          Hold the stack with the <strong>blank side facing you</strong> and the top
                          of the page pointing <strong>down</strong>.
                        </li>
                        <li>Put it in the rear paper slot, in front of the other paper.</li>
                      </ol>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={handlePaperTurned}
                        className="el-btn-primary w-full"
                      >
                        {busy ? "Starting…" : "Done, print the back"}
                      </button>
                      <p className="text-xs text-zinc-500">
                        The printer continues by itself after 3 minutes.
                      </p>
                    </div>
                  ) : null}

                  {queue && !job.waitingForFlip && (job.state === "PAID" || job.state === "PRINTING") ? (
                    <QueueCard queue={queue} printing={job.state === "PRINTING"} />
                  ) : null}

                  <div className="el-card p-4">
                    <AILoadingState steps={statusSteps} collapseWhenDone={false} />
                  </div>

                  {job.state === "DONE" ? (
                    <div className="pt-1">
                      <ReceiptPrinter
                        merchant={health.upiPayeeName}
                        order={`#${job.id.slice(0, 8)}`}
                        date={new Date(job.updatedAt).toLocaleString("en-IN", {
                          day: "2-digit",
                          month: "short",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                        currency="₹"
                        tax={0}
                        items={[
                          {
                            name: `${job.originalName.slice(0, 20)} (${job.pages}p ${job.color ? "Colour" : "B&W"})`,
                            quantity: job.copies,
                            price:
                              job.pages *
                              ((job.color
                                ? health.pricingColorPaise
                                : health.pricingBwPaise) /
                                100),
                          },
                        ]}
                      />
                    </div>
                  ) : null}
                </motion.section>
              )}
            </AnimatePresence>
          </main>

          {/* Sticky bottom thumb-zone action bar */}
          <footer className="kiosk-bottom-bar sticky bottom-0 z-[var(--z-sticky)] border-t border-white/60 bg-white/75 px-4 pt-3 backdrop-blur-md">
            {step === 1 && (
              <button
                type="button"
                onClick={() => setStep(2)}
                className="el-btn-primary w-full"
              >
                Start print job
              </button>
            )}

            {step === 2 && (
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="el-btn-secondary"
                >
                  Back
                </button>
                <button
                  type="button"
                  disabled={!job || busy}
                  onClick={() => setStep(3)}
                  className="el-btn-primary flex-1"
                >
                  Choose options
                </button>
              </div>
            )}

            {step === 3 && (
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setStep(2)}
                  className="el-btn-secondary"
                >
                  Back
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleQuoteSubmit}
                  className="el-btn-primary flex-1"
                >
                  {busy ? "Calculating…" : `Continue (${formatRupees(liveAmountPaise)})`}
                </button>
              </div>
            )}

            {step === 4 && (
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="el-btn-secondary"
                >
                  Back
                </button>
                <button
                  type="button"
                  disabled={busy || !health.printer.online}
                  onClick={handleStartPayment}
                  className="el-btn-primary flex-1"
                >
                  {busy
                    ? "Starting payment…"
                    : `Pay ${formatRupees(job?.amountPaise ?? 0)}`}
                </button>
              </div>
            )}

            {step === 5 && (
              <button
                type="button"
                onClick={() => setStep(4)}
                className="el-btn-secondary w-full"
              >
                Change options
              </button>
            )}

            {step === 6 && (
              <button
                type="button"
                onClick={resetKiosk}
                disabled={job?.state === "PAID" || job?.state === "PRINTING"}
                className="el-btn-primary w-full"
              >
                {job?.state === "PAID" || job?.state === "PRINTING"
                  ? job.state === "PAID"
                    ? "Waiting for the printer…"
                    : "Printing in progress…"
                  : "Print another file"}
              </button>
            )}
          </footer>
        </div>
      </div>
    </MotionConfig>
  );
}
