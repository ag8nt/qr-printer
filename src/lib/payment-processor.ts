import type { DatabaseSync } from "node:sqlite";
import {
  flagLatePaymentRefund,
  getJobByPaymentId,
  getJobByPaymentRef,
  markJobPaidAtomic,
  type PrintJob,
} from "./db";
import type { VerifiedConfirmation } from "./payments/types";
import { enqueuePrintJob, type PrintExecutor } from "./printer";
import type { KioskConfig } from "./config";

export type ConfirmationOutcome =
  | { status: "paid"; job: PrintJob }
  | { status: "duplicate"; job: PrintJob }
  | { status: "late_refund"; job: PrintJob }
  | { status: "amount_mismatch"; job: PrintJob }
  | { status: "not_found" }
  | { status: "invalid_state"; job: PrintJob };

export function processVerifiedConfirmation(
  db: DatabaseSync,
  confirmation: VerifiedConfirmation,
  deps?: {
    config?: KioskConfig;
    executor?: PrintExecutor;
    awaitPrint?: boolean;
    skipLocalExecution?: boolean;
  },
): { outcome: ConfirmationOutcome; printPromise?: Promise<void> } {
  const existingByPaymentId = getJobByPaymentId(db, confirmation.paymentId);
  if (existingByPaymentId) {
    return { outcome: { status: "duplicate", job: existingByPaymentId } };
  }

  const job = getJobByPaymentRef(db, confirmation.providerRef);
  if (!job) {
    return { outcome: { status: "not_found" } };
  }

  if (job.state === "PAID" || job.state === "PRINTING" || job.state === "DONE") {
    return { outcome: { status: "duplicate", job } };
  }

  if (job.state === "EXPIRED") {
    flagLatePaymentRefund(db, job.id, confirmation.paymentId);
    const updated = getJobByPaymentRef(db, job.id) ?? job;
    return { outcome: { status: "late_refund", job: updated } };
  }

  if (job.state !== "AWAITING_PAYMENT") {
    return { outcome: { status: "invalid_state", job } };
  }

  if (confirmation.amountPaise !== job.amount_paise) {
    return { outcome: { status: "amount_mismatch", job } };
  }

  const atomic = markJobPaidAtomic(db, {
    id: job.id,
    amountPaise: confirmation.amountPaise,
    paymentId: confirmation.paymentId,
  });

  if (!atomic.updated || !atomic.job) {
    const latest = getJobByPaymentRef(db, job.id);
    if (latest) return { outcome: { status: "duplicate", job: latest } };
    return { outcome: { status: "not_found" } };
  }

  if (deps?.skipLocalExecution) {
    return {
      outcome: { status: "paid", job: atomic.job },
    };
  }

  const printPromise = enqueuePrintJob(atomic.job.id, {
    db,
    config: deps?.config,
    executor: deps?.executor,
  });

  return {
    outcome: { status: "paid", job: atomic.job },
    printPromise,
  };
}
