# KioskPrint — QR Print Kiosk

Phone-first self-service print kiosk built with Next.js 16 (App Router, TypeScript), Tailwind CSS v4, `node:sqlite`, `@vercel/blob`, `@netlify/blobs`, `pdf-lib`, `pdfjs-dist`, and Razorpay Standard Checkout.

## Live Deployments

- **Customer Kiosk (Vercel):** https://qr-print-kiosk-eosin.vercel.app
- **Station Access Panel (Vercel):** https://qr-print-kiosk-eosin.vercel.app/station

## Features

- **Phone-first 6-step stepper:** Welcome, Upload (`PDF`, `JPG`, `PNG` with inline preview), Options (`QuantityRuler` copy selector, B&W ₹2/page or Colour ₹10/page), Summary, Razorpay Checkout payment, and Live Status with FIFO queue position.
- **Server-side validation & privacy:** Magic-byte verification, file size (`4 MB` serverless / `20 MB` local) and page caps (`50 pages`), `pdf-lib` page counting, automatic JPG/PNG-to-PDF conversion, 10-minute unpaid expiry, and immediate PDF deletion after printing or expiry.
- **PIN-protected `/station` Access Panel:** Switch between **Test mode (`test`)** and **Physical printer (`remote`)**, monitor live PC/Raspberry Pi heartbeat, select OS printers, and manage the FIFO print queue (`requeue`, `complete`, `cancel`).
- **Windows PC / Raspberry Pi Print Bridge:** Zero-dependency [agent/kiosk-agent.mjs](./agent/kiosk-agent.mjs) polls `/api/station/poll` over HTTPS, prints via `SumatraPDF.exe` (Windows) or CUPS `lp` (Raspberry Pi / Linux), and deletes temporary PDFs immediately.
- **Zero external SQL DB:** Uses `node:sqlite` locally (`.kiosk-data/kiosk.db`) and Private Vercel Blob (`@vercel/blob`) or Netlify Blobs (`@netlify/blobs`) in serverless production.

## Quick Start (Local)

```bash
npm install
npm test
npm run build
npm run dev
```

Copy `.env.example` to `.env.local` and configure your Razorpay test keys, `KIOSK_STATION_PIN`, and `KIOSK_AGENT_SECRET`.

## Deploy to Vercel

```bash
npx vercel deploy --prod --yes
```

See [CLAUDE.md](./CLAUDE.md) for the complete architecture map, cloud storage layout, and engineering invariants.
