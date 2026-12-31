import crypto from "node:crypto";
import type { KioskConfig } from "../config";
import type { PaymentIntentResult, PaymentProvider, VerifiedConfirmation } from "./types";

interface YoupiCreatePaymentResponse {
  paymentId: string;
  orderId: string;
  amount: string;
  amountPaise: string;
  currency: string;
  status: string;
  queuePosition?: number;
  checkoutUrl: string;
}

interface YoupiWebhookPayload {
  event?: string;
  settlementState?: string;
  paymentId?: string;
  orderId?: string;
  amount?: string | number;
  amountPaise?: number | string;
  currency?: string;
  method?: string;
  utr?: string;
}

export function verifyYoupiSignature(
  rawBody: Buffer,
  headers: Headers,
  webhookSecret: string,
): boolean {
  if (!webhookSecret) return false;

  // Prefer V2 timestamp-bound signature when present: HMAC-SHA256(secret, "<timestamp>.<rawBody>")
  const sigV2 = headers.get("x-gateway-signature-v2");
  const ts = headers.get("x-gateway-timestamp");
  if (sigV2 && ts && sigV2.startsWith("sha256=")) {
    const expectedV2 =
      "sha256=" +
      crypto
        .createHmac("sha256", webhookSecret)
        .update(`${ts}.${rawBody.toString("utf8")}`)
        .digest("hex");
    const a = Buffer.from(sigV2.trim().toLowerCase(), "utf8");
    const b = Buffer.from(expectedV2.toLowerCase(), "utf8");
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return true;
    }
    return false;
  }

  // Standard V1 signature: X-Gateway-Signature: sha256=<64_char_hex>
  const sig = headers.get("x-gateway-signature");
  if (!sig || !sig.startsWith("sha256=")) return false;

  const expected =
    "sha256=" +
    crypto.createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
  const a = Buffer.from(sig.trim().toLowerCase(), "utf8");
  const b = Buffer.from(expected.toLowerCase(), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Adapter for YouPI PG V2 (POST /api/v1/payments + X-Gateway-Signature HMAC-SHA256).
 */
export class YoupiPaymentProvider implements PaymentProvider {
  readonly name = "youpi";

  constructor(private readonly config: KioskConfig) {}

  async createPayment(job: {
    id: string;
    amountPaise: number;
    expiresAt: Date;
  }): Promise<PaymentIntentResult> {
    if (
      !this.config.youpiApiUrl ||
      !this.config.youpiMerchantId ||
      !this.config.youpiMerchantKey
    ) {
      throw new Error(
        "YouPI PG is not configured. Set YOUPI_API_URL, YOUPI_MERCHANT_ID, and YOUPI_MERCHANT_KEY.",
      );
    }

    const amountRupees = (job.amountPaise / 100).toFixed(2);
    // YouPI rejects a reused orderId whose amount changed, e.g. after editing copies.
    const orderId = `${job.id}-${job.amountPaise}`;
    const response = await fetch(`${this.config.youpiApiUrl}/api/v1/payments`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Merchant-Id": this.config.youpiMerchantId,
        "X-Merchant-Key": this.config.youpiMerchantKey,
        "Idempotency-Key": orderId,
      },
      body: JSON.stringify({
        orderId,
        amount: amountRupees,
        currency: "INR",
        description: `Print job ${job.id.slice(0, 8)}`,
        metadata: {
          kioskJobId: job.id,
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `YouPI PG create-payment failed (${response.status}): ${detail.slice(0, 200)}`,
      );
    }

    const data = (await response.json()) as YoupiCreatePaymentResponse;
    if (!data.checkoutUrl) {
      throw new Error("YouPI PG did not return a checkout link.");
    }

    return {
      provider: this.name,
      providerRef: data.orderId || orderId,
      // Only the YouPI checkout can match a payment to its order, so never offer a direct UPI QR.
      upiLink: data.checkoutUrl,
      qrPayload: data.checkoutUrl,
      expiresAt: job.expiresAt,
    };
  }

  async verifyConfirmation(
    rawBody: Buffer,
    headers: Headers,
  ): Promise<VerifiedConfirmation | null> {
    if (!verifyYoupiSignature(rawBody, headers, this.config.youpiWebhookSecret)) {
      return null;
    }

    try {
      const payload = JSON.parse(rawBody.toString("utf8")) as YoupiWebhookPayload;
      const event = (payload.event || "").toUpperCase();
      const method = (payload.method || "UPI").toUpperCase();

      if (method !== "UPI") return null;

      const isReconciled =
        event === "RECONCILED" && payload.settlementState === "RECONCILED";
      const isObservedSuccess = event === "OBSERVED_SUCCESS";

      if (this.config.youpiRequireReconciled) {
        if (!isReconciled) return null;
      } else if (!isReconciled && !isObservedSuccess) {
        return null;
      }

      const ref = payload.orderId || payload.paymentId;
      const rawPaise =
        payload.amountPaise !== undefined
          ? Number(payload.amountPaise)
          : Math.round(Number(payload.amount) * 100);

      if (!ref || !Number.isInteger(rawPaise) || rawPaise <= 0) {
        return null;
      }

      const paymentId = String(payload.utr || payload.paymentId || "");
      if (!paymentId) return null;

      return {
        providerRef: ref,
        amountPaise: rawPaise,
        paymentId,
      };
    } catch {
      return null;
    }
  }
}
