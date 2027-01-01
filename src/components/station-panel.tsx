"use client";

import {
  AlertCircle,
  ArrowLeft,
  Check,
  Copy,
  Eye,
  EyeOff,
  Lock,
  LogOut,
  Monitor,
  Printer,
  RefreshCw,
  RotateCcw,
  Terminal,
  Trash2,
} from "lucide-react";
import { MotionConfig } from "motion/react";
import Link from "next/link";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import StudioOrb from "@/components/studio-orb";
import type { PublicJobView } from "@/lib/db";
import type { StationJobSummary, StationState } from "@/lib/station-store";

interface QueuedJobItem extends PublicJobView {
  queuePosition: number;
  needsAttention: boolean;
}

interface StationApiPayload {
  station: StationState;
  online: boolean;
  queue: QueuedJobItem[];
  agentSecret: string;
}

function formatRupees(paise: number): string {
  return `₹${(paise / 100).toFixed(2)}`;
}

function formatAgo(iso: string | null, nowMs: number): string {
  if (!iso) return "Never connected";
  const sec = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000));
  if (sec < 5) return "Just now";
  if (sec < 60) return `${sec}s ago`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

export default function StationPanel() {
  const [authState, setAuthState] = useState<"checking" | "locked" | "unlocked">(
    "checking",
  );
  const [pin, setPin] = useState<string>("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);

  const [data, setData] = useState<StationApiPayload | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [revealSecret, setRevealSecret] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [origin, setOrigin] = useState<string>("https://qr-printer-tmk6.netlify.app");
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const loadState = useCallback(async () => {
    try {
      const res = await fetch("/api/station/state", { cache: "no-store" });
      if (res.status === 401) {
        setAuthState("locked");
        return;
      }
      if (!res.ok) return;
      const json = (await res.json()) as StationApiPayload;
      setData(json);
      setNowMs(Date.now());
    } catch {
      // Retry on next poll tick.
    }
  }, []);

  useEffect(() => {
    let active = true;
    const frame = window.requestAnimationFrame(() => {
      if (active) setOrigin(window.location.origin);
    });
    fetch("/api/station/auth", { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<{ authenticated: boolean }>) : null))
      .then((json) => {
        if (!active) return;
        setAuthState(json?.authenticated ? "unlocked" : "locked");
      })
      .catch(() => {
        if (active) setAuthState("locked");
      });
    return () => {
      active = false;
      window.cancelAnimationFrame(frame);
    };
  }, []);

  useEffect(() => {
    if (authState !== "unlocked") return;
    let active = true;
    const tick = () => {
      if (active && document.visibilityState === "visible") void loadState();
    };
    const init = window.setTimeout(tick, 0);
    const id = window.setInterval(tick, 5000);
    return () => {
      active = false;
      window.clearTimeout(init);
      window.clearInterval(id);
    };
  }, [authState, loadState]);

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setBusy(true);
    try {
      const res = await fetch("/api/station/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        setAuthError(json.error || "Invalid PIN.");
        return;
      }
      setPin("");
      setAuthState("unlocked");
    } catch {
      setAuthError("Network error while unlocking station.");
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    await fetch("/api/station/auth", { method: "DELETE" }).catch(() => undefined);
    setData(null);
    setAuthState("locked");
  };

  const updateStationConfig = async (patch: {
    driverMode?: "test" | "remote";
    activePrinter?: string | null;
  }) => {
    setActionError(null);
    setBusy(true);
    try {
      const res = await fetch("/api/station/state", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const err = (await res.json()) as { error?: string };
        setActionError(err.error || "Failed to update station settings.");
        return;
      }
      await loadState();
    } catch {
      setActionError("Network error while saving settings.");
    } finally {
      setBusy(false);
    }
  };

  const handleJobAction = async (
    jobId: string,
    action: "requeue" | "complete" | "cancel",
  ) => {
    setActionError(null);
    setBusy(true);
    try {
      const res = await fetch(`/api/station/jobs/${jobId}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!res.ok) {
        const err = (await res.json()) as { error?: string };
        setActionError(err.error || "Action failed.");
        return;
      }
      await loadState();
    } catch {
      setActionError("Network error running queue action.");
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(null), 1800);
    } catch {
      setActionError("Clipboard blocked by browser.");
    }
  };

  const secret = data?.agentSecret || "";
  const winCmd = `$env:KIOSK_SERVER_URL="${origin}"; $env:KIOSK_AGENT_SECRET="${secret}"; node agent/kiosk-agent.mjs`;
  const piCmd = `KIOSK_SERVER_URL="${origin}" KIOSK_AGENT_SECRET="${secret}" node agent/kiosk-agent.mjs`;

  return (
    <MotionConfig reducedMotion="user">
      <div className="kiosk-shell relative flex flex-col items-center">
        <div
          aria-hidden="true"
          className="el-mesh-bg pointer-events-none fixed inset-0 z-0 overflow-hidden"
        >
          <div className="el-mesh-a" />
          <div className="el-mesh-b" />
        </div>

        <div className="relative z-10 flex w-full max-w-xl flex-1 flex-col px-4 py-4">
          <header className="mb-5">
            <div className="el-header-pill flex h-13 items-center justify-between pr-3 pl-2">
              <div className="flex items-center gap-2.5">
                <span className="el-prismatic-badge size-9 shrink-0">
                  <span aria-hidden="true" className="el-prismatic-ring-spin" />
                  <span className="relative z-10 flex size-full items-center justify-center rounded-full bg-[#111115] text-white">
                    <Printer aria-hidden="true" className="size-4" />
                  </span>
                </span>
                <div>
                  <span className="font-semibold text-[15px] tracking-tight text-zinc-950">
                    Station Panel
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <Link
                  href="/"
                  className="el-btn-secondary !min-h-[36px] !px-3 text-xs"
                >
                  <ArrowLeft aria-hidden="true" className="size-3.5" />
                  <span>Kiosk</span>
                </Link>
                {authState === "unlocked" ? (
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="el-btn-secondary !min-h-[36px] !px-3 text-xs"
                  >
                    <LogOut aria-hidden="true" className="size-3.5" />
                    <span>Lock</span>
                  </button>
                ) : null}
              </div>
            </div>
          </header>

          {authState === "checking" ? (
            <div className="el-card flex items-center justify-center gap-3 p-8 text-sm text-zinc-600">
              <RefreshCw aria-hidden="true" className="size-4 animate-spin" />
              <span>Checking station session…</span>
            </div>
          ) : null}

          {authState === "locked" ? (
            <form onSubmit={handleLogin} className="el-card space-y-4 p-6">
              <div className="flex items-center justify-between gap-3">
                <div className="space-y-1">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-200 bg-zinc-100 px-2.5 py-0.5 text-xs font-medium text-zinc-700">
                    <Lock aria-hidden="true" className="size-3" />
                    Protected access
                  </span>
                  <h1 className="el-display text-2xl">Printer Access Panel</h1>
                  <p className="text-sm text-zinc-500">
                    Enter your station PIN to manage connected printers and the live print queue.
                  </p>
                </div>
                <StudioOrb size="md" active={false} />
              </div>

              {authError ? (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
                >
                  <AlertCircle aria-hidden="true" className="size-4 shrink-0" />
                  <span>{authError}</span>
                </div>
              ) : null}

              <div className="space-y-2">
                <label
                  htmlFor="station-pin"
                  className="block text-xs font-medium uppercase tracking-wider text-zinc-500"
                >
                  Station PIN
                </label>
                <input
                  id="station-pin"
                  type="password"
                  autoComplete="current-password"
                  value={pin}
                  onChange={(e) => setPin(e.target.value)}
                  placeholder="Enter station PIN"
                  className="w-full rounded-xl border border-zinc-300 bg-white px-4 py-3 text-base text-zinc-950 outline-none focus:border-zinc-950"
                  required
                />
              </div>

              <button
                type="submit"
                disabled={busy || !pin.trim()}
                className="el-btn-primary w-full"
              >
                {busy ? "Verifying…" : "Unlock station"}
              </button>
            </form>
          ) : null}

          {authState === "unlocked" && data ? (
            <div className="space-y-4 pb-8">
              {actionError ? (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900"
                >
                  <AlertCircle aria-hidden="true" className="size-4 shrink-0" />
                  <span>{actionError}</span>
                </div>
              ) : null}

              {/* Mode & Connection Status */}
              <section className="el-card space-y-4 p-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                          data.online
                            ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                            : "bg-zinc-100 text-zinc-600 border border-zinc-200"
                        }`}
                      >
                        <span
                          className={`size-2 rounded-full ${
                            data.online ? "bg-emerald-500" : "bg-zinc-400"
                          }`}
                        />
                        {data.online ? "PC / Pi online" : "Agent offline"}
                      </span>
                      <span className="text-xs text-zinc-500">
                        {formatAgo(data.station.lastSeenAt, nowMs)}
                      </span>
                    </div>
                    <h2 className="el-display text-xl">Print Routing Mode</h2>
                  </div>
                  <StudioOrb size="md" active={data.online} />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    disabled={busy}
                    aria-pressed={data.station.driverMode === "test"}
                    onClick={() => updateStationConfig({ driverMode: "test" })}
                    className="el-mode-card"
                  >
                    <span className="block font-semibold text-sm text-zinc-950">
                      Test simulator
                    </span>
                    <span className="mt-1 block text-xs text-zinc-500">
                      Simulates print immediately (no PC needed)
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={busy}
                    aria-pressed={data.station.driverMode === "remote"}
                    onClick={() => updateStationConfig({ driverMode: "remote" })}
                    className="el-mode-card"
                  >
                    <span className="block font-semibold text-sm text-zinc-950">
                      Physical printer
                    </span>
                    <span className="mt-1 block text-xs text-zinc-500">
                      FIFO queue to connected Windows / Pi
                    </span>
                  </button>
                </div>

                {data.station.hostname ? (
                  <div className="el-surface-muted flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs text-zinc-600">
                    <span className="inline-flex items-center gap-1.5 font-medium text-zinc-900">
                      <Monitor aria-hidden="true" className="size-3.5" />
                      {data.station.hostname}
                    </span>
                    <span>
                      {data.station.platform === "win32"
                        ? "Windows"
                        : data.station.platform || "Linux"}{" "}
                      · driver: {data.station.agentDriver || "unknown"}
                    </span>
                  </div>
                ) : null}
              </section>

              {/* Active Printer Selector */}
              <section className="el-card space-y-3 p-5">
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="el-display text-lg">Connected Printer</h2>
                    <p className="text-xs text-zinc-500">
                      Detected from the PC or Raspberry Pi running kiosk-agent
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void loadState()}
                    className="el-btn-secondary !min-h-[36px] !px-3 text-xs"
                  >
                    <RefreshCw aria-hidden="true" className="size-3.5" />
                    <span>Refresh</span>
                  </button>
                </div>

                {data.station.availablePrinters.length > 0 ? (
                  <div className="space-y-2">
                    {data.station.availablePrinters.map((printerName) => {
                      const selected = data.station.activePrinter === printerName;
                      return (
                        <button
                          key={printerName}
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            updateStationConfig({ activePrinter: printerName })
                          }
                          className={`flex w-full items-center justify-between rounded-xl border px-3.5 py-3 text-left text-sm transition-colors ${
                            selected
                              ? "border-zinc-950 bg-zinc-100 font-medium text-zinc-950"
                              : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
                          }`}
                        >
                          <span className="truncate pr-2">{printerName}</span>
                          {selected ? (
                            <Check
                              aria-hidden="true"
                              className="size-4 shrink-0 text-zinc-950"
                            />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="el-surface-muted px-4 py-3 text-xs text-zinc-600">
                    No physical agent connected yet. Start `kiosk-agent.mjs` on your Windows PC or Raspberry Pi below to auto-detect printers.
                  </div>
                )}
              </section>

              {/* Live FIFO Queue */}
              <section className="el-card space-y-3 p-5">
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="el-display text-lg">Live Print Queue</h2>
                    <p className="text-xs text-zinc-500">
                      Strict FIFO order — concurrent paid users wait cleanly in line
                    </p>
                  </div>
                  <span className="num rounded-full border border-zinc-200 bg-zinc-100 px-2.5 py-0.5 text-xs font-medium text-zinc-800">
                    {data.queue.length} active
                  </span>
                </div>

                {data.queue.length === 0 ? (
                  <p className="el-surface-muted px-4 py-3 text-xs text-zinc-500">
                    Queue is empty. Verified paid jobs appear here automatically.
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {data.queue.map((q) => (
                      <div
                        key={q.id}
                        className="rounded-xl border border-zinc-200 bg-white p-3.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-zinc-950">
                              #{q.queuePosition} · {q.originalName}
                            </p>
                            <p className="num text-xs text-zinc-500">
                              {q.pages}p × {q.copies} ({q.color ? "Colour" : "B&W"}
                              {q.duplex ? ", front & back" : ""}) ·{" "}
                              {formatRupees(q.amountPaise)}
                            </p>
                          </div>
                          <span
                            className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                              q.state === "PRINTING"
                                ? "bg-zinc-950 text-white"
                                : "border border-zinc-200 bg-zinc-100 text-zinc-800"
                            }`}
                          >
                            {q.state}
                          </span>
                        </div>

                        {q.needsAttention ? (
                          <p
                            role="alert"
                            className="mt-3 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
                          >
                            <AlertCircle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                            <span>
                              The print agent stopped before confirming this job. Check the
                              printer tray: mark it done if it printed, or requeue it if not.
                            </span>
                          </p>
                        ) : null}

                        <div className="mt-3 flex flex-wrap gap-2">
                          {q.state === "PRINTING" ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleJobAction(q.id, "requeue")}
                              className="el-btn-secondary !min-h-[34px] !px-3 text-xs"
                            >
                              <RotateCcw aria-hidden="true" className="size-3.5" />
                              <span>Requeue</span>
                            </button>
                          ) : null}
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleJobAction(q.id, "complete")}
                            className="el-btn-secondary !min-h-[34px] !px-3 text-xs"
                          >
                            <Check aria-hidden="true" className="size-3.5" />
                            <span>Mark done</span>
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleJobAction(q.id, "cancel")}
                            className="el-btn-secondary !min-h-[34px] !px-3 text-xs text-red-700"
                          >
                            <Trash2 aria-hidden="true" className="size-3.5" />
                            <span>Cancel &amp; purge</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {data.station.recentJobs.length > 0 ? (
                  <div className="border-t border-zinc-200/80 pt-3">
                    <p className="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-500">
                      Recent jobs
                    </p>
                    <div className="space-y-1.5">
                      {data.station.recentJobs.slice(0, 6).map((item: StationJobSummary) => (
                        <div
                          key={item.id}
                          className="flex items-center justify-between gap-2 text-xs text-zinc-600"
                        >
                          <span className="truncate">
                            {item.originalName} ({item.pages}p × {item.copies})
                          </span>
                          <span
                            className={`num shrink-0 font-medium ${
                              item.state === "DONE" ? "text-emerald-700" : "text-red-600"
                            }`}
                          >
                            {item.state}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </section>

              {/* Connect Windows PC or Raspberry Pi */}
              <section className="el-card space-y-3 p-5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Terminal aria-hidden="true" className="size-4 text-zinc-900" />
                    <h2 className="el-display text-lg">Connect Printer PC / Pi</h2>
                  </div>
                  <button
                    type="button"
                    onClick={() => setRevealSecret((prev) => !prev)}
                    className="el-btn-secondary !min-h-[34px] !px-3 text-xs"
                  >
                    {revealSecret ? (
                      <>
                        <EyeOff aria-hidden="true" className="size-3.5" />
                        <span>Hide token</span>
                      </>
                    ) : (
                      <>
                        <Eye aria-hidden="true" className="size-3.5" />
                        <span>Reveal token</span>
                      </>
                    )}
                  </button>
                </div>

                <p className="text-xs leading-relaxed text-zinc-500">
                  Run this once on the Windows PC (with SumatraPDF installed) or Raspberry Pi (with CUPS) connected to your printer:
                </p>

                <div className="space-y-2.5">
                  <div className="el-surface-muted p-3">
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="text-xs font-semibold text-zinc-900">
                        Windows PowerShell
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCopy("win", winCmd)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-zinc-700 hover:text-zinc-950"
                      >
                        {copiedId === "win" ? (
                          <Check aria-hidden="true" className="size-3.5 text-emerald-600" />
                        ) : (
                          <Copy aria-hidden="true" className="size-3.5" />
                        )}
                        <span>{copiedId === "win" ? "Copied" : "Copy"}</span>
                      </button>
                    </div>
                    <code className="block break-all font-mono text-[11px] text-zinc-700">
                      {revealSecret
                        ? winCmd
                        : `$env:KIOSK_SERVER_URL="${origin}"; $env:KIOSK_AGENT_SECRET="••••••••"; node agent/kiosk-agent.mjs`}
                    </code>
                  </div>

                  <div className="el-surface-muted p-3">
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="text-xs font-semibold text-zinc-900">
                        Raspberry Pi / Linux
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCopy("pi", piCmd)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-zinc-700 hover:text-zinc-950"
                      >
                        {copiedId === "pi" ? (
                          <Check aria-hidden="true" className="size-3.5 text-emerald-600" />
                        ) : (
                          <Copy aria-hidden="true" className="size-3.5" />
                        )}
                        <span>{copiedId === "pi" ? "Copied" : "Copy"}</span>
                      </button>
                    </div>
                    <code className="block break-all font-mono text-[11px] text-zinc-700">
                      {revealSecret
                        ? piCmd
                        : `KIOSK_SERVER_URL="${origin}" KIOSK_AGENT_SECRET="••••••••" node agent/kiosk-agent.mjs`}
                    </code>
                  </div>
                </div>
              </section>
            </div>
          ) : null}
        </div>
      </div>
    </MotionConfig>
  );
}
