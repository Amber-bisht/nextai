"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  Cpu,
  RefreshCw,
  Search,
} from "lucide-react";
import { BrandLogoMark, CreditsCoinIcon } from "@/components/BrandLogo";
import { formatMs, PhasePill } from "@/components/SessionInspectorPanels";
import { apiFetch, fetchAuthStatus } from "@/lib/api";

interface SessionListItem {
  id: string;
  ownerEmail?: string;
  prompt: string;
  appName?: string;
  phase: string;
  sandboxState: string;
  projectId?: string;
  projectName?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  creditsUsed: number;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  updatedAt: string;
  models: string[];
  llmCalls: number;
  toolCalls: number;
  errorSpans: number;
}

interface SessionsListResponse {
  sessions: SessionListItem[];
  stats: {
    totalSessions: number;
    activeCount: number;
    readyCount: number;
    failedCount: number;
    totalTokens: number;
    totalCredits: number;
    distinctModels: string[];
  };
}

export default function SessionsIndexPage() {
  const router = useRouter();
  const [authorized, setAuthorized] = useState(false);
  const [userEmail, setUserEmail] = useState<string | null>(null);
  // Admins see every run (and the owner column); everyone else only their own runs (API-scoped).
  const [isAdmin, setIsAdmin] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const [data, setData] = useState<SessionsListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [phaseFilter, setPhaseFilter] = useState("ALL");
  const [modelFilter, setModelFilter] = useState("ALL");
  const [autoRefresh, setAutoRefresh] = useState(false);

  const loadSessions = useCallback(
    async (opts?: { q?: string; phase?: string; model?: string; background?: boolean }) => {
      // Auto-refresh never overlaps a running request; an explicit load replaces it.
      if (opts?.background && inFlight.current) return;
      inFlight.current?.abort();
      const controller = new AbortController();
      inFlight.current = controller;
      setLoading(true);
      const qs = new URLSearchParams();
      if (opts?.q?.trim()) qs.set("q", opts.q.trim());
      if (opts?.phase && opts.phase !== "ALL") qs.set("phase", opts.phase);
      if (opts?.model && opts.model !== "ALL") qs.set("model", opts.model);
      qs.set("limit", "60");

      const res = await apiFetch<SessionsListResponse>(`/api/sessions?${qs.toString()}`, {
        signal: controller.signal,
        fallbackError: "Could not load sessions.",
      });
      if (res.aborted || controller.signal.aborted) return;
      inFlight.current = null;
      setLoading(false);
      if (res.status === 401) {
        router.replace("/");
        return;
      }
      if (!res.ok || !res.data) {
        setLoadError(res.error);
        return;
      }
      setLoadError(null);
      setData(res.data);
    },
    [router],
  );

  useEffect(() => {
    const controller = new AbortController();
    void fetchAuthStatus(controller.signal).then((auth) => {
      if (controller.signal.aborted) return;
      if (!auth?.authenticated) {
        router.replace("/");
        return;
      }
      setUserEmail(auth.user?.email ?? null);
      setIsAdmin(Boolean(auth.isAdmin));
      setAuthorized(true);
      void loadSessions();
    });
    return () => {
      controller.abort();
      inFlight.current?.abort();
    };
  }, [router, loadSessions]);

  useEffect(() => {
    if (!authorized || !autoRefresh) return;
    const id = setInterval(() => {
      if (document.hidden) return;
      void loadSessions({ q: query, phase: phaseFilter, model: modelFilter, background: true });
    }, 5000);
    return () => clearInterval(id);
  }, [authorized, autoRefresh, loadSessions, query, phaseFilter, modelFilter]);

  if (!authorized) {
    return (
      <div className="min-h-screen bg-[#08090B] text-neutral-400 flex items-center justify-center text-xs">
        Checking session authorization...
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#08090B] text-[#F5F3EF] flex flex-col">
      <header className="border-b border-[#1B1E24] px-6 py-4 bg-[#0F1115]/80 backdrop-blur">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Link
              href="/dashboard"
              className="p-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-neutral-300 hover:text-white transition"
              aria-label="Back to dashboard"
            >
              <ArrowLeft className="w-4 h-4" />
            </Link>
            <BrandLogoMark size={32} />
            <div>
              <h1 className="text-base font-semibold text-[#F5F3EF]">
                Session &amp; Trace Debugger
              </h1>
              <p className="text-xs text-neutral-400">
                {isAdmin
                  ? "Cross-session inspection (admin): prompts, models, latency, credits, code & diffs"
                  : "Your runs: prompts, models, latency, credits, code & diffs"}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 text-xs">
            <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-neutral-300 cursor-pointer">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
                className="accent-[#FFC900]"
              />
              Auto-refresh (5s)
            </label>
            <button
              type="button"
              onClick={() => void loadSessions({ q: query, phase: phaseFilter, model: modelFilter })}
              disabled={loading}
              className="px-3 py-1.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-neutral-200 hover:border-[#FFC900]/50 inline-flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>
            {userEmail && (
              <span className="px-3 py-1.5 rounded-full border border-[#1B1E24] bg-[#08090B] text-neutral-400 font-mono text-[11px]">
                {userEmail}
              </span>
            )}
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-6 py-6 space-y-6">
        {/* Global KPI Strip */}
        <section className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
          {[
            { label: "Visible Sessions", value: String(data?.stats.totalSessions ?? 0) },
            { label: "Active Builds", value: String(data?.stats.activeCount ?? 0) },
            { label: "Ready", value: String(data?.stats.readyCount ?? 0) },
            { label: "Failed", value: String(data?.stats.failedCount ?? 0) },
            {
              label: "Total Tokens",
              value: (data?.stats.totalTokens ?? 0).toLocaleString(),
            },
            {
              label: "Total Credits",
              value: `${(data?.stats.totalCredits ?? 0).toFixed(2)} cr`,
            },
          ].map((kpi) => (
            <div
              key={kpi.label}
              className="rounded-xl border border-[#1B1E24] bg-[#0F1115] p-3.5 space-y-1"
            >
              <p className="text-[11px] text-neutral-400">{kpi.label}</p>
              <p className="text-base font-semibold font-mono text-[#F5F3EF]">{kpi.value}</p>
            </div>
          ))}
        </section>

        {loadError && (
          <p
            role="alert"
            className="text-xs text-rose-300 bg-rose-950/60 border border-rose-500/40 rounded-lg px-3 py-2"
          >
            {loadError}
          </p>
        )}

        {/* Search & Filters */}
        <search>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void loadSessions({ q: query, phase: phaseFilter, model: modelFilter });
            }}
            className="rounded-xl border border-[#1B1E24] bg-[#0F1115] p-3.5 flex flex-wrap items-end gap-3 text-xs"
          >
            <div className="flex-1 min-w-[220px] space-y-1">
              <label htmlFor="session-search" className="block text-[11px] text-neutral-400">
                {isAdmin
                  ? "Search run ID, prompt, project, owner email, or error"
                  : "Search run ID, prompt, project, or error"}
              </label>
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  id="session-search"
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="e.g. run-..., stripe, failed, user@gmail.com"
                  className="w-full pl-8 pr-3 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-[#F5F3EF] placeholder:text-neutral-600 focus:outline-none focus:border-[#FFC900]"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="phase-filter" className="block text-[11px] text-neutral-400">
                Phase
              </label>
              <select
                id="phase-filter"
                value={phaseFilter}
                onChange={(e) => {
                  const val = e.target.value;
                  setPhaseFilter(val);
                  void loadSessions({ q: query, phase: val, model: modelFilter });
                }}
                className="px-3 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
              >
                <option value="ALL">All Phases</option>
                <option value="ACTIVE">Active Running</option>
                <option value="HITL">Awaiting Input (HITL)</option>
                <option value="READY">READY</option>
                <option value="FAILED">FAILED</option>
              </select>
            </div>

            <div className="space-y-1 min-w-[200px]">
              <label htmlFor="model-filter" className="block text-[11px] text-neutral-400">
                Model Used
              </label>
              <select
                id="model-filter"
                value={modelFilter}
                onChange={(e) => {
                  const val = e.target.value;
                  setModelFilter(val);
                  void loadSessions({ q: query, phase: phaseFilter, model: val });
                }}
                className="w-full px-3 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] font-mono text-xs text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
              >
                <option value="ALL">All Models</option>
                {(data?.stats.distinctModels ?? []).map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="submit"
              className="px-4 py-2 rounded-lg bg-[#FFC900] text-[#08090B] font-semibold hover:brightness-110 transition"
            >
              Search
            </button>
          </form>
        </search>

        {/* Responsive Sessions Table */}
        <section className="rounded-xl border border-[#1B1E24] bg-[#0F1115] overflow-hidden">
          <div
            tabIndex={0}
            role="region"
            aria-labelledby="all-sessions-caption"
            className="overflow-x-auto max-h-[68vh]"
          >
            <table className="w-full text-left border-collapse text-xs">
              <caption
                id="all-sessions-caption"
                className="px-4 py-3 text-left text-xs font-medium text-neutral-400 border-b border-[#1B1E24]"
              >
                {isAdmin ? "All Recorded Runs & Sessions" : "Your Runs & Sessions"} (
                {data?.sessions.length ?? 0})
              </caption>
              <thead className="sticky top-0 bg-[#08090B] z-10 border-b border-[#1B1E24] text-[11px] text-neutral-400">
                <tr>
                  <th scope="col" className="px-3.5 py-2.5 font-medium whitespace-nowrap">Session / Prompt</th>
                  {isAdmin && (
                    <th scope="col" className="px-3.5 py-2.5 font-medium whitespace-nowrap">Owner</th>
                  )}
                  <th scope="col" className="px-3.5 py-2.5 font-medium whitespace-nowrap">Phase</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium whitespace-nowrap">Models</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium whitespace-nowrap">LLM / Tools</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium whitespace-nowrap">Tokens</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium whitespace-nowrap">Credits</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium whitespace-nowrap">Latency</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium whitespace-nowrap">Actions</th>
                </tr>
              </thead>
              <tbody>
                {loading && !data ? (
                  <tr>
                    <td colSpan={isAdmin ? 9 : 8} className="px-4 py-10 text-center text-neutral-400">
                      Loading sessions...
                    </td>
                  </tr>
                ) : !data || data.sessions.length === 0 ? (
                  <tr>
                    <td colSpan={isAdmin ? 9 : 8} className="px-4 py-10 text-center text-neutral-500">
                      No matching sessions found.
                    </td>
                  </tr>
                ) : (
                  data.sessions.map((s) => {
                    const wallMs = s.finishedAt ? s.finishedAt - s.startedAt : undefined;
                    return (
                      <tr
                        key={s.id}
                        className="border-b border-[#1B1E24]/70 hover:bg-[#1B1E24]/35 transition"
                      >
                        <th scope="row" className="px-3.5 py-3 font-normal max-w-xs">
                          <Link
                            href={`/session/${s.id}`}
                            className="font-mono text-[#FFC900] hover:underline font-medium block truncate"
                          >
                            {s.projectName ?? s.appName ?? s.id}
                          </Link>
                          <p className="text-[11px] font-mono text-neutral-500 truncate">{s.id}</p>
                          <p className="text-xs text-neutral-300 truncate mt-0.5">{s.prompt}</p>
                        </th>
                        {isAdmin && (
                          <td className="px-3.5 py-3 font-mono text-[11px] text-neutral-300 whitespace-nowrap">
                            {s.ownerEmail ?? "anonymous"}
                          </td>
                        )}
                        <td className="px-3.5 py-3 whitespace-nowrap">
                          <PhasePill phase={s.phase} />
                          <div className="text-[10px] font-mono text-neutral-500 mt-1">
                            VM: {s.sandboxState}
                          </div>
                        </td>
                        <td className="px-3.5 py-3 max-w-[220px]">
                          {s.models.length === 0 ? (
                            <span className="text-neutral-500">—</span>
                          ) : (
                            <div className="flex flex-wrap gap-1">
                              {s.models.slice(0, 3).map((m) => (
                                <span
                                  key={m}
                                  className="px-1.5 py-0.5 rounded bg-[#08090B] border border-[#1B1E24] text-[10px] font-mono text-sky-300 truncate max-w-[200px]"
                                >
                                  <Cpu className="w-2.5 h-2.5 inline mr-1" />
                                  {m}
                                </span>
                              ))}
                              {s.models.length > 3 && (
                                <span className="text-[10px] text-neutral-400 font-mono">
                                  +{s.models.length - 3}
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="px-3.5 py-3 font-mono text-neutral-300 whitespace-nowrap">
                          <span>
                            <Activity className="w-3 h-3 inline text-[#FFC900] mr-1" />
                            {s.llmCalls} / {s.toolCalls}
                          </span>
                          {s.errorSpans > 0 && (
                            <div className="text-[10px] text-rose-300">
                              {s.errorSpans} error span(s)
                            </div>
                          )}
                        </td>
                        <td className="px-3.5 py-3 font-mono text-neutral-300 whitespace-nowrap">
                          {s.totalTokens.toLocaleString()}
                        </td>
                        <td className="px-3.5 py-3 font-mono text-[#FFC900] whitespace-nowrap">
                          <span className="inline-flex items-center gap-1.5">
                            <CreditsCoinIcon size={14} />
                            {s.creditsUsed.toFixed(3)}
                          </span>
                        </td>
                        <td className="px-3.5 py-3 font-mono text-neutral-300 whitespace-nowrap">
                          <div>{formatMs(wallMs)}</div>
                          <div className="text-[10px] text-neutral-500">
                            {new Date(s.updatedAt).toLocaleString()}
                          </div>
                        </td>
                        <td className="px-3.5 py-3 whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <Link
                              href={`/session/${s.id}`}
                              className="px-2.5 py-1.5 rounded-lg bg-[#FFC900] text-[#08090B] font-semibold text-[11px] hover:brightness-110 inline-flex items-center gap-1"
                            >
                              Inspect
                              <ArrowUpRight className="w-3 h-3" />
                            </Link>
                            {s.projectId && (
                              <Link
                                href={`/workspace/${s.projectId}`}
                                className="px-2 py-1.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-neutral-300 hover:text-white text-[11px]"
                              >
                                Workspace
                              </Link>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      </main>
    </div>
  );
}
