"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  ArrowLeft,
  Download,
  ExternalLink,
  RefreshCw,
  Terminal,
} from "lucide-react";
import {
  formatMs,
  PhasePill,
  SESSION_TABS,
  SessionCodeAndDiffPanel,
  SessionFilesPanel,
  SessionOverviewAndModels,
  SessionPromptInspector,
  SessionWaterfallPanel,
  type SessionDetailData,
  type SessionDiffBundleItem,
  type SessionTabId,
} from "@/components/SessionInspectorPanels";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

const ACTIVE_PHASES = new Set([
  "QUEUED",
  "PREFLIGHT",
  "PLAN",
  "PROVISION_DB",
  "BOOT_SANDBOX",
  "GENERATE_CODE",
  "GATE_CHECK",
  "REPAIR",
]);

export default function SessionDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const [authorized, setAuthorized] = useState(false);
  const [data, setData] = useState<SessionDetailData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<SessionTabId>("overview");
  const tabRefs = useRef<Record<SessionTabId, HTMLButtonElement | null>>({
    overview: null,
    prompts: null,
    code: null,
    files: null,
    waterfall: null,
  });

  const loadSession = useCallback(async () => {
    if (!params.id) return;
    setLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/sessions/${encodeURIComponent(params.id)}`, {
        credentials: "include",
      });
      if (res.status === 401) {
        router.replace("/");
        return;
      }
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setError(err.error ?? "Session not found.");
        return;
      }
      setError(null);
      setData((await res.json()) as SessionDetailData);
    } catch {
      setError("Network error talking to Session Inspector API.");
    } finally {
      setLoading(false);
    }
  }, [params.id, router]);

  useEffect(() => {
    void (async () => {
      const authRes = await fetch(`${API_URL}/api/auth/me`, { credentials: "include" });
      if (!authRes.ok) {
        router.replace("/");
        return;
      }
      const auth = (await authRes.json()) as { authenticated: boolean };
      if (!auth.authenticated) {
        router.replace("/");
        return;
      }
      setAuthorized(true);
      await loadSession();
    })();
  }, [router, loadSession]);

  const currentPhase = data?.session.phase ?? "";
  useEffect(() => {
    if (!authorized || !ACTIVE_PHASES.has(currentPhase)) return;
    const timer = setInterval(() => {
      void loadSession();
    }, 5000);
    return () => clearInterval(timer);
  }, [authorized, currentPhase, loadSession]);

  function handleExportBundle() {
    if (!data) return;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `session-${data.session.id}-debug.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleSelectDiffPair(
    from: string,
    to: string,
  ): Promise<SessionDiffBundleItem | null> {
    if (!params.id) return null;
    const qs = new URLSearchParams();
    if (from) qs.set("from", from);
    if (to) qs.set("to", to);
    const res = await fetch(
      `${API_URL}/api/sessions/${encodeURIComponent(params.id)}/diff?${qs.toString()}`,
      { credentials: "include" },
    );
    if (!res.ok) return null;
    return (await res.json()) as SessionDiffBundleItem;
  }

  async function handleLoadFile(
    path: string,
  ): Promise<{ content?: string; error?: string }> {
    if (!params.id) return { error: "Missing session id" };
    const res = await fetch(
      `${API_URL}/api/sessions/${encodeURIComponent(params.id)}/file?path=${encodeURIComponent(path)}`,
      { credentials: "include" },
    );
    return (await res.json().catch(() => ({ error: "Read failed" }))) as {
      content?: string;
      error?: string;
    };
  }

  if (!authorized || (loading && !data)) {
    return (
      <div className="min-h-screen bg-[#08090B] text-neutral-400 flex items-center justify-center text-xs">
        Loading full session inspector...
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="min-h-screen bg-[#08090B] text-[#F5F3EF] flex flex-col items-center justify-center gap-4 p-6">
        <p className="text-sm text-rose-300">{error ?? "Session not available."}</p>
        <Link
          href="/session"
          className="px-4 py-2 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold"
        >
          Back to All Sessions
        </Link>
      </div>
    );
  }

  const distinctModelsCount = new Set(
    data.modelBreakdown.map((m) => `${m.provider}/${m.model}`),
  ).size;

  return (
    <div className="min-h-screen bg-[#08090B] text-[#F5F3EF] flex flex-col">
      <header className="border-b border-[#1B1E24] px-6 py-4 bg-[#0F1115]/90 backdrop-blur">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <Link
              href="/session"
              className="p-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-neutral-300 hover:text-white transition"
              aria-label="Back to sessions list"
            >
              <ArrowLeft className="w-4 h-4" />
            </Link>
            <div className="w-8 h-8 rounded-lg bg-[#FFC900] text-[#08090B] flex items-center justify-center shrink-0">
              <Terminal className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-base font-semibold text-[#F5F3EF] truncate">
                  {data.project?.name ?? data.session.appSpec?.appName ?? data.session.id}
                </h1>
                <PhasePill phase={data.session.phase} />
              </div>
              <p className="text-[11px] font-mono text-neutral-400 truncate">
                Session: {data.session.id} · Trace: {data.session.traceId} · Owner:{" "}
                {data.session.ownerEmail ?? "anonymous"}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            {data.project && (
              <Link
                href={`/workspace/${data.project.id}`}
                className="px-3 py-1.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-neutral-200 hover:border-[#FFC900]/50 inline-flex items-center gap-1.5"
              >
                Open Workspace
                <ExternalLink className="w-3 h-3" />
              </Link>
            )}
            <button
              type="button"
              onClick={handleExportBundle}
              className="px-3 py-1.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-neutral-200 hover:border-[#FFC900]/50 inline-flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5 text-[#FFC900]" />
              Export JSON
            </button>
            <button
              type="button"
              onClick={() => void loadSession()}
              disabled={loading}
              className="px-3 py-1.5 rounded-lg bg-[#FFC900] text-[#08090B] font-semibold hover:brightness-110 inline-flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-6 py-6 space-y-6">
        {/* Session Summary KPIs */}
        <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          {[
            { label: "Wall Latency", value: formatMs(data.summary.wallDurationMs) },
            {
              label: "Prompt / Output Tokens",
              value: `${data.summary.promptTokens.toLocaleString()} / ${data.summary.completionTokens.toLocaleString()}`,
            },
            {
              label: "Metered Credits",
              value: `${data.summary.totalCredits.toFixed(3)} cr`,
            },
            { label: "Models Used", value: String(distinctModelsCount) },
            {
              label: "LLM / Tool Calls",
              value: `${data.summary.llmCalls} / ${data.summary.toolCalls}`,
            },
            {
              label: "Gates / Rollbacks",
              value: `${data.summary.gateChecks} / ${data.summary.rollbacks}`,
            },
          ].map((kpi) => (
            <div
              key={kpi.label}
              className="rounded-xl border border-[#1B1E24] bg-[#0F1115] p-3.5 space-y-1"
            >
              <p className="text-[11px] text-neutral-400">{kpi.label}</p>
              <p className="text-sm font-semibold font-mono text-[#F5F3EF] truncate">
                {kpi.value}
              </p>
            </div>
          ))}
        </section>

        {/* Accessible Tabs (Modern Web Guidance) */}
        <div
          role="tablist"
          aria-label="Session debug sections"
          className="flex overflow-x-auto border-b border-[#1B1E24] gap-1"
        >
          {SESSION_TABS.map((tab, idx) => {
            const Icon = tab.icon;
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[tab.id] = el;
                }}
                id={`tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(e) => {
                  let targetIdx: number | null = null;
                  if (e.key === "ArrowRight") targetIdx = (idx + 1) % SESSION_TABS.length;
                  else if (e.key === "ArrowLeft")
                    targetIdx = (idx - 1 + SESSION_TABS.length) % SESSION_TABS.length;
                  else if (e.key === "Home") targetIdx = 0;
                  else if (e.key === "End") targetIdx = SESSION_TABS.length - 1;
                  if (targetIdx !== null) {
                    e.preventDefault();
                    const nextTab = SESSION_TABS[targetIdx]!;
                    setActiveTab(nextTab.id);
                    tabRefs.current[nextTab.id]?.focus();
                  }
                }}
                className={`relative shrink-0 px-4 py-2.5 text-xs font-medium inline-flex items-center gap-2 transition border-b-2 ${
                  selected
                    ? "border-[#FFC900] text-[#FFC900]"
                    : "border-transparent text-neutral-400 hover:text-neutral-200"
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <div
          role="tabpanel"
          aria-labelledby={`tab-${activeTab}`}
          tabIndex={0}
          className="focus:outline-none"
        >
          {activeTab === "overview" && <SessionOverviewAndModels data={data} />}
          {activeTab === "prompts" && <SessionPromptInspector data={data} />}
          {activeTab === "code" && (
            <SessionCodeAndDiffPanel data={data} onSelectDiffPair={handleSelectDiffPair} />
          )}
          {activeTab === "files" && (
            <SessionFilesPanel data={data} onLoadFile={handleLoadFile} />
          )}
          {activeTab === "waterfall" && <SessionWaterfallPanel data={data} />}
        </div>
      </main>
    </div>
  );
}
