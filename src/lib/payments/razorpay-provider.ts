import crypto from "node:crypto";
import Razorpay from "razorpay";
import type { KioskConfig } from "../config";
import type { PaymentIntentResult, PaymentProvider, VerifiedConfirmation } from "./types";

export class RazorpayOrderError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "RazorpayOrderError";
  }
}

export function verifyRazorpayCheckoutSignature(params: {
  orderId: string;
  paymentId: string;
  signature: string;
  secret: string;
}): boolean {
  if (!params.orderId || !params.paymentId || !params.signature || !params.secret) {
    return false;
  }

  const expected = crypto
    .createHmac("sha256", params.secret)
    .update(`${params.orderId}|${params.paymentId}`)
    .digest("hex");

  const a = Buffer.from(params.signature.trim().toLowerCase(), "utf8");
  const b = Buffer.from(expected.toLowerCase(), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function verifyRazorpayWebhookSignature(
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

export async function createRazorpayOrder(params: {
  amountPaise: number;
  currency?: string;
  receipt: string;
  config: KioskConfig;
}): Promise<{ order_id: string; amount: number; currency: string }> {
  if (!Number.isInteger(params.amountPaise) || params.amountPaise < 100) {
    throw new RazorpayOrderError(
      "Razorpay requires an amount of at least 100 paise (₹1.00).",
      400,
    );
  }

  if (!params.config.razorpayKeyId || !params.config.razorpayKeySecret) {
    throw new RazorpayOrderError(
      "Razorpay credentials are missing on the server.",
      401,
    );
  }

  const client = new Razorpay({
    key_id: params.config.razorpayKeyId,
    key_secret: params.config.razorpayKeySecret,
  });

  try {
    const order = await client.orders.create({
      amount: params.amountPaise,
      currency: params.currency || "INR",
      receipt: params.receipt.slice(0, 40),
    });

    return {
      order_id: order.id,
      amount: Number(order.amount),
      currency: order.currency,
    };
  } catch (err) {
    const apiErr = err as {
      statusCode?: number;
      error?: { description?: string; code?: string };
      message?: string;
    };
    const status = apiErr?.statusCode === 401 ? 401 : 500;
    const message =
      apiErr?.error?.description ||
      apiErr?.message ||
      "Failed to create Razorpay order.";
    throw new RazorpayOrderError(message, status);
  }
}

export class RazorpayPaymentProvider implements PaymentProvider {
  readonly name = "razorpay";

  constructor(private readonly config: KioskConfig) {}

  async createPayment(job: {
    id: string;
    amountPaise: number;
    expiresAt: Date;
  }): Promise<PaymentIntentResult> {
    const order = await createRazorpayOrder({
      amountPaise: job.amountPaise,
      currency: "INR",
      receipt: job.id,
      config: this.config,
    });

    return {
      provider: this.name,
      providerRef: order.order_id,
      upiLink: "",
      expiresAt: job.expiresAt,
    };
  }

  async verifyConfirmation(
    rawBody: Buffer,
    headers: Headers,
  ): Promise<VerifiedConfirmation | null> {
    const signature = headers.get("x-razorpay-signature");
    const secret = this.config.razorpayWebhookSecret || this.config.razorpayKeySecret;
    if (!verifyRazorpayWebhookSignature(rawBody, signature, secret)) {
      return null;
    }

    try {
      const payload = JSON.parse(rawBody.toString("utf8")) as {
        event?: string;
        payload?: {
          payment?: {
            entity?: {
              id?: string;
              order_id?: string;
              amount?: number;
              status?: string;
            };
          };
        };
      };

      const entity = payload.payload?.payment?.entity;
      if (
        (payload.event !== "payment.captured" && payload.event !== "order.paid") ||
        !entity?.id ||
        !entity?.order_id ||
        typeof entity.amount !== "number"
      ) {
        return null;
      }

      return {
        providerRef: entity.order_id,
        amountPaise: entity.amount,
        paymentId: entity.id,
      };
    } catch {
      return null;
    }
  }
}
