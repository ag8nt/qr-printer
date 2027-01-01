import fs from "node:fs/promises";
import path from "node:path";
import {
  clip,
  endPath,
  PDFArray,
  PDFDocument,
  PDFName,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  scale,
} from "pdf-lib";

export type SupportedMime = "application/pdf" | "image/jpeg" | "image/png";

const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;
const IMAGE_MARGIN = 24;

export function detectMagicMime(bytes: Uint8Array): SupportedMime | null {
  if (bytes.length < 8) return null;

  // PDF: "%PDF-"
  if (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return "application/pdf";
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  return null;
}

export async function validateAndPreparePdf(
  rawBytes: Uint8Array,
  limits: { maxFileBytes: number; maxPages: number },
): Promise<{
  mimeType: SupportedMime;
  pages: number;
  pdfBytes: Uint8Array;
}> {
  if (rawBytes.byteLength === 0) {
    throw new FileValidationError("The uploaded file is empty.");
  }
  if (rawBytes.byteLength > limits.maxFileBytes) {
    const maxMb = Math.round(limits.maxFileBytes / (1024 * 1024));
    throw new FileValidationError(`File exceeds the ${maxMb} MB size limit.`);
  }

  const mimeType = detectMagicMime(rawBytes);
  if (!mimeType) {
    throw new FileValidationError("Only PDF, JPG, and PNG files are supported.");
  }

  if (mimeType === "application/pdf") {
    let doc: PDFDocument;
    try {
      doc = await PDFDocument.load(rawBytes, { ignoreEncryption: false });
    } catch {
      throw new FileValidationError(
        "Could not read this PDF. Remove password protection or export a fresh PDF.",
      );
    }

    const pages = doc.getPageCount();
    if (pages < 1) {
      throw new FileValidationError("PDF has zero pages.");
    }
    if (pages > limits.maxPages) {
      throw new FileValidationError(
        `PDF has ${pages} pages, exceeding the ${limits.maxPages}-page kiosk limit.`,
      );
    }

    return { mimeType, pages, pdfBytes: rawBytes };
  }

  // Convert JPG / PNG to a single-page A4 PDF for uniform printing.
  try {
    const pdfDoc = await PDFDocument.create();
    const embedded =
      mimeType === "image/png"
        ? await pdfDoc.embedPng(rawBytes)
        : await pdfDoc.embedJpg(rawBytes);

    const landscape = embedded.width > embedded.height;
    const pageWidth = landscape ? A4_HEIGHT : A4_WIDTH;
    const pageHeight = landscape ? A4_WIDTH : A4_HEIGHT;
    const page = pdfDoc.addPage([pageWidth, pageHeight]);

    const maxW = pageWidth - IMAGE_MARGIN * 2;
    const maxH = pageHeight - IMAGE_MARGIN * 2;
    const scale = Math.min(maxW / embedded.width, maxH / embedded.height);
    const drawW = embedded.width * scale;
    const drawH = embedded.height * scale;

    page.drawImage(embedded, {
      x: (pageWidth - drawW) / 2,
      y: (pageHeight - drawH) / 2,
      width: drawW,
      height: drawH,
    });

    const pdfBytes = await pdfDoc.save();
    return { mimeType, pages: 1, pdfBytes };
  } catch {
    throw new FileValidationError("Could not process this image file. Try saving a standard JPG or PNG.");
  }
}

/**
 * Applies the student's print options to the PDF: resizes content around the middle of each page
 * (paper size is unchanged), and gives every front a back so both passes use the same sheets.
 */
export async function applyPrintOptions(
  pdfBytes: Uint8Array,
  options: { scalePercent: number; duplex: boolean },
): Promise<Uint8Array> {
  const factor = options.scalePercent / 100;
  if (factor === 1 && !options.duplex) return pdfBytes;

  const doc = await PDFDocument.load(pdfBytes);
  const pages = doc.getPages();
  if (factor !== 1) {
    const { context } = doc;
    for (const page of pages) {
      const { x, y, width, height } = page.getCropBox();
      page.node.normalize();
      // Pages can share one content list; wrapping it twice would resize twice.
      const contents = page.node.Contents();
      if (contents instanceof PDFArray) {
        page.node.set(PDFName.of("Contents"), contents.clone(context));
      }
      page.node.wrapContentStreams(
        context.register(
          context.contentStream([
            pushGraphicsState(),
            scale(factor, factor),
            // Keeps content hidden by the crop box hidden when shrinking.
            rectangle(x, y, width, height),
            clip(),
            endPath(),
          ]),
        ),
        context.register(context.contentStream([popGraphicsState()])),
      );
      page.scaleAnnotations(factor, factor);
      // Scaling is around the origin, so move the page window to keep the middle in the middle.
      const left = (x + width / 2) * factor - width / 2;
      const bottom = (y + height / 2) * factor - height / 2;
      page.setMediaBox(left, bottom, width, height);
      page.setCropBox(left, bottom, width, height);
    }
  }
  if (options.duplex && pages.length % 2 === 1) {
    const last = pages[pages.length - 1];
    const { width, height } = last.getCropBox();
    doc.addPage([width, height]).setRotation(last.getRotation());
  }
  return doc.save();
}

export async function writeJobPdf(
  uploadDir: string,
  jobId: string,
  pdfBytes: Uint8Array,
): Promise<string> {
  await fs.mkdir(uploadDir, { recursive: true });
  const safePath = path.join(uploadDir, `${jobId}.pdf`);
  await fs.writeFile(safePath, pdfBytes, { mode: 0o600 });
  return safePath;
}

export async function safeDeleteFile(filePath: string | null): Promise<void> {
  if (!filePath) return;
  try {
    await fs.unlink(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.error("[kiosk] Failed to delete uploaded file:", filePath, err);
    }
  }
}

export function sanitizeDisplayName(name: string): string {
  const base = path.basename(name || "document.pdf").replace(/[\r\n\t\0]/g, "");
  return base.slice(0, 120) || "document.pdf";
}

export class FileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileValidationError";
  }
}
