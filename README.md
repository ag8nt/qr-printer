# KioskPrint — QR Print Kiosk

Phone-first self-service print kiosk built with Next.js (App Router, TypeScript), Tailwind CSS, `node:sqlite`, `pdf-lib`, and Kokonut UI components.

## Features

- **Phone-first 6-step stepper (`360px–430px`):** Welcome, Upload (`PDF`, `JPG`, `PNG`), Options (3D copy wheel + `+/-` buttons, B&W ₹2/page or Colour ₹10/page), Summary, UPI Pay (deep link + QR fallback + `DEMO_MODE` slide confirm), and Live Status + tear-off receipt.
- **Server-side validation & privacy:** Magic-byte verification, size/page caps (`20 MB` / `50 pages`), `pdf-lib` page counting, automatic JPG/PNG-to-PDF conversion, 10-minute unpaid job expiry, and immediate PDF deletion after printing or expiry.
- **Money safety:** Print jobs start strictly from server-verified payment transitions (`AWAITING_PAYMENT` -> `PAID`), exact paise amount checks, unique `provider_payment_id` idempotency, and raw-body HMAC-SHA256 webhook verification (`NoxPayProvider`).
- **Sequential print queue:** Serializes paid jobs so concurrent prints never collide; supports `test` spool mode, Windows `SumatraPDF.exe`, and Linux `lp`.

## Quick Start (Demo Mode)

```bash
npm install
npm test
npm run build
npm run start
```

Open `http://localhost:3000` (`.env.local` ships with `DEMO_MODE=true` and `PRINTER_DRIVER=test`).

## Production Setup (Windows + NoxPay + Tunnel)

1. Install [SumatraPDF](https://www.sumatrapdfreader.org/) and set `PRINTER_DRIVER=sumatra`, `PRINTER_NAME="<your printer>"`, and `SUMATRA_PDF_PATH` in `.env.local`.
2. Deploy [NoxPay](https://github.com/John-Varghese-EH/NoxPay) and configure its webhook URL to `https://<your-tunnel-domain>/api/webhooks/payment`.
3. Set `DEMO_MODE=false`, `PAYMENT_PROVIDER=noxpay`, `NOXPAY_URL`, `NOXPAY_CLIENT_ID`, `NOXPAY_CLIENT_SECRET`, and `NOXPAY_WEBHOOK_SECRET` in `.env.local`.
4. Expose the local server over HTTPS with Cloudflare Tunnel (`cloudflared tunnel --url http://localhost:3000`) and print a QR code pointing to that public URL next to the printer.
