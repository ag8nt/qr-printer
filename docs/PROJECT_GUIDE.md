# KioskPrint: project guide

A self-service print kiosk. A student scans a QR code, uploads a file, pays, and the printer prints it. No app, login or shop operator is needed.

## How it works

```mermaid
flowchart LR
  A[Student's phone] -->|1. upload PDF or image| B[Website on Vercel]
  B -->|2. create order| C[Payment gateway]
  C -->|3. signed confirmation| B
  B -->|4. save job, then queue it| D[(Redis database)]
  E[Agent on printer PC] -->|5. poll every 5 s| B
  E -->|6. print silently| F[Epson L3250]
  E -->|7. report done, file deleted| B
```

A job moves through these states:
`UPLOADED → QUOTED → AWAITING_PAYMENT → PAID → PRINTING → DONE`, or ends in `EXPIRED` or `FAILED_REFUND`.

## Files to open in VS Code, in this order

| File | What to explain |
| --- | --- |
| `src/components/kiosk-app.tsx` | The 6 steps the student sees |
| `src/app/api/upload/route.ts`, `src/lib/files.ts` | File type is checked from its bytes, not its name; images become A4 PDFs |
| `src/app/api/verify-payment/route.ts` | The server checks the payment signature; the browser is never trusted |
| `src/lib/payment-processor.ts` | Amount check, and why paying twice does not print twice |
| `src/lib/station-store.ts` | First-come, first-served queue; one job prints at a time |
| `agent/kiosk-agent.mjs` | The bridge from the cloud to the printer |
| `src/lib/__tests__/storage-failures.test.ts` | What happens when storage fails halfway |

## Printer setup (Epson L3250, Windows)

1. Install the L3250 driver from Epson's support site and connect by USB, or Wi-Fi on the same network.
2. Print a Windows test page. Fix any problem here first.
3. Run `winget install SumatraPDF.SumatraPDF`. The agent uses it to print without a dialog.
4. Copy `.env.local` to that PC privately (never through GitHub), or use the command shown in `/station`.
5. In VS Code: **Terminal > Run Task > 4. Print agent: REAL printer, live website**.
6. Open `/station`, choose **Physical printer**, and select the Epson.

College Wi-Fi often stops devices from seeing each other, so USB is the safer choice.

## Test checklist

| Test | Expected |
| --- | --- |
| 1-page B&W PDF | Prints once; status becomes DONE |
| Colour photo, 2 copies | Two A4 colour pages |
| Two phones pay together | Jobs print one after the other |
| Cancel the payment | Nothing prints |
| Stop the agent, then try to pay | Kiosk says the station is offline |
| Close the agent during a print | `/station` shows a red warning after about 90 s |
| Paper out | See the limitation below |

**Limitation:** DONE means Windows accepted the print, not that paper came out. If the paper or ink runs out, Windows holds the job, so watch the printer during testing.

## Payments

**Razorpay (current):** in test mode, no real money moves.

**[YouPI-PG](https://github.com/gxurav1710/YouPI-PG) (optional):** a separate self-hosted gateway that detects UPI payments by reading the bank's SMS alerts. It needs:

- its own always-on computer with a public HTTPS address;
- an Android phone that receives the bank SMS;
- a WhatsApp login for sending codes, because each payer signs in with one.

Only one person can pay at a time. Its authors call it experimental, not approved by NPCI or any bank, and suggest at most 20 payments a day.

To connect it, set these in Vercel and redeploy:

```
PAYMENT_PROVIDER=youpi
YOUPI_API_URL=https://<your YouPI address>
YOUPI_MERCHANT_ID=...
YOUPI_MERCHANT_KEY=...
YOUPI_WEBHOOK_SECRET=...
```

In the YouPI admin panel, set the webhook URL to `https://qr-print-kiosk-eosin.vercel.app/api/webhooks/payment`.

## Questions you may be asked

- **Can someone fake a payment?** The confirmation is signed with a secret only the server and gateway know (HMAC-SHA256). A changed message fails the check.
- **What if two people pay at once?** Each paid job gets a timestamped queue entry, and the agent takes the oldest first.
- **Are files kept?** No. They are deleted after printing, or after 10 minutes if unpaid.
- **Why is an agent needed?** A cloud server cannot reach a printer on a local network, so the PC asks the server for work.
- **What if the internet drops after printing?** The agent retries its report for about 10 minutes instead of marking a refund.
