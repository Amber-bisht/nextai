"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Database,
  FileCode2,
  FileDiff,
  GitBranch,
  Layers,
  MessageSquareCode,
  Search,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CodeBlockCode } from "@/components/ui/code-block";
import {
  DiffFileListItem,
  DiffModeToggle,
  DiffPatchView,
  type DiffViewMode,
  INSPECTOR_DIFF_TONES,
} from "@/components/DiffPatchView";
import { CodeEditorPane } from "@/components/workspace/CodeEditorPane";
import { FileTreeView } from "@/components/workspace/FileTreeView";
import { FileTypeIcon } from "@/components/workspace/FileTypeIcon";
import { RunEventLog } from "@/components/workspace/RunEventLog";
import { SpanWaterfallView } from "@/components/workspace/SpanWaterfallTable";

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

function formatJsonPretty(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return raw;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return raw;
  }
}

function extractToolFilePath(args: string): string | null {
  if (!args.trim().startsWith("{")) return null;
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    for (const key of ["path", "filePath", "file", "target", "filename"]) {
      const val = parsed[key];
      if (typeof val === "string" && val.length > 0 && val.length < 240) return val;
    }
    return null;
  } catch {
    return null;
  }
}

export function SessionOverviewAndModels({ data }: { data: SessionDetailData }) {
  const { session, modelBreakdown, usageEvents } = data;
  const maxCredits = Math.max(0.0001, ...modelBreakdown.map((m) => m.credits));
  const maxTokens = Math.max(1, ...modelBreakdown.map((m) => m.totalTokens));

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
        <section className="rounded-xl border border-[#252526] bg-[#181818] p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#FFC900] flex items-center gap-1.5">
              <MessageSquareCode className="w-3.5 h-3.5" />
              User Prompt &amp; Clarifications
            </h2>
            <CopyButton value={session.prompt} label="Copy prompt" />
          </div>
          <pre className="whitespace-pre-wrap rounded-lg border border-[#252526] bg-[#1E1E1E] p-3 text-xs text-[#F5F3EF] leading-relaxed font-sans">
            {session.prompt}
          </pre>
          {session.pendingFollowUpPrompt && (
            <div className="space-y-1">
              <p className="text-[11px] text-[#858585]">Latest Follow-Up Prompt</p>
              <pre className="whitespace-pre-wrap rounded-lg border border-[#252526] bg-[#1E1E1E] p-2.5 text-xs text-[#CCCCCC] font-sans">
                {session.pendingFollowUpPrompt}
              </pre>
            </div>
          )}
          {session.clarificationAnswers && Object.keys(session.clarificationAnswers).length > 0 && (
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium text-[#858585]">Clarification Answers</p>
              <dl className="grid grid-cols-1 gap-1.5 text-xs">
                {Object.entries(session.clarificationAnswers).map(([k, v]) => (
                  <div
                    key={k}
                    className="rounded border border-[#252526] bg-[#1E1E1E] px-2.5 py-1.5 flex items-start justify-between gap-3"
                  >
                    <dt className="font-mono text-[11px] text-[#858585]">{k}</dt>
                    <dd className="text-[#E5E5E5] text-right">{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
          {session.envKeys.length > 0 && (
            <div className="space-y-1">
              <p className="text-[11px] font-medium text-[#858585]">
                Configured Env Key Names (values redacted / never exposed)
              </p>
              <div className="flex flex-wrap gap-1.5">
                {session.envKeys.map((k) => (
                  <span
                    key={k}
                    className="px-2 py-0.5 rounded border border-[#252526] bg-[#1E1E1E] text-[11px] font-mono text-emerald-300"
                  >
                    {k}
                  </span>
                ))}
              </div>
            </div>
          )}
        </section>

        <section className="rounded-xl border border-[#252526] bg-[#181818] p-4 space-y-3">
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
            <p className="text-xs text-[#858585]">No architecture plan generated yet.</p>
          ) : (
            <div className="space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono font-semibold text-[#F5F3EF]">
                  {session.appSpec.appName}
                </span>
                <span className="text-[11px] text-[#858585] font-mono">
                  {session.appSpec.routes.length} routes · {session.appSpec.apiRoutes.length} APIs ·{" "}
                  {session.appSpec.dbTables.length} models
                </span>
              </div>
              <p className="text-[#CCCCCC] leading-relaxed">{session.appSpec.summary}</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-[11px]">
                <div className="rounded-lg border border-[#252526] bg-[#1E1E1E] p-2.5 space-y-1.5">
                  <p className="text-[#858585] uppercase tracking-wider text-[10px]">Routes</p>
                  <div className="flex flex-wrap gap-1">
                    {session.appSpec.routes.length === 0 ? (
                      <span className="text-[#6E7681]">—</span>
                    ) : (
                      session.appSpec.routes.map((r) => (
                        <span
                          key={r}
                          className="px-1.5 py-0.5 rounded bg-[#252526] text-[#9CDCFE] font-mono text-[10px]"
                        >
                          {r}
                        </span>
                      ))
                    )}
                  </div>
                </div>
                <div className="rounded-lg border border-[#252526] bg-[#1E1E1E] p-2.5 space-y-1.5">
                  <p className="text-[#858585] uppercase tracking-wider text-[10px]">API Routes</p>
                  <div className="flex flex-wrap gap-1">
                    {session.appSpec.apiRoutes.length === 0 ? (
                      <span className="text-[#6E7681]">—</span>
                    ) : (
                      session.appSpec.apiRoutes.map((r) => (
                        <span
                          key={r}
                          className="px-1.5 py-0.5 rounded bg-[#252526] text-emerald-300 font-mono text-[10px]"
                        >
                          {r}
                        </span>
                      ))
                    )}
                  </div>
                </div>
              </div>

              {session.appSpec.dbTables.length > 0 && (
                <div className="rounded-lg border border-[#252526] bg-[#1E1E1E] p-2.5 space-y-1.5">
                  <p className="text-[#858585] uppercase tracking-wider text-[10px] flex items-center gap-1">
                    <Database className="w-3 h-3 text-teal-400" />
                    DB Models ({session.appSpec.dbTables.length})
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {session.appSpec.dbTables.map((m) => (
                      <span
                        key={m}
                        className="px-2 py-0.5 rounded border border-teal-500/30 bg-teal-500/10 text-teal-300 font-mono text-[10px]"
                      >
                        {m}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {session.appSpec.envSpecs && session.appSpec.envSpecs.length > 0 && (
                <div className="rounded-lg border border-[#252526] bg-[#1E1E1E] p-2.5 space-y-1.5">
                  <p className="text-[10px] uppercase tracking-wider text-[#858585]">
                    Declared Typed envSpecs
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {session.appSpec.envSpecs.map((spec) => (
                      <span
                        key={spec.name}
                        className="text-[10px] font-mono px-2 py-0.5 rounded border border-[#2D2D30] bg-[#252526] text-[#CCCCCC]"
                      >
                        {spec.name}: {spec.valueType}
                        {spec.required ? "*" : ""}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {session.appSpec.prismaSchema && (
                <details className="rounded-lg border border-[#252526] bg-[#1E1E1E] overflow-hidden">
                  <summary className="cursor-pointer select-none px-3 py-2 flex items-center justify-between text-[11px] font-medium text-[#CCCCCC] hover:bg-[#252526]/70">
                    <span className="inline-flex items-center gap-1.5 font-mono">
                      <FileTypeIcon path="prisma/schema.prisma" className="w-3.5 h-3.5" />
                      prisma/schema.prisma
                    </span>
                    <CopyButton value={session.appSpec.prismaSchema} label="Copy schema" />
                  </summary>
                  <div className="border-t border-[#252526] max-h-72 overflow-auto">
                    <CodeBlockCode
                      code={session.appSpec.prismaSchema}
                      language="prisma"
                      theme="dark-plus"
                      className="text-[11px] [&>pre]:!bg-transparent [&>pre]:py-3 [&>pre]:px-3.5"
                    />
                  </div>
                </details>
              )}
            </div>
          )}
        </section>
      </div>

      {/* Model, Latency & Credit Breakdown */}
      <section className="rounded-xl border border-[#252526] bg-[#181818] overflow-hidden">
        <div
          tabIndex={0}
          role="region"
          aria-labelledby="model-breakdown-caption"
          className="overflow-x-auto max-h-[420px]"
        >
          <table className="w-full text-left border-collapse text-xs">
            <caption
              id="model-breakdown-caption"
              className="px-4 py-2.5 text-left text-[11px] uppercase tracking-wider font-semibold text-[#BBBBBB] border-b border-[#252526] bg-[#1F1F1F]"
            >
              Models, Latency &amp; Credit Breakdown ({modelBreakdown.length} role/model pairs)
            </caption>
            <thead className="sticky top-0 bg-[#181818] z-10 border-b border-[#252526] text-[10px] uppercase tracking-wider text-[#858585]">
              <tr>
                <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap">Role</th>
                <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap">Provider / Model</th>
                <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap text-right">Calls</th>
                <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap">Errors / Fallbacks</th>
                <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap text-right">Avg Latency</th>
                <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap text-right">P95 / Max</th>
                <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap text-right">Avg TTFT</th>
                <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap min-w-[170px]">Tokens Share</th>
                <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap min-w-[120px]">Credits Share</th>
              </tr>
            </thead>
            <tbody className="bg-[#1E1E1E]">
              {modelBreakdown.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-6 text-center text-[#858585]">
                    No LLM calls recorded for this run yet.
                  </td>
                </tr>
              ) : (
                modelBreakdown.map((m) => {
                  const tokPct = Math.max(3, Math.round((m.totalTokens / maxTokens) * 100));
                  const crPct =
                    m.credits > 0 ? Math.max(3, Math.round((m.credits / maxCredits) * 100)) : 0;
                  return (
                    <tr
                      key={`${m.role}-${m.provider}-${m.model}`}
                      className="border-b border-[#252526]/70 hover:bg-[#252526]/60"
                    >
                      <th scope="row" className="px-3 py-2.5 font-mono text-[#FFC900] whitespace-nowrap font-medium">
                        {m.role}
                      </th>
                      <td className="px-3 py-2.5 font-mono text-[#9CDCFE] whitespace-nowrap">
                        {m.provider}/{m.model}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[#E5E5E5] text-right tabular-nums whitespace-nowrap">
                        {m.calls}
                      </td>
                      <td className="px-3 py-2.5 font-mono whitespace-nowrap tabular-nums">
                        <span className={m.errors > 0 ? "text-rose-300" : "text-[#858585]"}>
                          {m.errors} err
                        </span>
                        <span className="text-[#555]"> / </span>
                        <span className={m.fallbacks > 0 ? "text-amber-300" : "text-[#858585]"}>
                          {m.fallbacks} fb
                        </span>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[#E5E5E5] text-right tabular-nums whitespace-nowrap">
                        {formatMs(m.avgLatencyMs)}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[#858585] text-right tabular-nums whitespace-nowrap">
                        {formatMs(m.p95LatencyMs)} / {formatMs(m.maxLatencyMs)}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[#CCCCCC] text-right tabular-nums whitespace-nowrap">
                        {formatMs(m.avgTtftMs)}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[#CCCCCC] whitespace-nowrap">
                        <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                          <span className="text-[#858585]">
                            {m.promptTokens.toLocaleString()}+{m.completionTokens.toLocaleString()}
                          </span>
                          <span className="text-[#F5F3EF]">{m.totalTokens.toLocaleString()}</span>
                        </div>
                        <div className="mt-1 h-1 w-full bg-[#252526] rounded-full overflow-hidden">
                          <div className="h-full bg-sky-400" style={{ width: `${tokPct}%` }} />
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[#FFC900] whitespace-nowrap">
                        <div className="text-[11px] tabular-nums">{m.credits.toFixed(3)} cr</div>
                        <div className="mt-1 h-1 w-full bg-[#252526] rounded-full overflow-hidden">
                          <div className="h-full bg-[#FFC900]" style={{ width: `${crPct}%` }} />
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

      {/* Usage Ledger + Timeline Events */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="rounded-xl border border-[#252526] bg-[#181818] overflow-hidden">
          <div tabIndex={0} role="region" aria-labelledby="usage-ledger-caption" className="overflow-x-auto max-h-80">
            <table className="w-full text-left border-collapse text-xs">
              <caption
                id="usage-ledger-caption"
                className="px-4 py-2.5 text-left text-[11px] uppercase tracking-wider font-semibold text-[#BBBBBB] border-b border-[#252526] bg-[#1F1F1F]"
              >
                Credit Ledger ({usageEvents.length} entries)
              </caption>
              <thead className="sticky top-0 bg-[#181818] border-b border-[#252526] text-[10px] uppercase tracking-wider text-[#858585]">
                <tr>
                  <th scope="col" className="px-3 py-2">Kind</th>
                  <th scope="col" className="px-3 py-2">Model</th>
                  <th scope="col" className="px-3 py-2 text-right">Tokens</th>
                  <th scope="col" className="px-3 py-2 text-right">Credits</th>
                </tr>
              </thead>
              <tbody className="bg-[#1E1E1E]">
                {usageEvents.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-4 py-5 text-center text-[#858585]">
                      No persistent UsageEvent rows (DB unconfigured or empty).
                    </td>
                  </tr>
                ) : (
                  usageEvents.map((u) => (
                    <tr key={u.id} className="border-b border-[#252526]/70 hover:bg-[#252526]/50">
                      <td className="px-3 py-2 font-mono text-[#F5F3EF] whitespace-nowrap">{u.kind}</td>
                      <td className="px-3 py-2 font-mono text-[#9CDCFE] whitespace-nowrap">
                        {u.provider && u.model ? `${u.provider}/${u.model}` : "runtime"}
                      </td>
                      <td className="px-3 py-2 font-mono text-[#CCCCCC] text-right tabular-nums whitespace-nowrap">
                        {u.totalTokens > 0
                          ? `${u.promptTokens.toLocaleString()}+${u.completionTokens.toLocaleString()}`
                          : "—"}
                      </td>
                      <td className="px-3 py-2 font-mono text-[#FFC900] text-right tabular-nums whitespace-nowrap">
                        {u.credits.toFixed(3)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="rounded-xl border border-[#252526] bg-[#181818] overflow-hidden flex flex-col max-h-80">
          <div className="shrink-0 px-4 py-2.5 border-b border-[#252526] bg-[#1F1F1F] text-[11px] uppercase tracking-wider font-semibold text-[#BBBBBB]">
            Run Phase Timeline ({session.events.length} events)
          </div>
          <div className="flex-1 overflow-y-auto no-scrollbar p-3 bg-[#1E1E1E]">
            {session.events.length === 0 ? (
              <p className="text-xs text-[#858585] text-center py-6">No events recorded yet.</p>
            ) : (
              <RunEventLog events={session.events} />
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

export function SessionPromptInspector({ data }: { data: SessionDetailData }) {
  const [roleFilter, setRoleFilter] = useState<string>("ALL");
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const allLlmSpans = useMemo(
    () => data.spans.filter((sp) => sp.kind === "LLM_CALL"),
    [data.spans],
  );

  const roleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const sp of allLlmSpans) {
      const role =
        (typeof sp.attributes?.role === "string" ? sp.attributes.role : sp.name.split(":")[0]) ??
        "unknown";
      counts.set(role, (counts.get(role) ?? 0) + 1);
    }
    return Array.from(counts.entries());
  }, [allLlmSpans]);

  const totalErrorCount = useMemo(
    () => allLlmSpans.filter((s) => s.status === "ERROR").length,
    [allLlmSpans],
  );

  const llmSpans = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allLlmSpans.filter((sp) => {
      const role =
        (typeof sp.attributes?.role === "string" ? sp.attributes.role : sp.name.split(":")[0]) ??
        "";
      if (roleFilter !== "ALL" && role !== roleFilter) return false;
      if (onlyErrors && sp.status !== "ERROR") return false;
      if (!q) return true;
      const resp =
        typeof sp.attributes?.responseText === "string" ? sp.attributes.responseText : "";
      return (
        sp.name.toLowerCase().includes(q) ||
        (sp.phase?.toLowerCase().includes(q) ?? false) ||
        (sp.model?.toLowerCase().includes(q) ?? false) ||
        (sp.provider?.toLowerCase().includes(q) ?? false) ||
        (sp.error?.toLowerCase().includes(q) ?? false) ||
        resp.toLowerCase().includes(q)
      );
    });
  }, [allLlmSpans, roleFilter, onlyErrors, search]);

  const allExpanded =
    llmSpans.length > 0 && llmSpans.every((sp, idx) => expanded[sp.id] ?? idx === 0);

  function toggleExpandAll() {
    const nextState = !allExpanded;
    const next: Record<string, boolean> = {};
    for (const sp of llmSpans) next[sp.id] = nextState;
    setExpanded(next);
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#252526] bg-[#181818] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setRoleFilter("ALL")}
            className={`px-2.5 py-1 rounded text-xs font-mono transition ${
              roleFilter === "ALL"
                ? "bg-[#37373D] text-white"
                : "text-[#858585] hover:text-[#CCCCCC] hover:bg-[#2A2D2E]"
            }`}
          >
            ALL ({allLlmSpans.length})
          </button>
          {roleCounts.map(([role, count]) => (
            <button
              key={role}
              type="button"
              onClick={() => setRoleFilter(roleFilter === role ? "ALL" : role)}
              className={`px-2.5 py-1 rounded text-xs font-mono transition ${
                roleFilter === role
                  ? "bg-[#37373D] text-[#FFC900]"
                  : "text-[#858585] hover:text-[#CCCCCC] hover:bg-[#2A2D2E]"
              }`}
            >
              {role} ({count})
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative flex items-center w-52">
            <Search className="w-3 h-3 text-[#858585] absolute left-2.5 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search model, output, error..."
              aria-label="Filter LLM calls"
              className="w-full h-7 pl-7 pr-7 rounded bg-[#252526] border border-[#3C3C3C] text-[11px] text-[#CCCCCC] placeholder:text-[#858585] focus:outline-none focus:border-[#FFC900]/70"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                aria-label="Clear search"
                className="absolute right-1.5 p-0.5 text-[#858585] hover:text-white"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <label className="inline-flex items-center gap-1.5 text-xs text-[#CCCCCC] cursor-pointer">
            <input
              type="checkbox"
              checked={onlyErrors}
              onChange={(e) => setOnlyErrors(e.target.checked)}
              className="rounded border-[#3C3C3C] accent-[#FFC900]"
            />
            Errors only ({totalErrorCount})
          </label>

          {llmSpans.length > 1 && (
            <Button type="button" variant="outline" size="xs" onClick={toggleExpandAll}>
              {allExpanded ? "Collapse All" : "Expand All"}
            </Button>
          )}
        </div>
      </div>

      {llmSpans.length === 0 ? (
        <div className="rounded-xl border border-[#252526] bg-[#181818] p-8 text-center text-xs text-[#858585]">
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
                className="rounded-xl border border-[#252526] bg-[#181818] overflow-hidden"
              >
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => setExpanded((prev) => ({ ...prev, [sp.id]: !isOpen }))}
                  className="w-full px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-left bg-[#1F1F1F] hover:bg-[#252526] transition"
                >
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    {isOpen ? (
                      <ChevronDown className="w-4 h-4 text-[#FFC900]" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-[#858585]" />
                    )}
                    <span className="font-mono font-semibold text-[#F5F3EF]">{sp.name}</span>
                    {sp.phase && (
                      <span className="text-[11px] font-mono text-[#858585]">[{sp.phase}]</span>
                    )}
                    <span className="px-2 py-0.5 rounded bg-[#181818] border border-[#2D2D30] text-[11px] font-mono text-[#9CDCFE]">
                      {sp.provider && sp.model ? `${sp.provider}/${sp.model}` : "failed-before-ok"}
                    </span>
                    {fallbackCount > 0 && (
                      <Badge variant="outline" className="h-5 px-1.5 border-amber-500/40 bg-amber-950/60 text-[10px] font-mono text-amber-300">
                        {fallbackCount} retry/fallback
                      </Badge>
                    )}
                    {sp.status === "ERROR" && (
                      <Badge variant="outline" className="h-5 px-1.5 border-rose-500/40 bg-rose-950/60 text-[10px] font-mono text-rose-300">
                        ERROR
                      </Badge>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-[#CCCCCC] tabular-nums">
                    <span>{formatMs(sp.durationMs)}</span>
                    {ttftMs !== undefined && <span className="text-[#858585]">TTFT {formatMs(ttftMs)}</span>}
                    <span>
                      {sp.promptTokens.toLocaleString()}+{sp.completionTokens.toLocaleString()} tok
                    </span>
                    <span className="text-[#FFC900]">{sp.credits.toFixed(3)} cr</span>
                  </div>
                </button>

                {isOpen && (
                  <div className="border-t border-[#252526] p-4 space-y-4 bg-[#1E1E1E] text-xs">
                    {sp.error && (
                      <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 p-2.5 text-rose-200 font-mono text-[11px] whitespace-pre-wrap">
                        {sp.error}
                      </div>
                    )}

                    {attempts.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-[11px] font-semibold text-[#858585]">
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
                      <details className="rounded-lg border border-[#252526] bg-[#181818] p-3">
                        <summary className="cursor-pointer select-none font-medium text-[#CCCCCC] flex items-center justify-between">
                          <span>System Prompt (hash: {sysHash ?? "inline"})</span>
                          <CopyButton value={sysPrompt} />
                        </summary>
                        <pre className="mt-2.5 whitespace-pre-wrap font-mono text-[11px] text-[#CCCCCC] leading-relaxed max-h-80 overflow-y-auto">
                          {sysPrompt}
                        </pre>
                      </details>
                    )}

                    {messages.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-[11px] font-semibold text-[#858585]">
                          Prompt Context Messages ({messages.length})
                        </p>
                        <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
                          {messages.map((m, mIdx) => (
                            <div
                              key={mIdx}
                              className="rounded-lg border border-[#252526] bg-[#181818] p-3 space-y-1.5"
                            >
                              <div className="flex items-center justify-between">
                                <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded bg-[#252526] text-[#FFC900]">
                                  {m.role}
                                  {m.tool_call_id ? ` (${m.tool_call_id})` : ""}
                                </span>
                                {m.content && <CopyButton value={m.content} />}
                              </div>
                              {m.content && (
                                <pre className="whitespace-pre-wrap font-mono text-[11px] text-[#E5E5E5] leading-relaxed">
                                  {m.content}
                                </pre>
                              )}
                              {m.tool_calls && m.tool_calls.length > 0 && (
                                <div className="space-y-1">
                                  {m.tool_calls.map((tc) => (
                                    <pre
                                      key={tc.id}
                                      className="whitespace-pre-wrap font-mono text-[11px] text-[#9CDCFE] bg-[#1E1E1E] border border-[#252526] rounded p-2"
                                    >
                                      {tc.name}({formatJsonPretty(tc.arguments)})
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
                          <pre className="whitespace-pre-wrap rounded-lg border border-[#252526] bg-[#181818] p-3 font-mono text-[11px] text-emerald-200 max-h-80 overflow-y-auto">
                            {formatJsonPretty(responseText)}
                          </pre>
                        )}
                        {toolCalls.map((tc) => (
                          <div
                            key={tc.id}
                            className="rounded-lg border border-sky-500/30 bg-[#181818] p-3 space-y-1.5"
                          >
                            <div className="flex items-center justify-between">
                              <span className="font-mono text-[11px] text-[#9CDCFE] font-semibold">
                                tool_call → {tc.name}
                              </span>
                              <CopyButton value={tc.arguments} label="Copy args" />
                            </div>
                            <CodeBlockCode
                              code={formatJsonPretty(tc.arguments)}
                              language="json"
                              theme="dark-plus"
                              className="text-[11px] max-h-72 overflow-auto [&>pre]:!bg-[#1E1E1E] [&>pre]:rounded [&>pre]:p-2.5"
                            />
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
  const [diffViewMode, setDiffViewMode] = useState<DiffViewMode>("unified");
  const [toolFilter, setToolFilter] = useState("");
  const [toolErrorsOnly, setToolErrorsOnly] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const diffRequestSeq = useRef(0);

  const toolSpans = useMemo(() => data.spans.filter((s) => s.kind === "TOOL_CALL"), [data.spans]);
  const toolErrorCount = useMemo(
    () => toolSpans.filter((s) => s.status !== "OK").length,
    [toolSpans],
  );
  const filteredTools = useMemo(() => {
    const q = toolFilter.trim().toLowerCase();
    return toolSpans.filter((sp) => {
      if (toolErrorsOnly && sp.status === "OK") return false;
      if (!q) return true;
      const args = typeof sp.attributes?.toolArgs === "string" ? sp.attributes.toolArgs : "";
      return (
        sp.name.toLowerCase().includes(q) ||
        args.toLowerCase().includes(q)
      );
    });
  }, [toolSpans, toolErrorsOnly, toolFilter]);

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
      <section className="rounded-xl border border-[#252526] bg-[#181818] overflow-hidden">
        <div className="border-b border-[#252526] bg-[#1F1F1F] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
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
                className="px-2 py-1 rounded border border-[#3C3C3C] bg-[#252526] font-mono text-[11px] text-[#F5F3EF]"
              >
                <option value="">Base</option>
                {data.gitCheckpoints.map((cp) => (
                  <option key={cp.hash} value={cp.hash}>
                    {cp.shortHash} — {cp.message.slice(0, 28)}
                  </option>
                ))}
              </select>
              <span className="text-[#858585]">→</span>
              <select
                aria-label="To checkpoint"
                value={toHash}
                onChange={(e) => void handleFetchDiff(fromHash, e.target.value)}
                className="px-2 py-1 rounded border border-[#3C3C3C] bg-[#252526] font-mono text-[11px] text-[#F5F3EF]"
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

        {data.gitCheckpoints.length > 0 && (
          <div className="border-b border-[#252526] px-3 py-2 bg-[#181818] flex gap-2 overflow-x-auto no-scrollbar">
            {data.gitCheckpoints.map((cp, idx) => {
              const prevHash = idx > 0 ? data.gitCheckpoints[idx - 1]!.hash : "";
              const isSelectedPair = cp.hash === toHash && (prevHash === fromHash || (idx === 0 && fromHash === ""));
              return (
                <div
                  key={cp.hash}
                  className={`shrink-0 w-52 rounded-lg border px-2.5 py-2 space-y-1 transition ${
                    isSelectedPair
                      ? "border-[#FFC900]/50 bg-[#252526]"
                      : "border-[#2D2D30] bg-[#1F1F1F] hover:border-[#3C3C3C]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-[10px]">
                    <span className="font-mono px-1.5 py-0.5 rounded bg-[#2D2D30] text-[#FFC900]">
                      {cp.shortHash}
                    </span>
                    <span className="text-[#858585] tabular-nums">
                      {new Date(cp.timestamp).toLocaleTimeString()}
                    </span>
                  </div>
                  <p className="text-[11px] text-[#CCCCCC] truncate" title={cp.message}>
                    {cp.message}
                  </p>
                  <button
                    type="button"
                    onClick={() => void handleFetchDiff(prevHash, cp.hash)}
                    className="text-[10px] font-mono text-[#9CDCFE] hover:underline"
                  >
                    View Delta
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {!currentDiff || currentDiff.files.length === 0 ? (
          <div className="p-8 text-center text-xs text-neutral-500 space-y-1">
            <FileDiff className="w-6 h-6 text-neutral-600 mx-auto" />
            <p>No git file diff recorded for the selected checkpoint pair.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 h-[520px] bg-[#181818]">
            <div className="lg:col-span-4 border-b lg:border-b-0 lg:border-r border-[#252526] flex flex-col min-h-0 overflow-hidden bg-[#181818]">
              <div className="shrink-0 h-9 px-3 border-b border-[#252526] flex items-center justify-between text-[11px] font-semibold tracking-wider uppercase text-[#BBBBBB]">
                <span>Changes</span>
                <span className="font-mono text-[10px] text-[#858585]">
                  ({currentDiff.files.length})
                </span>
              </div>
              <div className="flex-1 overflow-y-auto py-1">
                {currentDiff.files.map((f) => (
                  <DiffFileListItem
                    key={f.path}
                    path={f.path}
                    status={f.status}
                    additions={f.additions}
                    deletions={f.deletions}
                    selected={activeDiffFile?.path === f.path}
                    onSelect={() => setSelectedFile(f.path)}
                  />
                ))}
              </div>
            </div>
            <div className="lg:col-span-8 flex flex-col min-h-0 overflow-hidden bg-[#1E1E1E]">
              {activeDiffFile && (
                <div className="shrink-0 h-9 px-3 bg-[#252526] border-b border-[#181818] flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 min-w-0">
                    <FileTypeIcon path={activeDiffFile.path} className="w-3.5 h-3.5 shrink-0" />
                    <span className="font-mono text-[12px] text-[#FFFFFF] truncate">
                      {activeDiffFile.path}
                    </span>
                  </div>
                  <DiffModeToggle mode={diffViewMode} onChange={setDiffViewMode} />
                </div>
              )}
              <div className="flex-1 overflow-auto bg-[#1E1E1E]">
                {activeDiffFile ? (
                  <DiffPatchView
                    patch={activeDiffFile.patch}
                    tones={INSPECTOR_DIFF_TONES}
                    viewMode={diffViewMode}
                  />
                ) : null}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Tool Calls & Code Writes Log */}
      <section className="rounded-xl border border-[#252526] bg-[#181818] overflow-hidden">
        <div className="px-4 py-2.5 border-b border-[#252526] bg-[#1F1F1F] flex flex-wrap items-center justify-between gap-2.5">
          <h2 className="text-xs font-semibold text-[#F5F3EF] flex items-center gap-2">
            <Wrench className="w-4 h-4 text-[#FFC900]" />
            Tool Executions ({toolSpans.length})
          </h2>
          {toolSpans.length > 0 && (
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative flex items-center w-48">
                <Search className="w-3 h-3 text-[#858585] absolute left-2.5 pointer-events-none" />
                <input
                  type="text"
                  value={toolFilter}
                  onChange={(e) => setToolFilter(e.target.value)}
                  placeholder="Filter tool or file..."
                  aria-label="Filter tool executions"
                  className="w-full h-7 pl-7 pr-6 rounded bg-[#252526] border border-[#3C3C3C] text-[11px] text-[#CCCCCC] placeholder:text-[#858585] focus:outline-none focus:border-[#FFC900]/70"
                />
                {toolFilter && (
                  <button
                    type="button"
                    onClick={() => setToolFilter("")}
                    aria-label="Clear tool filter"
                    className="absolute right-1.5 p-0.5 text-[#858585] hover:text-white"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
              {toolErrorCount > 0 && (
                <label className="inline-flex items-center gap-1.5 text-xs text-rose-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={toolErrorsOnly}
                    onChange={(e) => setToolErrorsOnly(e.target.checked)}
                    className="rounded border-[#3C3C3C] accent-[#FFC900]"
                  />
                  Errors ({toolErrorCount})
                </label>
              )}
            </div>
          )}
        </div>

        <div className="p-3 bg-[#1E1E1E]">
          {filteredTools.length === 0 ? (
            <p className="text-xs text-[#858585] text-center py-4">
              {toolSpans.length === 0 ? "No tool calls recorded." : "No tool calls match the filter."}
            </p>
          ) : (
            <div className="space-y-1.5">
              {filteredTools.map((sp) => {
                const args = typeof sp.attributes?.toolArgs === "string" ? sp.attributes.toolArgs : "";
                const output =
                  typeof sp.attributes?.toolOutput === "string" ? sp.attributes.toolOutput : "";
                const targetFile = extractToolFilePath(args);
                return (
                  <details
                    key={sp.id}
                    className="rounded-lg border border-[#252526] bg-[#181818] px-3 py-2 text-xs"
                  >
                    <summary className="cursor-pointer select-none flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-[#F5F3EF] flex items-center gap-2 min-w-0">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] shrink-0 ${
                            sp.status === "OK"
                              ? "bg-emerald-950/60 text-emerald-300"
                              : "bg-rose-950/60 text-rose-300"
                          }`}
                        >
                          {sp.status}
                        </span>
                        <span className="text-[#FFC900] shrink-0">{sp.name}</span>
                        {targetFile ? (
                          <span className="inline-flex items-center gap-1.5 text-[#9CDCFE] truncate max-w-md">
                            <FileTypeIcon path={targetFile} className="w-3.5 h-3.5 shrink-0" />
                            <span className="truncate">{targetFile}</span>
                          </span>
                        ) : (
                          <span className="text-[#858585] truncate max-w-md">
                            {args.slice(0, 80)}
                          </span>
                        )}
                      </span>
                      <span className="font-mono text-[11px] text-[#858585] tabular-nums shrink-0">
                        {formatMs(sp.durationMs)}
                      </span>
                    </summary>
                    <div className="mt-2.5 space-y-2 font-mono text-[11px]">
                      {args && (
                        <div>
                          <div className="flex items-center justify-between text-[#858585] mb-1">
                            <span>Arguments</span>
                            <CopyButton value={args} />
                          </div>
                          <CodeBlockCode
                            code={formatJsonPretty(args)}
                            language="json"
                            theme="dark-plus"
                            className="text-[11px] max-h-72 overflow-auto rounded border border-[#252526] [&>pre]:!bg-[#1E1E1E] [&>pre]:p-2.5"
                          />
                        </div>
                      )}
                      {output && (
                        <div>
                          <p className="text-[#858585] mb-1">Output</p>
                          <pre className="whitespace-pre-wrap rounded border border-[#252526] bg-[#1E1E1E] p-2.5 text-[#CCCCCC] max-h-60 overflow-y-auto">
                            {formatJsonPretty(output)}
                          </pre>
                        </div>
                      )}
                    </div>
                  </details>
                );
              })}
            </div>
          )}
        </div>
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
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState("");
  const [loading, setLoading] = useState(false);
  const fileRequestSeq = useRef(0);
  const didAutoSelectRef = useRef(false);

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

  useEffect(() => {
    if (didAutoSelectRef.current || selectedPath || data.files.length === 0) return;
    didAutoSelectRef.current = true;
    const preferred =
      data.files.find((f) => f === "src/app/page.tsx" || f === "app/page.tsx") ??
      data.files.find((f) => f === "package.json") ??
      data.files[0];
    if (preferred) void selectFile(preferred);
    // Only run once on initial mount/population when no file is selected yet.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.files]);

  return (
    <div className="rounded-xl border border-[#252526] bg-[#181818] overflow-hidden grid grid-cols-1 lg:grid-cols-12 h-[600px]">
      <div className="lg:col-span-4 border-b lg:border-b-0 lg:border-r border-[#252526] h-full min-h-0 overflow-hidden flex flex-col">
        <FileTreeView files={data.files} selectedFile={selectedPath} onSelectFile={(p) => void selectFile(p)} />
      </div>

      <div className="lg:col-span-8 flex flex-col h-full min-h-0 overflow-hidden">
        {loading ? (
          <div className="flex-1 flex items-center justify-center bg-[#1E1E1E] text-xs text-[#858585] font-mono">
            Loading file contents...
          </div>
        ) : (
          <CodeEditorPane filePath={selectedPath} content={fileContent} />
        )}
      </div>
    </div>
  );
}

export function SessionWaterfallPanel({ data }: { data: SessionDetailData }) {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="text-xs font-semibold text-[#F5F3EF] flex items-center gap-2">
          <Activity className="w-4 h-4 text-[#FFC900]" />
          Chronological Execution Span Waterfall ({data.spans.length} spans)
        </div>
        <span className="text-[11px] font-mono text-[#858585]">
          Trace {data.session.traceId}
        </span>
      </div>
      <SpanWaterfallView spans={data.spans} traceId={data.session.traceId} />
    </div>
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
