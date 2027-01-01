"use client";

import { ChevronLeft, ChevronRight, FileText, Loader2 } from "lucide-react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { MAX_SCALE_PERCENT, MIN_SCALE_PERCENT } from "@/lib/print-options";
import { cn } from "@/lib/utils";

export interface FilePreviewProps {
  file: File;
  mimeType: string;
  totalPages: number;
  grayscale?: boolean;
  /** Size of the content on the paper, where 100 is the original fit. */
  scalePercent: number;
  onScaleChange: (percent: number) => void;
  className?: string;
}

function touchDistance(touches: TouchList): number {
  return Math.hypot(
    touches[0].clientX - touches[1].clientX,
    touches[0].clientY - touches[1].clientY,
  );
}

/** Two fingers resize the print; one finger still scrolls the page. */
function PinchArea({
  scalePercent,
  onScaleChange,
  className,
  children,
}: Pick<FilePreviewProps, "scalePercent" | "onScaleChange"> & {
  className: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const pinch = useRef<{ distance: number; percent: number } | null>(null);

  // React's touch handlers are passive and could not stop the browser zooming the whole page.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      e.preventDefault();
      pinch.current = { distance: touchDistance(e.touches) || 1, percent: scalePercent };
    };
    const onMove = (e: TouchEvent) => {
      if (e.touches.length !== 2 || !pinch.current) return;
      e.preventDefault();
      const percent = Math.round(
        (pinch.current.percent * touchDistance(e.touches)) / pinch.current.distance,
      );
      onScaleChange(Math.min(MAX_SCALE_PERCENT, Math.max(MIN_SCALE_PERCENT, percent)));
    };
    const onEnd = () => {
      pinch.current = null;
    };
    el.addEventListener("touchstart", onStart, { passive: false });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd);
    el.addEventListener("touchcancel", onEnd);
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd);
      el.removeEventListener("touchcancel", onEnd);
    };
  }, [scalePercent, onScaleChange]);

  return (
    <div ref={ref} className={cn("touch-pan-y", className)}>
      {children}
    </div>
  );
}

function SizeControl({
  scalePercent,
  onScaleChange,
}: Pick<FilePreviewProps, "scalePercent" | "onScaleChange">) {
  return (
    <div className="border-t border-zinc-200/80 pt-2.5">
      <div className="flex min-h-[32px] items-center justify-between px-0.5 text-sm">
        <label htmlFor="print-size" className="font-medium text-zinc-950">
          Size on paper: <span className="num">{scalePercent}%</span>
        </label>
        {scalePercent !== 100 ? (
          <button
            type="button"
            onClick={() => onScaleChange(100)}
            className="min-h-[32px] rounded-full border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-800 hover:bg-zinc-100"
          >
            Reset
          </button>
        ) : null}
      </div>
      <input
        id="print-size"
        type="range"
        min={MIN_SCALE_PERCENT}
        max={MAX_SCALE_PERCENT}
        value={scalePercent}
        aria-valuetext={`${scalePercent}%`}
        onChange={(e) => onScaleChange(Number(e.target.value))}
        className="h-11 w-full touch-pan-y accent-[#0a0a0d]"
      />
      <p className="px-0.5 text-xs text-zinc-500">
        {scalePercent > 100
          ? "Anything outside the page in the preview will not print."
          : "Pinch the page with two fingers, or drag the slider."}
      </p>
    </div>
  );
}

export default function FilePreview({
  file,
  mimeType,
  totalPages,
  grayscale = false,
  scalePercent,
  onScaleChange,
  className,
}: FilePreviewProps) {
  const isPdf = mimeType === "application/pdf" || file.type === "application/pdf";

  const size = { scalePercent, onScaleChange };

  return (
    <div className={cn("space-y-2.5", className)}>
      {isPdf ? (
        <PdfPreview file={file} totalPages={totalPages} grayscale={grayscale} {...size} />
      ) : (
        <ImagePreview file={file} grayscale={grayscale} {...size} />
      )}
      <SizeControl {...size} />
    </div>
  );
}

function ImagePreview({
  file,
  grayscale,
  scalePercent,
  onScaleChange,
}: Pick<FilePreviewProps, "file" | "scalePercent" | "onScaleChange"> & {
  grayscale: boolean;
}) {
  const [landscape, setLandscape] = useState(false);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    const frame = window.requestAnimationFrame(() => {
      setObjectUrl(url);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      URL.revokeObjectURL(url);
    };
  }, [file]);

  return (
    <div className="space-y-2.5">
      <PinchArea
        scalePercent={scalePercent}
        onScaleChange={onScaleChange}
        className="relative flex min-h-[220px] max-h-[340px] w-full items-center justify-center overflow-hidden rounded-xl border border-zinc-200/80 bg-zinc-100/80 p-3"
      >
        {objectUrl ? (
          // An A4 sheet with the same 24pt margin the server prints with.
          <div
            className={cn(
              "overflow-hidden bg-white shadow-sm",
              landscape ? "aspect-[842/595] w-full max-w-[312px] p-[2.85%]" : "aspect-[595/842] h-[312px] p-[9px]",
            )}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={objectUrl}
              alt={`Preview of ${file.name}`}
              onLoad={(e) =>
                setLandscape(e.currentTarget.naturalWidth > e.currentTarget.naturalHeight)
              }
              style={{ transform: `scale(${scalePercent / 100})` }}
              className={cn(
                "!h-full w-full object-contain transition-[filter] duration-200",
                grayscale && "grayscale contrast-105",
              )}
            />
          </div>
        ) : (
          <Loader2 aria-hidden="true" className="size-5 animate-spin text-zinc-400" />
        )}
      </PinchArea>
      <div className="flex items-center justify-between px-0.5 text-xs text-zinc-500">
        <span>Preview on A4 paper</span>
        <span>{grayscale ? "Black & white" : "Colour"}</span>
      </div>
    </div>
  );
}

function PdfPreview({
  file,
  totalPages,
  grayscale,
  scalePercent,
  onScaleChange,
}: Pick<FilePreviewProps, "file" | "totalPages" | "scalePercent" | "onScaleChange"> & {
  grayscale: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [loadedDoc, setLoadedDoc] = useState<{ file: File; doc: PDFDocumentProxy } | null>(
    null,
  );
  const [pageNum, setPageNum] = useState<number>(1);
  const [docPageCount, setDocPageCount] = useState<number>(totalPages);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  const [trackedFile, setTrackedFile] = useState<File>(file);
  if (trackedFile !== file) {
    setTrackedFile(file);
    setPageNum(1);
    setDocPageCount(totalPages);
    setStatus("loading");
  }

  // Parse PDF document once per uploaded file
  useEffect(() => {
    let cancelled = false;
    let loadingTask: { promise: Promise<PDFDocumentProxy>; destroy: () => Promise<void> } | null = null;
    let currentDoc: PDFDocumentProxy | null = null;

    const loadDoc = async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";

        const bytes = new Uint8Array(await file.arrayBuffer());
        if (cancelled) return;

        loadingTask = pdfjs.getDocument({ data: bytes });
        const doc = await loadingTask.promise;
        if (cancelled) {
          void doc.cleanup();
          void loadingTask.destroy();
          return;
        }
        currentDoc = doc;
        setDocPageCount(doc.numPages || totalPages);
        setLoadedDoc({ file, doc });
      } catch {
        if (!cancelled) {
          setStatus("error");
        }
      }
    };

    void loadDoc();

    return () => {
      cancelled = true;
      try {
        void currentDoc?.cleanup();
        void loadingTask?.destroy();
      } catch {
        // Ignore cleanup errors.
      }
    };
  }, [file, totalPages]);

  // Render active page onto canvas when document or page number changes
  useEffect(() => {
    if (!loadedDoc || loadedDoc.file !== file) return;
    let cancelled = false;
    let renderTask: RenderTask | null = null;

    const renderPage = async () => {
      try {
        const doc = loadedDoc.doc;
        const safeTotal = doc.numPages || totalPages;
        const clamped = Math.min(Math.max(1, pageNum), safeTotal);
        const page = await doc.getPage(clamped);
        if (cancelled) return;

        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const unscaledViewport = page.getViewport({ scale: 1 });
        const parentW = canvas.parentElement?.parentElement?.clientWidth || 344;
        // Whole page visible, so what falls off its edges is exactly what will not print.
        const cssScale = Math.min(
          Math.min(340, Math.max(220, parentW - 24)) / unscaledViewport.width,
          330 / unscaledViewport.height,
        );
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        const viewport = page.getViewport({ scale: cssScale * dpr });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;

        renderTask = page.render({
          canvasContext: ctx,
          viewport,
          canvas,
        });
        await renderTask.promise;

        if (!cancelled) {
          setStatus("ready");
        }
      } catch {
        if (!cancelled) {
          setStatus("error");
        }
      }
    };

    void renderPage();

    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        // Ignore cancellation errors.
      }
    };
  }, [loadedDoc, file, pageNum, totalPages]);

  const pageTotal = Math.max(1, docPageCount || totalPages);

  return (
    <div className="space-y-2.5">
      <PinchArea
        scalePercent={scalePercent}
        onScaleChange={onScaleChange}
        className="relative flex min-h-[240px] max-h-[360px] w-full items-center justify-center overflow-hidden rounded-xl border border-zinc-200/80 bg-zinc-100/80 p-3"
      >
        {status === "loading" ? (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-zinc-100/75">
            <Loader2 aria-hidden="true" className="size-5 animate-spin text-zinc-500" />
          </div>
        ) : null}

        {status === "error" ? (
          <div className="flex flex-col items-center gap-2 py-8 text-center text-zinc-500">
            <FileText aria-hidden="true" className="size-8 text-zinc-400" />
            <p className="text-xs">
              Preview unavailable on this browser ({pageTotal}{" "}
              {pageTotal === 1 ? "page" : "pages"} verified)
            </p>
          </div>
        ) : (
          <div className="overflow-hidden bg-white shadow-sm">
            <canvas
              ref={canvasRef}
              aria-label={`Page ${pageNum} of ${file.name}`}
              style={{ transform: `scale(${scalePercent / 100})` }}
              className={cn(
                "block bg-white transition-[filter] duration-200",
                grayscale && "grayscale contrast-105",
              )}
            />
          </div>
        )}
      </PinchArea>

      <div className="flex items-center justify-between gap-2 px-0.5 text-xs text-zinc-500">
        <span>
          Page <strong className="num font-medium text-zinc-900">{pageNum}</strong> of{" "}
          <span className="num">{pageTotal}</span> ·{" "}
          <span>{grayscale ? "Black & white" : "Colour"}</span>
        </span>

        {pageTotal > 1 ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-label="Previous page"
              disabled={pageNum <= 1}
              onClick={() => {
                setStatus("loading");
                setPageNum((p) => Math.max(1, p - 1));
              }}
              className="flex size-8 items-center justify-center rounded-full border border-zinc-200 bg-white text-zinc-800 transition-colors hover:bg-zinc-100 disabled:opacity-40"
            >
              <ChevronLeft aria-hidden="true" className="size-4" />
            </button>
            <button
              type="button"
              aria-label="Next page"
              disabled={pageNum >= pageTotal}
              onClick={() => {
                setStatus("loading");
                setPageNum((p) => Math.min(pageTotal, p + 1));
              }}
              className="flex size-8 items-center justify-center rounded-full border border-zinc-200 bg-white text-zinc-800 transition-colors hover:bg-zinc-100 disabled:opacity-40"
            >
              <ChevronRight aria-hidden="true" className="size-4" />
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
