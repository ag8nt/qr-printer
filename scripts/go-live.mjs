#!/usr/bin/env node
/**
 * Switches the live site to real Razorpay payments: node scripts/go-live.mjs
 * Nothing is changed until Razorpay has accepted the live key.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const SITE = "https://qr-print-kiosk-eosin.vercel.app";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let hideTyping = false;
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const writeOutput = rl._writeToOutput.bind(rl);
rl._writeToOutput = (text) => {
  if (!hideTyping) writeOutput(text);
};
const lines = rl[Symbol.asyncIterator]();

async function ask(question, { hidden = false } = {}) {
  process.stdout.write(question);
  hideTyping = hidden;
  const { value, done } = await lines.next();
  hideTyping = false;
  if (hidden) process.stdout.write("\n");
  return done ? "" : value.trim();
}

function stop(message) {
  console.error(`\nSTOPPED: ${message}`);
  process.exit(1);
}

function vercel(args, input) {
  const result = spawnSync(`npx --yes vercel ${args}`, {
    cwd: ROOT,
    shell: true,
    input,
    encoding: "utf8",
  });
  return result.status === 0;
}

async function getHealth() {
  const res = await fetch(`${SITE}/api/health`, { signal: AbortSignal.timeout(30_000) });
  return res.json();
}

console.log("\nSwitch KioskPrint to REAL payments\n");

const { printer } = await getHealth();
const realPrinter =
  printer.driver === "remote" &&
  printer.online &&
  !/print to pdf|onenote|xps|fax|simulated/i.test(printer.printerName);
if (!realPrinter) {
  console.log(`WARNING: no real printer is connected (currently: ${printer.printerName}).`);
  console.log("Students would pay real money and get no paper.");
  if ((await ask("Type YES to continue anyway: ")) !== "YES") stop("Nothing was changed.");
}

const keyId = await ask("Live Key ID (starts with rzp_live_): ");
if (keyId.startsWith("rzp_test_")) {
  stop("That is a TEST key. Switch the Razorpay dashboard to Live Mode, then generate a key.");
}
if (!/^rzp_live_[A-Za-z0-9]+$/.test(keyId)) stop("A live Key ID starts with rzp_live_.");
const secret = await ask("Live Key Secret (hidden while you paste): ", { hidden: true });
if (!/^[A-Za-z0-9]{10,}$/.test(secret)) stop("That does not look like a Razorpay key secret.");
rl.close();

console.log("\n1/3 Checking the key with Razorpay...");
const check = await fetch("https://api.razorpay.com/v1/orders?count=1", {
  headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${secret}`).toString("base64")}` },
  signal: AbortSignal.timeout(20_000),
});
if (!check.ok) {
  stop(`Razorpay rejected this key (${check.status}). Check both values. Nothing was changed.`);
}

console.log("2/3 Saving it to Vercel...");
for (const [name, value, flags] of [
  ["RAZORPAY_KEY_ID", keyId, ""],
  ["NEXT_PUBLIC_RAZORPAY_KEY_ID", keyId, ""],
  ["RAZORPAY_KEY_SECRET", secret, "--sensitive"],
]) {
  if (!vercel(`env update ${name} --environment production ${flags} --yes`, value)) {
    stop(`Could not save ${name}. The live site has not changed; run this again.`);
  }
}

console.log("3/3 Deploying (about a minute)...");
if (!vercel("deploy --prod --yes")) stop("The deploy failed. The live site has not changed.");

for (let attempt = 0; attempt < 12; attempt++) {
  if ((await getHealth()).razorpayKeyId === keyId) {
    console.log(`\nDONE: ${SITE} now takes REAL payments.`);
    console.log("Pay for one Rs 2 print yourself and check it in the Razorpay dashboard.");
    process.exit(0);
  }
  await new Promise((resolve) => setTimeout(resolve, 5000));
}
stop("Deployed, but the site still shows the old key. Wait a minute and refresh the page.");
