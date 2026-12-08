"use client";

import { useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  Cpu,
  FileCode2,
  FileDiff,
  GitBranch,
  Layers,
  MessageSquareCode,
  Search,
  Wrench,
  XCircle,
} from "lucide-react";
import { DiffPatchView, INSPECTOR_DIFF_TONES } from "@/components/DiffPatchView";

export interface SessionModelMetric {
  role: string;
  provider: string;
  model: string;
  calls: number;
  errors: number;
  fallbacks: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  credits: number;
  totalLatencyMs: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  maxLatencyMs: number;
  avgTtftMs: number | null;
}

export interface RouterAttemptView {
  provider: string;
  model: string;
  keyIndex: number;
  status: string;
  httpStatus?: number;
  durationMs: number;
  ttftMs?: number;
  error?: string;
}

export interface SessionMessageView {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; name: string; arguments: string }>;
}

export interface SessionSpanItem {
  id: string;
  runId: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  kind: "PHASE" | "LLM_CALL" | "TOOL_CALL" | "GATE" | "SANDBOX" | "ROLLBACK";
  name: string;
  phase?: string;
  status: "OK" | "ERROR" | "CANCELLED";
  provider?: string;
  model?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  credits: number;
  durationMs: number;
  error?: string;
  startedAt: string;
  finishedAt?: string;
  attributes?: Record<string, unknown>;
}

export interface SessionDiffFile {
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
  patch: string;
}

export interface SessionDiffBundleItem {
  fromHash: string;
  toHash: string;
  files: SessionDiffFile[];
}

export interface SessionDetailData {
  session: {
    id: string;
    traceId: string;
    ownerEmail?: string;
    prompt: string;
    pendingFollowUpPrompt?: string;
    phase: string;
    sandboxState: string;
    design?: Record<string, unknown>;
    envKeys: string[];
    assets: string[];
    clarifyingQuestions?: Array<{ id: string; question: string; why: string; type: string }>;
    clarificationAnswers?: Record<string, string>;
    pendingConfirmation?: { reason: string; severity: string };
    appSpec?: {
      appName: string;
      summary: string;
      routes: string[];
      apiRoutes: string[];
      dbTables: string[];
      prismaSchema?: string;
      storageBuckets?: string[];
      packages?: string[];
      implementationPlan?: string[];
      envSpecs?: Array<{
        name: string;
        valueType: string;
        required: boolean;
        description: string;
      }>;
    };
    checkpoints: string[];
    attempts: Array<{
      attempt: number;
      failedGate: string;
      errorCount: number;
      errorHash: string;
      rootCauseSummary: string;
      targetFiles: string[];
      minimalFixHint: string;
    }>;
    events: Array<{ id?: string; timestamp: string; phase: string; message: string }>;
    conversationTurns: Array<{
      id: string;
      timestamp: string;
      mode: string;
      prompt: string;
      summary: string;
      routes: string[];
      filesChanged: string[];
      checkpoint?: string;
      status: string;
      creditsUsed: number;
    }>;
    previewUrl?: string;
    error?: string;
    migrationApplied?: boolean;
    migrationError?: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    creditsUsed: number;
    startedAt: number;
    finishedAt?: number;
    lastActivityAt?: number;
    durationMs: number;
  };
  project: {
    id: string;
    name: string;
    status: string;
    repoUrl?: string;
    vercelDeployUrl?: string;
    githubRepoName?: string;
    supabaseProjectName?: string;
  } | null;
  summary: {
    traceId?: string;
    spanCount: number;
    llmCalls: number;
    toolCalls: number;
    gateChecks: number;
    rollbacks: number;
    errorSpans: number;
    totalDurationMs: number;
    wallDurationMs: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    totalCredits: number;
  };
  modelBreakdown: SessionModelMetric[];
  systemPrompts: Record<string, string>;
  spans: SessionSpanItem[];
  usageEvents: Array<{
    id: string;
    kind: string;
    provider?: string;
    model?: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    credits: number;
    createdAt: string;
  }>;
  files: string[];
  fileSource: "sandbox" | "snapshot" | "none";
  gitCheckpoints: Array<{ hash: string; shortHash: string; message: string; timestamp: string }>;
  diffs: SessionDiffBundleItem[];
  diffSource: "sandbox" | "snapshot" | "none";
}

export function formatMs(ms?: number | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function PhasePill({ phase }: { phase: string }) {
  const tone =
    phase === "READY"
      ? "border-emerald-500/40 bg-emerald-950/60 text-emerald-300"
      : phase === "FAILED"
        ? "border-rose-500/40 bg-rose-950/60 text-rose-300"
        : phase.startsWith("AWAITING_")
          ? "border-[#FFC900]/40 bg-[#FFC900]/15 text-[#FFC900]"
          : "border-sky-500/40 bg-sky-950/60 text-sky-300";

  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[11px] font-mono ${tone}`}>
      {phase}
    </span>
  );
}

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      className="inline-flex items-center gap-1 px-2 py-1 rounded border border-[#1B1E24] bg-[#08090B] text-[11px] text-neutral-300 hover:text-[#F5F3EF] hover:border-neutral-600 transition"
    >
      {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
      <span>{copied ? "Copied" : label}</span>
    </button>
  );
}

export function SessionOverviewAndModels({ data }: { data: SessionDetailData }) {
  const { session, modelBreakdown, usageEvents } = data;

  return (
    <div className="space-y-6">
      {(session.error || session.migrationError) && (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/40 bg-rose-950/40 p-4 space-y-2 text-xs"
        >
          {session.error && (
            <div>
              <p className="font-semibold text-rose-300 flex items-center gap-1.5">
                <XCircle className="w-4 h-4" /> Run Error
              </p>
              <pre className="mt-1.5 whitespace-pre-wrap font-mono text-[11px] text-rose-200">
                {session.error}
              </pre>
            </div>
          )}
          {session.migrationError && (
            <div>
              <p className="font-semibold text-amber-300">Migration Warning / Error</p>
              <pre className="mt-1 whitespace-pre-wrap font-mono text-[11px] text-amber-200">
                {session.migrationError}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* User Prompts & Architectural Spec */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="rounded-xl border border-[#1B1E24] bg-[#0F1115] p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#FFC900] flex items-center gap-1.5">
              <MessageSquareCode className="w-3.5 h-3.5" />
              User Prompt &amp; Clarifications
            </h2>
            <CopyButton value={session.prompt} label="Copy prompt" />
          </div>
          <pre className="whitespace-pre-wrap rounded-lg border border-[#1B1E24] bg-[#08090B] p-3 text-xs text-[#F5F3EF] leading-relaxed font-sans">
            {session.prompt}
          </pre>
          {session.pendingFollowUpPrompt && (
            <div className="space-y-1">
              <p className="text-[11px] text-neutral-400">Latest Follow-Up Prompt</p>
              <pre className="whitespace-pre-wrap rounded-lg border border-[#1B1E24] bg-[#08090B] p-2.5 text-xs text-neutral-200 font-sans">
                {session.pendingFollowUpPrompt}
              </pre>
            </div>
          )}
          {session.clarificationAnswers && Object.keys(session.clarificationAnswers).length > 0 && (
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium text-neutral-400">Clarification Answers</p>
              <dl className="grid grid-cols-1 gap-1.5 text-xs">
                {Object.entries(session.clarificationAnswers).map(([k, v]) => (
                  <div
                    key={k}
                    className="rounded border border-[#1B1E24] bg-[#08090B] px-2.5 py-1.5 flex items-start justify-between gap-3"
                  >
                    <dt className="font-mono text-[11px] text-neutral-400">{k}</dt>
                    <dd className="text-neutral-200 text-right">{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
          {session.envKeys.length > 0 && (
            <div className="space-y-1">
              <p className="text-[11px] font-medium text-neutral-400">
                Configured Env Key Names (values redacted / never exposed)
              </p>
              <div className="flex flex-wrap gap-1.5">
                {session.envKeys.map((k) => (
                  <span
                    key={k}
                    className="px-2 py-0.5 rounded border border-[#1B1E24] bg-[#08090B] text-[11px] font-mono text-emerald-300"
                  >
                    {k}
                  </span>
                ))}
              </div>
            </div>
          )}
        </section>

        <section className="rounded-xl border border-[#1B1E24] bg-[#0F1115] p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#FFC900] flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5" />
              Planned AppSpec
            </h2>
            {session.appSpec && (
              <CopyButton value={JSON.stringify(session.appSpec, null, 2)} label="Copy JSON" />
            )}
          </div>
          {!session.appSpec ? (
            <p className="text-xs text-neutral-500">No architecture plan generated yet.</p>
          ) : (
            <div className="space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono font-semibold text-[#F5F3EF]">
                  {session.appSpec.appName}
                </span>
                <span className="text-[11px] text-neutral-400">
                  {session.appSpec.routes.length} routes · {session.appSpec.apiRoutes.length} APIs ·{" "}
                  {session.appSpec.dbTables.length} DB models
                </span>
              </div>
              <p className="text-neutral-300 leading-relaxed">{session.appSpec.summary}</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                <div className="rounded-lg border border-[#1B1E24] bg-[#08090B] p-2.5">
                  <p className="text-neutral-400 mb-1">Routes</p>
                  <p className="font-mono text-neutral-200 break-words">
                    {session.appSpec.routes.join(", ") || "—"}
                  </p>
                </div>
                <div className="rounded-lg border border-[#1B1E24] bg-[#08090B] p-2.5">
                  <p className="text-neutral-400 mb-1">API Routes</p>
                  <p className="font-mono text-neutral-200 break-words">
                    {session.appSpec.apiRoutes.join(", ") || "—"}
                  </p>
                </div>
              </div>
              {session.appSpec.envSpecs && session.appSpec.envSpecs.length > 0 && (
                <div className="rounded-lg border border-[#1B1E24] bg-[#08090B] p-2.5 space-y-1">
                  <p className="text-[11px] text-neutral-400">Declared Typed envSpecs</p>
                  <div className="flex flex-wrap gap-1.5">
                    {session.appSpec.envSpecs.map((spec) => (
                      <span
                        key={spec.name}
                        className="text-[11px] font-mono px-2 py-0.5 rounded border border-[#1B1E24] bg-[#0F1115] text-neutral-200"
                      >
                        {spec.name}: {spec.valueType}
                        {spec.required ? "*" : ""}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      {/* Model, Latency & Credit Breakdown */}
      <section className="rounded-xl border border-[#1B1E24] bg-[#0F1115] overflow-hidden">
        <div
          tabIndex={0}
          role="region"
          aria-labelledby="model-breakdown-caption"
          className="overflow-x-auto max-h-[420px]"
        >
          <table className="w-full text-left border-collapse text-xs">
            <caption
              id="model-breakdown-caption"
              className="px-4 py-3 text-left text-xs font-semibold text-[#F5F3EF] border-b border-[#1B1E24] bg-[#0F1115]"
            >
              Models, Latency &amp; Credit Breakdown ({modelBreakdown.length} role/model pairs)
            </caption>
            <thead className="sticky top-0 bg-[#08090B] z-10 border-b border-[#1B1E24] text-[11px] text-neutral-400">
              <tr>
                <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Role</th>
                <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Provider / Model</th>
                <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Calls</th>
                <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Errors / Fallbacks</th>
                <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Avg Latency</th>
                <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">P95 / Max</th>
                <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Avg TTFT</th>
                <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Prompt / Completion Tokens</th>
                <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Credits</th>
              </tr>
            </thead>
            <tbody>
              {modelBreakdown.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-6 text-center text-neutral-500">
                    No LLM calls recorded for this run yet.
                  </td>
                </tr>
              ) : (
                modelBreakdown.map((m) => (
                  <tr
                    key={`${m.role}-${m.provider}-${m.model}`}
                    className="border-b border-[#1B1E24]/70 hover:bg-[#1B1E24]/30"
                  >
                    <th scope="row" className="px-3 py-2.5 font-mono text-[#FFC900] whitespace-nowrap font-medium">
                      {m.role}
                    </th>
                    <td className="px-3 py-2.5 font-mono text-[#F5F3EF] whitespace-nowrap">
                      {m.provider}/{m.model}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-neutral-200 whitespace-nowrap">{m.calls}</td>
                    <td className="px-3 py-2.5 font-mono whitespace-nowrap">
                      <span className={m.errors > 0 ? "text-rose-300" : "text-neutral-400"}>
                        {m.errors} err
                      </span>
                      <span className="text-neutral-600"> / </span>
                      <span className={m.fallbacks > 0 ? "text-amber-300" : "text-neutral-400"}>
                        {m.fallbacks} fb
                      </span>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-neutral-200 whitespace-nowrap">
                      {formatMs(m.avgLatencyMs)}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-neutral-400 whitespace-nowrap">
                      {formatMs(m.p95LatencyMs)} / {formatMs(m.maxLatencyMs)}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-neutral-300 whitespace-nowrap">
                      {formatMs(m.avgTtftMs)}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-neutral-300 whitespace-nowrap">
                      {m.promptTokens.toLocaleString()} + {m.completionTokens.toLocaleString()} ={" "}
                      <span className="text-[#F5F3EF]">{m.totalTokens.toLocaleString()}</span>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[#FFC900] whitespace-nowrap">
                      {m.credits.toFixed(3)} cr
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Usage Ledger + Timeline Events */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="rounded-xl border border-[#1B1E24] bg-[#0F1115] overflow-hidden">
          <div tabIndex={0} role="region" aria-labelledby="usage-ledger-caption" className="overflow-x-auto max-h-80">
            <table className="w-full text-left border-collapse text-xs">
              <caption
                id="usage-ledger-caption"
                className="px-4 py-2.5 text-left text-xs font-medium text-neutral-300 border-b border-[#1B1E24]"
              >
                Credit Ledger ({usageEvents.length} entries)
              </caption>
              <thead className="sticky top-0 bg-[#08090B] border-b border-[#1B1E24] text-[11px] text-neutral-400">
                <tr>
                  <th scope="col" className="px-3 py-2">Kind</th>
                  <th scope="col" className="px-3 py-2">Model</th>
                  <th scope="col" className="px-3 py-2">Tokens</th>
                  <th scope="col" className="px-3 py-2">Credits</th>
                </tr>
              </thead>
              <tbody>
                {usageEvents.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-4 py-5 text-center text-neutral-500">
                      No persistent UsageEvent rows (DB unconfigured or empty).
                    </td>
                  </tr>
                ) : (
                  usageEvents.map((u) => (
                    <tr key={u.id} className="border-b border-[#1B1E24]/60">
                      <td className="px-3 py-2 font-mono text-[#F5F3EF] whitespace-nowrap">{u.kind}</td>
                      <td className="px-3 py-2 font-mono text-neutral-300 whitespace-nowrap">
                        {u.provider && u.model ? `${u.provider}/${u.model}` : "runtime"}
                      </td>
                      <td className="px-3 py-2 font-mono text-neutral-300 whitespace-nowrap">
                        {u.totalTokens > 0
                          ? `${u.promptTokens.toLocaleString()}+${u.completionTokens.toLocaleString()}`
                          : "—"}
                      </td>
                      <td className="px-3 py-2 font-mono text-[#FFC900] whitespace-nowrap">
                        {u.credits.toFixed(3)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="rounded-xl border border-[#1B1E24] bg-[#0F1115] p-4 space-y-2.5 max-h-80 overflow-y-auto">
          <h2 className="text-xs font-semibold text-neutral-300">
            Run Phase Log ({session.events.length} events)
          </h2>
          <div className="space-y-1.5 text-[11px] font-mono">
            {session.events.map((evt, idx) => (
              <div key={evt.id ?? idx} className="leading-relaxed border-b border-[#1B1E24]/50 pb-1">
                <span className="text-neutral-500 mr-1.5">
                  [{new Date(evt.timestamp).toLocaleTimeString()}]
                </span>
                <span className="text-[#FFC900] mr-1.5">{evt.phase}</span>
                <span className="text-neutral-300">{evt.message}</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

export function SessionPromptInspector({ data }: { data: SessionDetailData }) {
  const [roleFilter, setRoleFilter] = useState<string>("ALL");
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const llmSpans = useMemo(() => {
    return data.spans.filter((sp) => {
      if (sp.kind !== "LLM_CALL") return false;
      const role =
        (typeof sp.attributes?.role === "string" ? sp.attributes.role : sp.name.split(":")[0]) ?? "";
      if (roleFilter !== "ALL" && role !== roleFilter) return false;
      if (onlyErrors && sp.status !== "ERROR") return false;
      return true;
    });
  }, [data.spans, roleFilter, onlyErrors]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#1B1E24] bg-[#0F1115] px-4 py-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {["ALL", "planner", "coder", "triage", "fixer"].map((role) => (
            <button
              key={role}
              type="button"
              onClick={() => setRoleFilter(role)}
              className={`px-2.5 py-1 rounded-lg border text-xs font-mono transition ${
                roleFilter === role
                  ? "border-[#FFC900] bg-[#FFC900]/15 text-[#FFC900]"
                  : "border-[#1B1E24] bg-[#08090B] text-neutral-400 hover:text-neutral-200"
              }`}
            >
              {role}
            </button>
          ))}
        </div>
        <label className="inline-flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
          <input
            type="checkbox"
            checked={onlyErrors}
            onChange={(e) => setOnlyErrors(e.target.checked)}
            className="rounded border-[#1B1E24] accent-[#FFC900]"
          />
          Errors only ({llmSpans.filter((s) => s.status === "ERROR").length})
        </label>
      </div>

      {llmSpans.length === 0 ? (
        <div className="rounded-xl border border-[#1B1E24] bg-[#0F1115] p-8 text-center text-xs text-neutral-500">
          No LLM call spans matched the selected filter.
        </div>
      ) : (
        <div className="space-y-3">
          {llmSpans.map((sp, idx) => {
            const isOpen = expanded[sp.id] ?? idx === 0;
            const attrs = sp.attributes ?? {};
            const sysHash =
              typeof attrs.systemPromptHash === "string" ? attrs.systemPromptHash : undefined;
            const sysPrompt =
              (typeof attrs.systemPrompt === "string" ? attrs.systemPrompt : undefined) ??
              (sysHash ? data.systemPrompts[sysHash] : undefined);
            const messages = Array.isArray(attrs.messages)
              ? (attrs.messages as SessionMessageView[])
              : [];
            const responseText =
              typeof attrs.responseText === "string" ? attrs.responseText : undefined;
            const toolCalls = Array.isArray(attrs.toolCalls)
              ? (attrs.toolCalls as Array<{ id: string; name: string; arguments: string }>)
              : [];
            const attempts = Array.isArray(attrs.attempts)
              ? (attrs.attempts as RouterAttemptView[])
              : [];
            const ttftMs = typeof attrs.ttftMs === "number" ? attrs.ttftMs : undefined;
            const fallbackCount =
              typeof attrs.fallbackCount === "number" ? attrs.fallbackCount : 0;

            return (
              <div
                key={sp.id}
                className="rounded-xl border border-[#1B1E24] bg-[#0F1115] overflow-hidden"
              >
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => setExpanded((prev) => ({ ...prev, [sp.id]: !isOpen }))}
                  className="w-full px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-left hover:bg-[#1B1E24]/30 transition"
                >
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    {isOpen ? (
                      <ChevronDown className="w-4 h-4 text-[#FFC900]" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-neutral-500" />
                    )}
                    <span className="font-mono font-semibold text-[#F5F3EF]">{sp.name}</span>
                    {sp.phase && (
                      <span className="text-[11px] font-mono text-neutral-500">[{sp.phase}]</span>
                    )}
                    <span className="px-2 py-0.5 rounded bg-[#08090B] border border-[#1B1E24] text-[11px] font-mono text-sky-300">
                      {sp.provider && sp.model ? `${sp.provider}/${sp.model}` : "failed-before-ok"}
                    </span>
                    {fallbackCount > 0 && (
                      <span className="px-2 py-0.5 rounded bg-amber-950/60 border border-amber-500/40 text-[10px] font-mono text-amber-300">
                        {fallbackCount} retry/fallback
                      </span>
                    )}
                    {sp.status === "ERROR" && (
                      <span className="px-2 py-0.5 rounded bg-rose-950/60 border border-rose-500/40 text-[10px] font-mono text-rose-300">
                        ERROR
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-neutral-300">
                    <span>Latency: {formatMs(sp.durationMs)}</span>
                    {ttftMs !== undefined && <span>TTFT: {formatMs(ttftMs)}</span>}
                    <span>
                      {sp.promptTokens.toLocaleString()}+{sp.completionTokens.toLocaleString()} tok
                    </span>
                    <span className="text-[#FFC900]">{sp.credits.toFixed(3)} cr</span>
                  </div>
                </button>

                {isOpen && (
                  <div className="border-t border-[#1B1E24] p-4 space-y-4 bg-[#08090B]/70 text-xs">
                    {sp.error && (
                      <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 p-2.5 text-rose-200 font-mono text-[11px] whitespace-pre-wrap">
                        {sp.error}
                      </div>
                    )}

                    {attempts.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-[11px] font-semibold text-neutral-400">
                          Router Provider / Key Attempts ({attempts.length})
                        </p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {attempts.map((a, aIdx) => (
                            <div
                              key={aIdx}
                              className={`rounded-lg border px-3 py-2 text-[11px] font-mono space-y-0.5 ${
                                a.status === "OK"
                                  ? "border-emerald-500/30 bg-emerald-950/20 text-emerald-200"
                                  : "border-rose-500/30 bg-rose-950/20 text-rose-200"
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span>
                                  {a.provider}/{a.model} (#{a.keyIndex})
                                </span>
                                <span>
                                  {a.status} {a.httpStatus ? `HTTP ${a.httpStatus}` : ""} ·{" "}
                                  {formatMs(a.durationMs)}
                                </span>
                              </div>
                              {a.error && <p className="text-[10px] text-rose-300 truncate">{a.error}</p>}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {sysPrompt && (
                      <details className="rounded-lg border border-[#1B1E24] bg-[#0F1115] p-3">
                        <summary className="cursor-pointer select-none font-medium text-neutral-300 flex items-center justify-between">
                          <span>System Prompt (hash: {sysHash ?? "inline"})</span>
                          <CopyButton value={sysPrompt} />
                        </summary>
                        <pre className="mt-2.5 whitespace-pre-wrap font-mono text-[11px] text-neutral-300 leading-relaxed max-h-80 overflow-y-auto">
                          {sysPrompt}
                        </pre>
                      </details>
                    )}

                    {messages.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-[11px] font-semibold text-neutral-400">
                          Prompt Context Messages ({messages.length})
                        </p>
                        <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
                          {messages.map((m, mIdx) => (
                            <div
                              key={mIdx}
                              className="rounded-lg border border-[#1B1E24] bg-[#0F1115] p-3 space-y-1.5"
                            >
                              <div className="flex items-center justify-between">
                                <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded bg-[#1B1E24] text-[#FFC900]">
                                  {m.role}
                                  {m.tool_call_id ? ` (${m.tool_call_id})` : ""}
                                </span>
                                {m.content && <CopyButton value={m.content} />}
                              </div>
                              {m.content && (
                                <pre className="whitespace-pre-wrap font-mono text-[11px] text-neutral-200 leading-relaxed">
                                  {m.content}
                                </pre>
                              )}
                              {m.tool_calls && m.tool_calls.length > 0 && (
                                <div className="space-y-1">
                                  {m.tool_calls.map((tc) => (
                                    <pre
                                      key={tc.id}
                                      className="whitespace-pre-wrap font-mono text-[11px] text-sky-300 bg-[#08090B] rounded p-2"
                                    >
                                      {tc.name}({tc.arguments})
                                    </pre>
                                  ))}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {(responseText || toolCalls.length > 0) && (
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <p className="text-[11px] font-semibold text-[#FFC900]">
                            Model Output &amp; Tool Calls
                          </p>
                          {responseText && <CopyButton value={responseText} label="Copy output" />}
                        </div>
                        {responseText && (
                          <pre className="whitespace-pre-wrap rounded-lg border border-[#1B1E24] bg-[#0F1115] p-3 font-mono text-[11px] text-emerald-200 max-h-80 overflow-y-auto">
                            {responseText}
                          </pre>
                        )}
                        {toolCalls.map((tc) => (
                          <div
                            key={tc.id}
                            className="rounded-lg border border-sky-500/30 bg-[#0F1115] p-3 space-y-1"
                          >
                            <div className="flex items-center justify-between">
                              <span className="font-mono text-[11px] text-sky-300 font-semibold">
                                tool_call → {tc.name}
                              </span>
                              <CopyButton value={tc.arguments} label="Copy args" />
                            </div>
                            <pre className="whitespace-pre-wrap font-mono text-[11px] text-neutral-200 max-h-72 overflow-y-auto">
                              {tc.arguments}
                            </pre>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function SessionCodeAndDiffPanel({
  data,
  onSelectDiffPair,
}: {
  data: SessionDetailData;
  onSelectDiffPair: (from: string, to: string) => Promise<SessionDiffBundleItem | null>;
}) {
  const [activeDiff, setActiveDiff] = useState<SessionDiffBundleItem | null>(
    data.diffs[0] ?? null,
  );
  const [selectedFile, setSelectedFile] = useState<string | null>(
    data.diffs[0]?.files[0]?.path ?? null,
  );
  const [fromHash, setFromHash] = useState(data.diffs[0]?.fromHash ?? "");
  const [toHash, setToHash] = useState(data.diffs[0]?.toHash ?? "");
  const [loadingDiff, setLoadingDiff] = useState(false);
  const diffRequestSeq = useRef(0);

  const toolSpans = useMemo(() => data.spans.filter((s) => s.kind === "TOOL_CALL"), [data.spans]);

  const currentDiff = activeDiff ?? data.diffs[0] ?? null;
  const activeDiffFile =
    currentDiff?.files.find((f) => f.path === selectedFile) ?? currentDiff?.files[0] ?? null;

  async function handleFetchDiff(nextFrom: string, nextTo: string) {
    setFromHash(nextFrom);
    setToHash(nextTo);
    setLoadingDiff(true);
    // Only the newest selection may update the view (an older, slower response is dropped).
    const seq = ++diffRequestSeq.current;
    try {
      const res = await onSelectDiffPair(nextFrom, nextTo);
      if (seq !== diffRequestSeq.current) return;
      if (res) {
        setActiveDiff(res);
        setSelectedFile(res.files[0]?.path ?? null);
      }
    } catch {
      // Keep the current diff on a failed request.
    } finally {
      if (seq === diffRequestSeq.current) setLoadingDiff(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Git Checkpoints & Diff Viewer */}
      <section className="rounded-xl border border-[#1B1E24] bg-[#0F1115] overflow-hidden">
        <div className="border-b border-[#1B1E24] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-[#F5F3EF]">
            <GitBranch className="w-4 h-4 text-[#FFC900]" />
            Git Checkpoints ({data.gitCheckpoints.length}) · Source: {data.diffSource}
          </div>
          {data.gitCheckpoints.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <select
                aria-label="From checkpoint"
                value={fromHash}
                onChange={(e) => void handleFetchDiff(e.target.value, toHash)}
                className="px-2 py-1 rounded border border-[#1B1E24] bg-[#08090B] font-mono text-[11px] text-[#F5F3EF]"
              >
                <option value="">Base</option>
                {data.gitCheckpoints.map((cp) => (
                  <option key={cp.hash} value={cp.hash}>
                    {cp.shortHash} — {cp.message.slice(0, 28)}
                  </option>
                ))}
              </select>
              <span className="text-neutral-500">→</span>
              <select
                aria-label="To checkpoint"
                value={toHash}
                onChange={(e) => void handleFetchDiff(fromHash, e.target.value)}
                className="px-2 py-1 rounded border border-[#1B1E24] bg-[#08090B] font-mono text-[11px] text-[#F5F3EF]"
              >
                <option value="">Latest</option>
                {data.gitCheckpoints.map((cp) => (
                  <option key={cp.hash} value={cp.hash}>
                    {cp.shortHash} — {cp.message.slice(0, 28)}
                  </option>
                ))}
              </select>
              {loadingDiff && <span className="text-[11px] text-[#FFC900]">Loading...</span>}
            </div>
          )}
        </div>

        {!currentDiff || currentDiff.files.length === 0 ? (
          <div className="p-8 text-center text-xs text-neutral-500 space-y-1">
            <FileDiff className="w-6 h-6 text-neutral-600 mx-auto" />
            <p>No git file diff recorded for the selected checkpoint pair.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 min-h-[360px]">
            <div className="lg:col-span-4 border-b lg:border-b-0 lg:border-r border-[#1B1E24] p-2 space-y-1 max-h-[480px] overflow-y-auto bg-[#08090B]">
              {currentDiff.files.map((f) => {
                const isSelected = activeDiffFile?.path === f.path;
                return (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => setSelectedFile(f.path)}
                    className={`w-full text-left px-2.5 py-2 rounded-lg text-xs font-mono transition border ${
                      isSelected
                        ? "border-[#FFC900]/40 bg-[#FFC900]/10 text-[#FFC900]"
                        : "border-transparent text-neutral-300 hover:bg-[#0F1115]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate">{f.path}</span>
                      <span className="text-[10px] shrink-0">
                        <span className="text-emerald-400">+{f.additions}</span>{" "}
                        <span className="text-rose-400">-{f.deletions}</span>
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
            <div className="lg:col-span-8 max-h-[480px] overflow-auto bg-[#08090B] p-3 font-mono text-[11px]">
              {activeDiffFile ? (
                <DiffPatchView patch={activeDiffFile.patch} tones={INSPECTOR_DIFF_TONES} />
              ) : null}
            </div>
          </div>
        )}
      </section>

      {/* Tool Calls & Code Writes Log */}
      <section className="rounded-xl border border-[#1B1E24] bg-[#0F1115] p-4 space-y-3">
        <h2 className="text-xs font-semibold text-[#F5F3EF] flex items-center gap-2">
          <Wrench className="w-4 h-4 text-[#FFC900]" />
          Tool Executions ({toolSpans.length})
        </h2>
        {toolSpans.length === 0 ? (
          <p className="text-xs text-neutral-500">No tool calls recorded.</p>
        ) : (
          <div className="space-y-2">
            {toolSpans.map((sp) => {
              const args = typeof sp.attributes?.toolArgs === "string" ? sp.attributes.toolArgs : "";
              const output =
                typeof sp.attributes?.toolOutput === "string" ? sp.attributes.toolOutput : "";
              return (
                <details
                  key={sp.id}
                  className="rounded-lg border border-[#1B1E24] bg-[#08090B] p-3 text-xs"
                >
                  <summary className="cursor-pointer select-none flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-[#F5F3EF] flex items-center gap-2">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] ${
                          sp.status === "OK"
                            ? "bg-emerald-950/60 text-emerald-300"
                            : "bg-rose-950/60 text-rose-300"
                        }`}
                      >
                        {sp.status}
                      </span>
                      <span className="text-[#FFC900]">{sp.name}</span>
                      <span className="text-neutral-500 truncate max-w-md">
                        {args.slice(0, 80)}
                      </span>
                    </span>
                    <span className="font-mono text-[11px] text-neutral-400">
                      {formatMs(sp.durationMs)}
                    </span>
                  </summary>
                  <div className="mt-3 space-y-2 font-mono text-[11px]">
                    {args && (
                      <div>
                        <div className="flex items-center justify-between text-neutral-400 mb-1">
                          <span>Arguments</span>
                          <CopyButton value={args} />
                        </div>
                        <pre className="whitespace-pre-wrap rounded border border-[#1B1E24] bg-[#0F1115] p-2.5 text-neutral-200 max-h-72 overflow-y-auto">
                          {args}
                        </pre>
                      </div>
                    )}
                    {output && (
                      <div>
                        <p className="text-neutral-400 mb-1">Output</p>
                        <pre className="whitespace-pre-wrap rounded border border-[#1B1E24] bg-[#0F1115] p-2.5 text-neutral-300 max-h-60 overflow-y-auto">
                          {output}
                        </pre>
                      </div>
                    )}
                  </div>
                </details>
              );
            })}
          </div>
        )}
      </section>

      {/* Verification Failures & Repair Compaction */}
      {data.session.attempts.length > 0 && (
        <section className="rounded-xl border border-[#1B1E24] bg-[#0F1115] p-4 space-y-3">
          <h2 className="text-xs font-semibold text-amber-300 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4" />
            Verification Gate Repair Attempts ({data.session.attempts.length})
          </h2>
          <div className="space-y-2 text-xs">
            {data.session.attempts.map((a) => (
              <div
                key={`${a.attempt}-${a.errorHash}`}
                className="rounded-lg border border-[#1B1E24] bg-[#08090B] p-3 space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
                  <span className="text-[#FFC900]">
                    Attempt #{a.attempt} · {a.failedGate}
                  </span>
                  <span className="text-rose-300">
                    {a.errorCount} error(s) · hash {a.errorHash}
                  </span>
                </div>
                <p className="text-neutral-200">{a.rootCauseSummary}</p>
                <p className="text-[11px] text-neutral-400">Hint: {a.minimalFixHint}</p>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export function SessionFilesPanel({
  data,
  onLoadFile,
}: {
  data: SessionDetailData;
  onLoadFile: (path: string) => Promise<{ content?: string; error?: string }>;
}) {
  const [filter, setFilter] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState("");
  const [loading, setLoading] = useState(false);
  const fileRequestSeq = useRef(0);

  const visibleFiles = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? data.files.filter((f) => f.toLowerCase().includes(q)) : data.files;
  }, [data.files, filter]);

  async function selectFile(path: string) {
    setSelectedPath(path);
    setLoading(true);
    const seq = ++fileRequestSeq.current;
    try {
      const res = await onLoadFile(path);
      if (seq !== fileRequestSeq.current) return;
      setFileContent(res.content ?? res.error ?? "");
    } catch {
      if (seq === fileRequestSeq.current) setFileContent("Read failed");
    } finally {
      if (seq === fileRequestSeq.current) setLoading(false);
    }
  }

  return (
    <div className="rounded-xl border border-[#1B1E24] bg-[#0F1115] overflow-hidden grid grid-cols-1 lg:grid-cols-12 min-h-[520px]">
      <div className="lg:col-span-4 border-b lg:border-b-0 lg:border-r border-[#1B1E24] bg-[#08090B] flex flex-col">
        <div className="p-3 border-b border-[#1B1E24] space-y-2">
          <div className="flex items-center justify-between text-[11px] text-neutral-400">
            <span className="inline-flex items-center gap-1.5">
              <FileCode2 className="w-3.5 h-3.5 text-[#FFC900]" />
              {data.files.length} files ({data.fileSource})
            </span>
          </div>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              aria-label="Filter files"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter file path..."
              className="w-full pl-8 pr-2.5 py-1.5 rounded-lg border border-[#1B1E24] bg-[#0F1115] text-xs font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
            />
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-2 space-y-0.5 max-h-[540px]">
          {visibleFiles.length === 0 ? (
            <p className="text-xs text-neutral-500 p-3">No files available.</p>
          ) : (
            visibleFiles.map((path) => (
              <button
                key={path}
                type="button"
                onClick={() => void selectFile(path)}
                className={`w-full text-left px-2.5 py-1.5 rounded text-xs font-mono truncate transition ${
                  selectedPath === path
                    ? "bg-[#FFC900]/15 text-[#FFC900]"
                    : "text-neutral-300 hover:bg-[#0F1115]"
                }`}
              >
                {path}
              </button>
            ))
          )}
        </div>
      </div>

      <div className="lg:col-span-8 flex flex-col bg-[#08090B] max-h-[600px]">
        <div className="border-b border-[#1B1E24] px-4 py-2.5 flex items-center justify-between gap-2 bg-[#0F1115]">
          <span className="font-mono text-xs text-neutral-300 flex items-center gap-1.5 truncate">
            <Code2 className="w-3.5 h-3.5 text-[#FFC900] shrink-0" />
            {selectedPath ?? "Select a file from the left tree"}
          </span>
          {selectedPath && fileContent && <CopyButton value={fileContent} />}
        </div>
        <div className="flex-1 overflow-auto p-4">
          {loading ? (
            <p className="text-xs text-neutral-400">Loading file contents...</p>
          ) : selectedPath ? (
            <pre className="font-mono text-xs text-neutral-200 leading-relaxed whitespace-pre">
              {fileContent}
            </pre>
          ) : (
            <p className="text-xs text-neutral-500">Click any file to inspect its generated code.</p>
          )}
        </div>
      </div>
    </div>
  );
}

export function SessionWaterfallPanel({ data }: { data: SessionDetailData }) {
  const minTs = data.spans.length
    ? Math.min(...data.spans.map((s) => new Date(s.startedAt).getTime()))
    : 0;
  const maxSpanDuration = Math.max(1, ...data.spans.map((s) => s.durationMs));

  return (
    <section className="rounded-xl border border-[#1B1E24] bg-[#0F1115] overflow-hidden">
      <div tabIndex={0} role="region" aria-labelledby="waterfall-table-caption" className="overflow-x-auto">
        <table className="w-full text-left border-collapse text-xs">
          <caption
            id="waterfall-table-caption"
            className="px-4 py-3 text-left text-xs font-semibold text-[#F5F3EF] border-b border-[#1B1E24]"
          >
            Chronological Execution Span Waterfall ({data.spans.length} spans · Trace{" "}
            {data.session.traceId})
          </caption>
          <thead className="sticky top-0 bg-[#08090B] border-b border-[#1B1E24] text-[11px] text-neutral-400">
            <tr>
              <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Offset</th>
              <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Kind</th>
              <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Span</th>
              <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Provider / Model</th>
              <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Latency Bar</th>
              <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Tokens</th>
              <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Credits</th>
              <th scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap">Status</th>
            </tr>
          </thead>
          <tbody>
            {data.spans.map((sp) => {
              const offsetMs = Math.max(0, new Date(sp.startedAt).getTime() - minTs);
              const pct = Math.max(3, Math.round((sp.durationMs / maxSpanDuration) * 100));
              return (
                <tr key={sp.id} className="border-b border-[#1B1E24]/70 hover:bg-[#1B1E24]/30">
                  <td className="px-3 py-2 font-mono text-[11px] text-neutral-500 whitespace-nowrap">
                    +{formatMs(offsetMs)}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-mono border border-[#1B1E24] bg-[#08090B] text-[#FFC900]">
                      {sp.kind}
                    </span>
                  </td>
                  <th scope="row" className="px-3 py-2 font-mono text-[#F5F3EF] whitespace-nowrap font-normal">
                    <div>{sp.name}</div>
                    {sp.phase && <div className="text-[10px] text-neutral-500">{sp.phase}</div>}
                  </th>
                  <td className="px-3 py-2 font-mono text-[11px] text-neutral-300 whitespace-nowrap">
                    {sp.provider && sp.model ? `${sp.provider}/${sp.model}` : "—"}
                  </td>
                  <td className="px-3 py-2 font-mono min-w-[140px]">
                    <div className="flex items-center gap-1.5 text-[11px] text-neutral-200">
                      <Clock className="w-3 h-3 text-neutral-500" />
                      {formatMs(sp.durationMs)}
                    </div>
                    <div className="mt-1 h-1.5 w-full bg-[#1B1E24] rounded-full overflow-hidden">
                      <div className="h-full bg-[#FFC900]" style={{ width: `${pct}%` }} />
                    </div>
                  </td>
                  <td className="px-3 py-2 font-mono text-neutral-300 whitespace-nowrap">
                    {sp.totalTokens > 0 ? sp.totalTokens.toLocaleString() : "—"}
                  </td>
                  <td className="px-3 py-2 font-mono text-[#FFC900] whitespace-nowrap">
                    {sp.credits > 0 ? sp.credits.toFixed(3) : "—"}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {sp.status === "OK" ? (
                      <span className="text-emerald-300 text-[11px]">OK</span>
                    ) : (
                      <span className="text-rose-300 text-[11px] font-mono">
                        {sp.status}
                        {sp.error ? `: ${sp.error.slice(0, 60)}` : ""}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export const SESSION_TABS = [
  { id: "overview", label: "Overview & Models", icon: Cpu },
  { id: "prompts", label: "Prompts & LLM Calls", icon: MessageSquareCode },
  { id: "code", label: "Code & Diffs", icon: FileDiff },
  { id: "files", label: "Files Explorer", icon: FileCode2 },
  { id: "waterfall", label: "Trace Waterfall", icon: Activity },
] as const;

export type SessionTabId = (typeof SESSION_TABS)[number]["id"];
