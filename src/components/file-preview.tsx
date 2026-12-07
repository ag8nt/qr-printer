"use client";

import { ChevronLeft, ChevronRight, FileText, Loader2 } from "lucide-react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

export interface FilePreviewProps {
  file: File;
  mimeType: string;
  totalPages: number;
  grayscale?: boolean;
  className?: string;
}

export default function FilePreview({
  file,
  mimeType,
  totalPages,
  grayscale = false,
  className,
}: FilePreviewProps) {
  const isPdf = mimeType === "application/pdf" || file.type === "application/pdf";

  if (!isPdf) {
    return (
      <ImagePreview
        file={file}
        grayscale={grayscale}
        className={className}
      />
    );
  }

  return (
    <PdfPreview
      file={file}
      totalPages={totalPages}
      grayscale={grayscale}
      className={className}
    />
  );
}

function ImagePreview({
  file,
  grayscale,
  className,
}: {
  file: File;
  grayscale: boolean;
  className?: string;
}) {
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
    <div className={cn("space-y-2.5", className)}>
      <div className="relative flex min-h-[220px] max-h-[340px] w-full items-center justify-center overflow-hidden rounded-xl border border-zinc-200/80 bg-zinc-100/80 p-3">
        {objectUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={objectUrl}
            alt={`Preview of ${file.name}`}
            className={cn(
              "max-h-[312px] w-auto max-w-full rounded-lg bg-white object-contain shadow-sm transition-[filter] duration-200",
              grayscale && "grayscale contrast-105",
            )}
          />
        ) : (
          <Loader2 aria-hidden="true" className="size-5 animate-spin text-zinc-400" />
        )}
      </div>
      <div className="flex items-center justify-between px-0.5 text-xs text-zinc-500">
        <span>Preview · Auto-fitted to A4</span>
        <span>{grayscale ? "Black & white" : "Colour"}</span>
      </div>
    </div>
  );
}

function PdfPreview({
  file,
  totalPages,
  grayscale,
  className,
}: {
  file: File;
  totalPages: number;
  grayscale: boolean;
  className?: string;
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
        const parentW = canvas.parentElement?.clientWidth || 344;
        const targetCssWidth = Math.min(340, Math.max(220, parentW - 24));
        const cssScale = Math.max(0.4, targetCssWidth / unscaledViewport.width);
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
    <div className={cn("space-y-2.5", className)}>
      <div className="relative flex min-h-[240px] max-h-[360px] w-full items-center justify-center overflow-hidden rounded-xl border border-zinc-200/80 bg-zinc-100/80 p-3">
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
          <canvas
            ref={canvasRef}
            aria-label={`Page ${pageNum} of ${file.name}`}
            className={cn(
              "max-h-[330px] max-w-full rounded-lg bg-white object-contain shadow-sm transition-[filter] duration-200",
              grayscale && "grayscale contrast-105",
            )}
          />
        )}
      </div>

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
