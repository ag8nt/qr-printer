import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { getConfig } from "../config";
import { YoupiPaymentProvider } from "../payments/youpi-provider";

// Mirrors gxurav1710/YouPI-PG: payments.routes.js (create) and webhook-engine.js (webhook).
test("YouPI order and webhook refer to the same job, and a changed amount gets a new order", async () => {
  const orders = new Map<string, string>();
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw) as { orderId: string; amount: string };
      const known = orders.get(body.orderId);
      if (known && known !== body.amount) {
        res.statusCode = 409;
        return void res.end(JSON.stringify({ error: "ORDER_AMOUNT_MISMATCH" }));
      }
      orders.set(body.orderId, body.amount);
      res.statusCode = 201;
      res.end(
        JSON.stringify({
          paymentId: "session-1",
          orderId: body.orderId,
          amount: body.amount,
          status: "INITIATED",
          checkoutUrl: "https://pay.example/checkout/session-1",
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const provider = new YoupiPaymentProvider(
      getConfig({
        YOUPI_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        YOUPI_MERCHANT_ID: "m",
        YOUPI_MERCHANT_KEY: "k",
        YOUPI_WEBHOOK_SECRET: "whsec",
      }),
    );
    const expiresAt = new Date(Date.now() + 60_000);
    const first = await provider.createPayment({ id: "job-1", amountPaise: 200, expiresAt });
    const second = await provider.createPayment({ id: "job-1", amountPaise: 400, expiresAt });
    assert.notEqual(first.providerRef, second.providerRef);
    assert.equal(second.qrPayload, "https://pay.example/checkout/session-1");

    const timestamp = Date.now();
    const raw = JSON.stringify({
      event: "OBSERVED_SUCCESS",
      timestamp,
      paymentId: "session-1",
      orderId: second.providerRef,
      amount: "4.00",
      amountPaise: 400,
      currency: "INR",
      method: "UPI",
      utr: "412345678901",
      settlementState: "NOT_RECONCILED",
    });
    const hmac = (data: string) =>
      `sha256=${crypto.createHmac("sha256", "whsec").update(data).digest("hex")}`;
    const confirmation = await provider.verifyConfirmation(
      Buffer.from(raw),
      new Headers({
        "x-gateway-signature": hmac(raw),
        "x-gateway-signature-v2": hmac(`${timestamp}.${raw}`),
        "x-gateway-timestamp": String(timestamp),
      }),
    );
    assert.deepEqual(confirmation, {
      providerRef: second.providerRef,
      amountPaise: 400,
      paymentId: "412345678901",
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
