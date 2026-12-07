export interface PaymentIntentResult {
  provider: string;
  providerRef: string;
  upiLink: string;
  qrPayload?: string;
  expiresAt: Date;
}

export interface VerifiedConfirmation {
  providerRef: string;
  amountPaise: number;
  paymentId: string;
}

export interface PaymentProvider {
  readonly name: string;
  createPayment(job: { id: string; amountPaise: number; expiresAt: Date }): Promise<PaymentIntentResult>;
  verifyConfirmation(rawBody: Buffer, headers: Headers): Promise<VerifiedConfirmation | null>;
}

export function buildStandardUpiLink(params: {
  vpa: string;
  payeeName: string;
  amountPaise: number;
  note: string;
  tr?: string;
}): string {
  const rupees = (params.amountPaise / 100).toFixed(2);
  const query = new URLSearchParams({
    pa: params.vpa,
    pn: params.payeeName,
    am: rupees,
    tn: params.note,
    cu: "INR",
  });
  if (params.tr) {
    query.set("tr", params.tr);
  }
  return `upi://pay?${query.toString()}`;
}
