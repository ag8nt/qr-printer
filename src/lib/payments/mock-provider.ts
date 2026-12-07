import crypto from "node:crypto";
import type { KioskConfig } from "../config";
import { buildStandardUpiLink, type PaymentIntentResult, type PaymentProvider, type VerifiedConfirmation } from "./types";

/**
 * Local demo provider enabled only when DEMO_MODE=true.
 * Uses the same server-side confirmation pipeline as live gateways.
 */
export class MockPaymentProvider implements PaymentProvider {
  readonly name = "mock";

  constructor(private readonly config: KioskConfig) {}

  async createPayment(job: {
    id: string;
    amountPaise: number;
    expiresAt: Date;
  }): Promise<PaymentIntentResult> {
    if (!this.config.demoMode) {
      throw new Error("MockPaymentProvider is disabled when DEMO_MODE is not true.");
    }

    const upiLink = buildStandardUpiLink({
      vpa: this.config.upiPayeeVpa,
      payeeName: this.config.upiPayeeName,
      amountPaise: job.amountPaise,
      note: `Print job ${job.id.slice(0, 8)}`,
    });

    return {
      provider: this.name,
      providerRef: job.id,
      upiLink,
      qrPayload: upiLink,
      expiresAt: job.expiresAt,
    };
  }

  async verifyConfirmation(
    rawBody: Buffer,
    headers: Headers,
  ): Promise<VerifiedConfirmation | null> {
    if (!this.config.demoMode) return null;

    const demoHeader = headers.get("x-demo-confirm");
    if (demoHeader !== "true") return null;

    try {
      const parsed = JSON.parse(rawBody.toString("utf8")) as {
        jobId?: string;
        amountPaise?: number;
        paymentId?: string;
      };
      if (
        typeof parsed.jobId !== "string" ||
        typeof parsed.amountPaise !== "number" ||
        !Number.isInteger(parsed.amountPaise)
      ) {
        return null;
      }

      return {
        providerRef: parsed.jobId,
        amountPaise: parsed.amountPaise,
        paymentId: parsed.paymentId || `demo_${crypto.randomUUID()}`,
      };
    } catch {
      return null;
    }
  }
}
