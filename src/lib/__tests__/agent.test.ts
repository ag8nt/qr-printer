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
