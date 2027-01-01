import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";

test("agent reports a finished print as DONE even when the server drops the first reports", async () => {
  const reports: string[] = [];
  let jobSent = false;
  let pdfRequests = 0;
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => (finish = resolve));

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.url === "/api/station/poll") {
        const job = jobSent
          ? null
          : { id: "agent-test-job", originalName: "a.pdf", pages: 1, copies: 1, color: false };
        jobSent = true;
        res.end(JSON.stringify({ station: { activePrinter: "Test" }, job }));
      } else if (req.url?.endsWith("/pdf")) {
        res.statusCode = ++pdfRequests === 1 ? 503 : 200;
        res.end("%PDF-1.4");
      } else {
        reports.push(JSON.parse(body).status);
        if (reports.length === 1) return void req.socket.destroy();
        if (reports.length === 2) res.statusCode = 503;
        else finish();
        res.end("{}");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const agent = spawn(process.execPath, [path.resolve("agent/kiosk-agent.mjs"), "--dry-run"], {
    env: {
      ...process.env,
      KIOSK_SERVER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      KIOSK_AGENT_SECRET: "test",
    },
    stdio: "ignore",
  });
  const timer = setTimeout(finish, 20_000);
  try {
    await finished;
    assert.deepEqual(reports, ["DONE", "DONE", "DONE"]);
    assert.equal(pdfRequests, 2);
  } finally {
    clearTimeout(timer);
    agent.kill();
    server.closeAllConnections();
    server.close();
  }
});

test("agent refuses to start instead of faking prints when no print software exists", {
  skip: existsSync("C:\\Program Files\\SumatraPDF\\SumatraPDF.exe"),
}, async () => {
  const agent = spawn(process.execPath, [path.resolve("agent/kiosk-agent.mjs")], {
    env: {
      SystemRoot: process.env.SystemRoot,
      PATH: "",
      LOCALAPPDATA: path.resolve("does-not-exist"),
      KIOSK_SERVER_URL: "http://127.0.0.1:1",
      KIOSK_AGENT_SECRET: "test",
    } as unknown as NodeJS.ProcessEnv,
    stdio: "ignore",
    timeout: 20_000,
  });
  const code = await new Promise<number | null>((resolve) => agent.on("exit", resolve));
  assert.equal(code, 1);
});

/** Runs the agent as if on a Raspberry Pi, with fake CUPS commands. */
async function runOnFakePi(usbClass: string, history: string, ms: number, duplex = false) {
  const flips: string[] = [];
  const calls: string[][] = [];
  const reports: Array<{ status: string }> = [];
  let polls = 0;
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.url === "/call") calls.push(JSON.parse(body));
      if (req.url === "/api/station/poll") {
        const { flip } = JSON.parse(body);
        if (flip) {
          flips.push(flip);
          calls.push(["flip"]);
          return void res.end(JSON.stringify({ job: null, flipped: flips.length === 2 }));
        }
        const job = polls++ ? null : { id: "pi-job", originalName: "a.pdf", pages: 1, copies: 2, color: false, duplex };
        return void res.end(JSON.stringify({ station: { activePrinter: "EPSON" }, job }));
      }
      if (req.url?.endsWith("/complete")) {
        reports.push(JSON.parse(body));
        finish();
      }
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const preload = `
    import cp from "node:child_process"; import fsp from "node:fs/promises";
    import { promisify } from "node:util"; import { syncBuiltinESMExports } from "node:module";
    Object.defineProperty(process, "platform", { value: "linux" });
    let pending = 1;
    const fake = () => { throw new Error("unused"); };
    fake[promisify.custom] = async (cmd, args) => {
      await fetch("${url}/call", { method: "POST", body: JSON.stringify([cmd, ...args]) });
      if (cmd === "lp") return { stdout: "request id is EPSON-7 (1 file(s))\\n" };
      if (args.includes("-v")) return { stdout: "device for EPSON: usb://EPSON/L3250%20Series\\n" };
      if (args.includes("not-completed")) return { stdout: pending-- > 0 ? "EPSON-7  kiosk  1024  today\\n" : "" };
      return { stdout: ${JSON.stringify(history)} };
    };
    cp.execFile = fake;
    fsp.readdir = async () => ["1-1:1.0"];
    fsp.readFile = async () => "${usbClass}\\n";
    syncBuiltinESMExports();`;
  const agent = spawn(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, path.resolve("agent/kiosk-agent.mjs")],
    { env: { ...process.env, KIOSK_SERVER_URL: url, KIOSK_AGENT_SECRET: "test" }, stdio: "ignore" },
  );
  const timer = setTimeout(finish, ms);
  await finished;
  clearTimeout(timer);
  agent.kill();
  server.closeAllConnections();
  server.close();
  return { calls, reports, polls };
}

test("on a Raspberry Pi the agent prints B&W on A4 and reports what the printer did", async () => {
  const [ok, failed] = await Promise.all([
    runOnFakePi("07", "EPSON-7 kiosk 1024 today\n\tAlerts: job-completed-successfully\n", 20_000),
    runOnFakePi("07", "EPSON-7 kiosk 1024 today\n\tAlerts: aborted-by-system\n", 20_000),
  ]);
  const lp = ok.calls.find(([cmd]) => cmd === "lp")!.join(" ");
  assert.match(lp, /-d EPSON -n 2 -o media=A4 -o fit-to-page -o Ink=MONO/);
  assert.equal(ok.calls.filter((c) => c.includes("not-completed")).length, 2);
  assert.equal(ok.reports[0]?.status, "DONE");
  assert.equal(failed.reports[0]?.status, "FAILED_REFUND");
});

test("the agent takes no jobs while the USB printer is unplugged", async () => {
  const { calls, polls } = await runOnFakePi("03", "", 4000);
  assert.ok(calls.some((c) => c.includes("-v")));
  assert.equal(polls, 0);
});

test("front and back: fronts print, the agent waits for the paper to be turned, then backs print", async () => {
  const { calls, reports } = await runOnFakePi("07", "", 30_000, true);
  const steps = calls
    .filter(([cmd]) => cmd === "lp" || cmd === "flip")
    .map((call) => call.find((arg) => arg.startsWith("page-set=")) ?? call[0]);
  assert.deepEqual(steps, ["page-set=odd", "flip", "flip", "page-set=even"]);
  assert.equal(reports[0]?.status, "DONE");
});
