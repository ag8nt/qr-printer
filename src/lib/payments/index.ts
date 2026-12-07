import { getConfig, type KioskConfig } from "../config";
import { MockPaymentProvider } from "./mock-provider";
import { NoxPayProvider } from "./noxpay-provider";
import { RazorpayPaymentProvider } from "./razorpay-provider";
import { YoupiPaymentProvider } from "./youpi-provider";
import type { PaymentProvider } from "./types";

export type { PaymentProvider, PaymentIntentResult, VerifiedConfirmation } from "./types";

export function getPaymentProvider(config: KioskConfig = getConfig()): PaymentProvider {
  if (config.paymentProvider === "mock") {
    return new MockPaymentProvider(config);
  }
  if (config.paymentProvider === "razorpay") {
    return new RazorpayPaymentProvider(config);
  }
  if (config.paymentProvider === "noxpay") {
    return new NoxPayProvider(config);
  }
  return new YoupiPaymentProvider(config);
}
