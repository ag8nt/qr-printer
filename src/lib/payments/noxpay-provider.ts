import crypto from "node:crypto";
import type { KioskConfig } from "../config";
import { buildStandardUpiLink, type PaymentIntentResult, type PaymentProvider, type VerifiedConfirmation } from "./types";

interface NoxPayCreateResponse {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
  payment_uri?: string;
  qr_code_base64?: string;
  checkout_url?: string;
  expires_at?: string;
}

interface NoxPayWebhookPayload {
  event?: string;
  data?: {
    id?: string;
    order_id?: string;
    amount?: number | string;
    currency?: string;
    status?: string;
    utr?: string;
  };
}

export function verifyNoxPaySignature(
  rawBody: Buffer,
  receivedSignature: string | null,
  webhookSecret: string,
): boolean {
  if (!receivedSignature || !webhookSecret) return false;
  const expected = crypto
    .createHmac("sha256", webhookSecret)
    .update(rawBody)
    .digest("hex");

  const a = Buffer.from(receivedSignature.trim().toLowerCase(), "utf8");
  const b = Buffer.from(expected.toLowerCase(), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Adapter for John-Varghese-EH/NoxPay (https://github.com/John-Varghese-EH/NoxPay).
 * Matches documented endpoints and X-NoxPay-Signature HMAC-SHA256 verification.
 */
export class NoxPayProvider implements PaymentProvider {
  readonly name = "noxpay";

  constructor(private readonly config: KioskConfig) {}

  async createPayment(job: {
    id: string;
    amountPaise: number;
    expiresAt: Date;
  }): Promise<PaymentIntentResult> {
    if (!this.config.noxpayUrl || !this.config.noxpayClientId || !this.config.noxpayClientSecret) {
      throw new Error(
        "NoxPay is not configured. Set NOXPAY_URL, NOXPAY_CLIENT_ID, and NOXPAY_CLIENT_SECRET.",
      );
    }

    const amountRupees = Number((job.amountPaise / 100).toFixed(2));
    const response = await fetch(`${this.config.noxpayUrl}/api/v1/intents/create-payment`, {
      method: "POST",
      headers: {
        "X-Client-ID": this.config.noxpayClientId,
        "X-Client-Secret": this.config.noxpayClientSecret,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: amountRupees,
        currency: "UPI",
        order_id: job.id,
        metadata: {
          kiosk_job_id: job.id,
        },
      }),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`NoxPay create-payment failed (${response.status}): ${detail.slice(0, 200)}`);
    }

    const data = (await response.json()) as NoxPayCreateResponse;
    const fallbackUpi = buildStandardUpiLink({
      vpa: this.config.upiPayeeVpa,
      payeeName: this.config.upiPayeeName,
      amountPaise: job.amountPaise,
      note: `Print job ${job.id.slice(0, 8)}`,
      tr: job.id,
    });

    return {
      provider: this.name,
      providerRef: data.order_id || data.id,
      upiLink: data.payment_uri || data.checkout_url || fallbackUpi,
      qrPayload: data.payment_uri || data.qr_code_base64 || fallbackUpi,
      expiresAt: data.expires_at ? new Date(data.expires_at) : job.expiresAt,
    };
  }

  async verifyConfirmation(
    rawBody: Buffer,
    headers: Headers,
  ): Promise<VerifiedConfirmation | null> {
    const signature = headers.get("x-noxpay-signature");
    if (!verifyNoxPaySignature(rawBody, signature, this.config.noxpayWebhookSecret)) {
      return null;
    }

    try {
      const payload = JSON.parse(rawBody.toString("utf8")) as NoxPayWebhookPayload;
      if (payload.event !== "payment.success" || payload.data?.status !== "settled") {
        return null;
      }

      const data = payload.data;
      const ref = data.order_id || data.id;
      const amountNum = Number(data.amount);
      if (!ref || !Number.isFinite(amountNum) || amountNum <= 0) {
        return null;
      }

      const amountPaise = Math.round(amountNum * 100);
      const paymentId = String(data.utr || data.id || "");
      if (!paymentId) return null;

      return {
        providerRef: ref,
        amountPaise,
        paymentId,
      };
    } catch {
      return null;
    }
  }
}
