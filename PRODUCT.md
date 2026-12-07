# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Next.js (App Router, TypeScript) + Tailwind CSS + shadcn/ui + Motion + SQLite (`node:sqlite` `DatabaseSync`), running on a Windows host PC wired to a local printer.

## Users

Walk-up students and campus customers scanning a printed QR code next to an unattended printer with any mobile phone camera or Google Lens, needing fast document or image printing without installing an app or creating an account.

## Product Purpose

Self-service mobile-first print kiosk web app: a customer scans the kiosk QR, uploads a PDF, JPG, or PNG, selects copies and Black & White (Rs 2/page) or Colour (Rs 10/page), pays via UPI, and collects their print automatically once the server verifies payment.

## Positioning

Zero-install, zero-staff web printing directly from any phone browser, with server-verified UPI payments (`MockProvider` in `DEMO_MODE` plus open-source `NoxPay` adapter) and immediate post-print file deletion for document privacy.

## Operating Context

- Accessed primarily on 360px–430px phone screens via mobile browser (camera/gallery file picker, UPI app deep-link return). Desktop browsers render the same centered `max-w-md` column.
- Server runs on the developer's Windows PC (`SumatraPDF.exe` CLI printing when configured, with `Microsoft Print to PDF` / dry-run test mode supported for development and testing).
- Exposed via HTTPS tunnel (Cloudflare Tunnel or ngrok) in production so phones and NoxPay webhooks can reach the local server.

## Capabilities and Constraints

- **In scope:** File upload (PDF, JPG, PNG with magic-byte, size, and page caps), server-side page counting (`pdf-lib`) and image-to-PDF conversion, quote calculation (`pages * copies * rate`), UPI deep-link payment + QR fallback, server-verified payment confirmation (`MockProvider` for `DEMO_MODE=true` + `NoxPayProvider` with HMAC-SHA256 raw-body verification), sequential print queue, job state machine (`UPLOADED -> QUOTED -> AWAITING_PAYMENT -> PAID -> PRINTING -> DONE`, plus `EXPIRED` and `FAILED_REFUND`), automatic file deletion after print or expiry.
- **Out of scope:** User accounts/login, admin dashboard, Word/PPT uploads, page ranges, print preview, multiple printers, wallet/credits.
- **Pricing (INR):** Rs 2 per page (Black & White), Rs 10 per page (Colour), configurable via environment variables.
- **Money & Privacy invariants:** Never print on client-side assertion; verify webhook signature on raw bytes and exact paise amount; enforce idempotent `provider_payment_id`; delete uploaded files immediately after printing or expiry.

## Brand Commitments

- Futuristic dark near-black interface designed phone-first (`100dvh`, safe-area insets, bottom thumb-zone primary action).
- Components sourced first from free registries (`kokonutui.com`, `cult-ui.com`, `eldoraui.site`, `ui.watermelon.sh`, free `skiper-ui.com`) before custom code; zero paid/Pro components.

## Evidence on Hand

- Project specification: `c:\Users\amith\Downloads\qr-print-kiosk-project(1).md`
- NoxPay API reference verified from `github.com/John-Varghese-EH/NoxPay` README.
- Windows host verified with `Node v26.13.1`, `Microsoft Print to PDF`, and `OneNote (Desktop)`.
- Absences: no live NoxPay deployment credentials or physical USB printer/SumatraPDF binary present on the host yet (covered by `DEMO_MODE` `MockProvider` and print test mode).

## Product Principles

1. **Server-verified money safety:** Print triggers strictly from server-verified payment state (`AWAITING_PAYMENT` -> `PAID`), exact amount match, and idempotent payment IDs.
2. **Thumb-first mobile clarity:** Every step fits comfortably at 360px–430px with 44px+ touch targets, tabular pricing, and a sticky bottom primary action.
3. **Ephemeral document privacy:** Files are validated at upload, stored only under a temp job directory, and unlinked immediately after print completion or timeout expiry.
4. **Smallest complete build:** Ship the exact end-to-end flow without out-of-scope bloat.
