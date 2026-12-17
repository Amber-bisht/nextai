"use client";

import { memo, useMemo, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Search,
  X,
  XCircle,
} from "lucide-react";

export type WaterfallSpanKind =
  | "PHASE"
  | "LLM_CALL"
  | "TOOL_CALL"
  | "GATE"
  | "SANDBOX"
  | "ROLLBACK";

export interface WaterfallSpanRecord {
  id: string;
  spanId: string;
  parentSpanId?: string;
  kind: WaterfallSpanKind;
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

const KIND_STYLE: Record<
  WaterfallSpanKind,
  { badge: string; bar: string; label: string }
> = {
  PHASE: {
    badge: "border-amber-500/40 bg-amber-500/10 text-amber-300",
    bar: "bg-[#FFC900]",
    label: "Phase",
  },
  LLM_CALL: {
    badge: "border-sky-500/40 bg-sky-500/10 text-sky-300",
    bar: "bg-sky-400",
    label: "LLM",
  },
  TOOL_CALL: {
    badge: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
    bar: "bg-emerald-400",
    label: "Tool",
  },
  GATE: {
    badge: "border-violet-500/40 bg-violet-500/10 text-violet-300",
    bar: "bg-violet-400",
    label: "Gate",
  },
  SANDBOX: {
    badge: "border-orange-500/40 bg-orange-500/10 text-orange-300",
    bar: "bg-orange-400",
    label: "Sandbox",
  },
  ROLLBACK: {
    badge: "border-rose-500/40 bg-rose-500/10 text-rose-300",
    bar: "bg-rose-400",
    label: "Rollback",
  },
};

const ALL_KINDS: WaterfallSpanKind[] = [
  "PHASE",
  "LLM_CALL",
  "TOOL_CALL",
  "GATE",
  "SANDBOX",
  "ROLLBACK",
];

export function formatSpanDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(secs < 10 ? 2 : 1)}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = Math.round(secs % 60);
  return `${mins}m ${remSecs}s`;
}

function computeSpanDepthMap(spans: WaterfallSpanRecord[]): Map<string, number> {
  const bySpanId = new Map<string, WaterfallSpanRecord>();
  for (const sp of spans) bySpanId.set(sp.spanId, sp);

  const memoDepth = new Map<string, number>();
  function depthOf(sp: WaterfallSpanRecord, visiting: Set<string>): number {
    if (memoDepth.has(sp.spanId)) return memoDepth.get(sp.spanId)!;
    if (!sp.parentSpanId || visiting.has(sp.spanId)) {
      memoDepth.set(sp.spanId, 0);
      return 0;
    }
    const parent = bySpanId.get(sp.parentSpanId);
    if (!parent) {
      memoDepth.set(sp.spanId, 0);
      return 0;
    }
    visiting.add(sp.spanId);
    const d = Math.min(4, depthOf(parent, visiting) + 1);
    visiting.delete(sp.spanId);
    memoDepth.set(sp.spanId, d);
    return d;
  }

  for (const sp of spans) depthOf(sp, new Set());
  return memoDepth;
}

export const SpanWaterfallView = memo(function SpanWaterfallView({
  spans,
  traceId,
}: {
  spans: WaterfallSpanRecord[];
  traceId?: string;
}) {
  const [kindFilter, setKindFilter] = useState<"ALL" | "ERRORS" | WaterfallSpanKind>("ALL");
  const [search, setSearch] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const kindCounts = useMemo(() => {
    const counts: Record<WaterfallSpanKind, number> = {
      PHASE: 0,
      LLM_CALL: 0,
      TOOL_CALL: 0,
      GATE: 0,
      SANDBOX: 0,
      ROLLBACK: 0,
    };
    let errors = 0;
    for (const sp of spans) {
      counts[sp.kind] += 1;
      if (sp.status !== "OK") errors += 1;
    }
    return { counts, errors };
  }, [spans]);

  const depthMap = useMemo(() => computeSpanDepthMap(spans), [spans]);

  const { minMs, totalMs } = useMemo(() => {
    if (spans.length === 0) return { minMs: 0, totalMs: 1 };
    let earliest = Number.POSITIVE_INFINITY;
    let latest = 0;
    for (const sp of spans) {
      const start = new Date(sp.startedAt).getTime();
      if (!Number.isFinite(start)) continue;
      if (start < earliest) earliest = start;
      const end = start + Math.max(0, sp.durationMs);
      if (end > latest) latest = end;
    }
    if (!Number.isFinite(earliest)) return { minMs: 0, totalMs: 1 };
    return { minMs: earliest, totalMs: Math.max(1, latest - earliest) };
  }, [spans]);

  const filteredSpans = useMemo(() => {
    const q = search.trim().toLowerCase();
    return spans.filter((sp) => {
      if (kindFilter === "ERRORS" && sp.status === "OK") return false;
      if (kindFilter !== "ALL" && kindFilter !== "ERRORS" && sp.kind !== kindFilter) {
        return false;
      }
      if (!q) return true;
      return (
        sp.name.toLowerCase().includes(q) ||
        (sp.phase?.toLowerCase().includes(q) ?? false) ||
        (sp.model?.toLowerCase().includes(q) ?? false) ||
        (sp.provider?.toLowerCase().includes(q) ?? false) ||
        (sp.error?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [spans, kindFilter, search]);

  return (
    <div className="rounded-xl border border-[#252526] bg-[#181818] overflow-hidden flex flex-col">
      {/* Toolbar: Header + Kind Filters + Search */}
      <div className="px-3.5 py-2.5 bg-[#1F1F1F] border-b border-[#252526] flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setKindFilter("ALL")}
            className={`px-2 py-1 rounded text-[11px] font-medium transition-colors ${
              kindFilter === "ALL"
                ? "bg-[#37373D] text-white"
                : "text-[#858585] hover:text-[#CCCCCC] hover:bg-[#2A2D2E]"
            }`}
          >
            All <span className="font-mono text-[10px] opacity-80">({spans.length})</span>
          </button>

          {ALL_KINDS.filter((k) => kindCounts.counts[k] > 0).map((k) => {
            const style = KIND_STYLE[k];
            const active = kindFilter === k;
            return (
              <button
                key={k}
                type="button"
                onClick={() => setKindFilter(active ? "ALL" : k)}
                className={`inline-flex items-center gap-1.5 px-2 py-1 rounded text-[11px] font-medium transition-colors ${
                  active
                    ? "bg-[#37373D] text-white"
                    : "text-[#858585] hover:text-[#CCCCCC] hover:bg-[#2A2D2E]"
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${style.bar}`} />
                <span>{style.label}</span>
                <span className="font-mono text-[10px] opacity-80">
                  ({kindCounts.counts[k]})
                </span>
              </button>
            );
          })}

          {kindCounts.errors > 0 && (
            <button
              type="button"
              onClick={() => setKindFilter(kindFilter === "ERRORS" ? "ALL" : "ERRORS")}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium transition-colors ${
                kindFilter === "ERRORS"
                  ? "bg-rose-500/20 text-rose-200 border border-rose-500/40"
                  : "text-rose-400 hover:bg-rose-500/10"
              }`}
            >
              <XCircle className="w-3 h-3" />
              <span>Errors ({kindCounts.errors})</span>
            </button>
          )}
        </div>

        <div className="relative flex items-center w-full sm:w-56">
          <Search className="w-3 h-3 text-[#858585] absolute left-2.5 pointer-events-none" />
          <input
            id="trace-span-filter"
            name="spanFilter"
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter span, phase, model..."
            aria-label="Filter trace spans"
            className="w-full h-7 pl-7 pr-7 rounded bg-[#252526] border border-[#3C3C3C] text-[11px] text-[#CCCCCC] placeholder:text-[#858585] focus:outline-none focus:border-[#FFC900]/70"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              aria-label="Clear span filter"
              className="absolute right-1.5 p-0.5 text-[#858585] hover:text-white"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* Waterfall Table + Ruler */}
      <div className="overflow-x-auto bg-[#1E1E1E]">
        <table className="w-full text-left border-collapse text-xs min-w-[780px]">
          <caption className="sr-only">
            Execution Span Waterfall ({filteredSpans.length} spans
            {traceId ? ` · Trace ${traceId}` : ""})
          </caption>
          <thead>
            <tr className="border-b border-[#252526] bg-[#181818] text-[10px] uppercase tracking-wider text-[#858585]">
              <th scope="col" className="px-3 py-2 font-semibold w-[28%]">
                Span / Phase
              </th>
              <th scope="col" className="px-2.5 py-2 font-semibold w-[17%]">
                Model / Target
              </th>
              <th scope="col" className="px-3 py-2 font-semibold w-[31%]">
                <div className="flex items-center justify-between text-[10px] font-mono font-normal normal-case tracking-normal text-[#6E7681]">
                  <span>0ms</span>
                  {totalMs >= 10 && (
                    <>
                      <span>{formatSpanDuration(totalMs * 0.25)}</span>
                      <span>{formatSpanDuration(totalMs * 0.5)}</span>
                      <span>{formatSpanDuration(totalMs * 0.75)}</span>
                    </>
                  )}
                  <span>{formatSpanDuration(totalMs)}</span>
                </div>
              </th>
              <th scope="col" className="px-2.5 py-2 font-semibold text-right w-[8%]">
                Latency
              </th>
              <th scope="col" className="px-2.5 py-2 font-semibold text-right w-[8%]">
                Tokens
              </th>
              <th scope="col" className="px-3 py-2 font-semibold text-right w-[8%]">
                Credits
              </th>
            </tr>
          </thead>
          <tbody>
            {filteredSpans.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-xs text-[#858585]">
                  {spans.length === 0
                    ? "No trace spans recorded for this run yet."
                    : "No spans match the current filter."}
                </td>
              </tr>
            ) : (
              filteredSpans.map((sp) => {
                const startMs = new Date(sp.startedAt).getTime();
                const offsetMs = Number.isFinite(startMs) ? Math.max(0, startMs - minMs) : 0;
                const leftPct = Math.min(98, (offsetMs / totalMs) * 100);
                const widthPct = Math.max(1.2, Math.min(100 - leftPct, (sp.durationMs / totalMs) * 100));
                const depth = depthMap.get(sp.spanId) ?? 0;
                const kindMeta = KIND_STYLE[sp.kind];
                const isError = sp.status !== "OK";
                const isExpanded = expandedId === sp.id;

                return (
                  <SpanRowGroup
                    key={sp.id}
                    span={sp}
                    depth={depth}
                    offsetMs={offsetMs}
                    leftPct={leftPct}
                    widthPct={widthPct}
                    kindMeta={kindMeta}
                    isError={isError}
                    isExpanded={isExpanded}
                    onToggle={() => setExpandedId(isExpanded ? null : sp.id)}
                  />
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
});

const SpanRowGroup = memo(function SpanRowGroup({
  span,
  depth,
  offsetMs,
  leftPct,
  widthPct,
  kindMeta,
  isError,
  isExpanded,
  onToggle,
}: {
  span: WaterfallSpanRecord;
  depth: number;
  offsetMs: number;
  leftPct: number;
  widthPct: number;
  kindMeta: { badge: string; bar: string; label: string };
  isError: boolean;
  isExpanded: boolean;
  onToggle: () => void;
}) {
  return (
    <>
      <tr
        onClick={onToggle}
        className={`border-b border-[#252526]/70 cursor-pointer transition-colors ${
          isError
            ? "bg-rose-500/[0.05] hover:bg-rose-500/[0.1]"
            : isExpanded
              ? "bg-[#2A2D2E]/80"
              : "hover:bg-[#252526]/70"
        }`}
      >
        {/* Span Name + Kind + Hierarchy Depth */}
        <td className="px-3 py-1.5 align-middle">
          <button
            type="button"
            aria-expanded={isExpanded}
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
            className="w-full text-left flex items-center gap-1.5 min-w-0 focus:outline-none"
            style={{ paddingLeft: `${depth * 14}px` }}
          >
            {isExpanded ? (
              <ChevronDown className="w-3 h-3 text-[#858585] shrink-0" />
            ) : (
              <ChevronRight className="w-3 h-3 text-[#858585] shrink-0" />
            )}
            <span
              className={`px-1.5 py-0.5 rounded border text-[9px] font-mono uppercase shrink-0 ${kindMeta.badge}`}
            >
              {kindMeta.label}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="font-mono text-[11px] text-[#E5E5E5] truncate">
                  {span.name}
                </span>
                {isError ? (
                  <XCircle className="w-3 h-3 text-rose-400 shrink-0" />
                ) : (
                  <CheckCircle2 className="w-3 h-3 text-emerald-400/70 shrink-0" />
                )}
              </div>
              {span.phase && (
                <div className="text-[10px] font-mono text-[#6E7681] truncate">
                  {span.phase}
                </div>
              )}
            </div>
          </button>
        </td>

        {/* Model / Provider */}
        <td className="px-2.5 py-1.5 font-mono text-[11px] text-[#9CDCFE] truncate max-w-[160px]">
          {span.provider && span.model
            ? span.model === "auto" || span.model === "default"
              ? span.provider
              : `${span.provider}/${span.model}`
            : span.model || span.provider || "—"}
        </td>

        {/* True Gantt Waterfall Track */}
        <td className="px-3 py-1.5 align-middle">
          <div
            className="relative h-5 rounded bg-[#141414] border border-[#252526] overflow-hidden flex items-center"
            title={`+${formatSpanDuration(offsetMs)} offset · ${formatSpanDuration(span.durationMs)} duration`}
          >
            {/* Quarter guide lines */}
            <span aria-hidden="true" className="absolute left-1/4 top-0 bottom-0 w-px bg-[#252526]" />
            <span aria-hidden="true" className="absolute left-1/2 top-0 bottom-0 w-px bg-[#252526]" />
            <span aria-hidden="true" className="absolute left-3/4 top-0 bottom-0 w-px bg-[#252526]" />

            <div
              className={`absolute h-2.5 rounded-sm ${isError ? "bg-rose-500" : kindMeta.bar}`}
              style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
            />
          </div>
        </td>

        {/* Latency */}
        <td className="px-2.5 py-1.5 font-mono text-[11px] text-[#CCCCCC] text-right tabular-nums whitespace-nowrap">
          {formatSpanDuration(span.durationMs)}
        </td>

        {/* Tokens */}
        <td className="px-2.5 py-1.5 font-mono text-[11px] text-[#9E9E9E] text-right tabular-nums whitespace-nowrap">
          {span.totalTokens > 0 ? span.totalTokens.toLocaleString() : "—"}
        </td>

        {/* Credits */}
        <td className="px-3 py-1.5 font-mono text-[11px] text-[#FFC900] text-right tabular-nums whitespace-nowrap">
          {span.credits > 0 ? span.credits.toFixed(3) : "—"}
        </td>
      </tr>

      {isExpanded && (
        <tr className="border-b border-[#252526] bg-[#141414]">
          <td colSpan={6} className="px-4 py-3 text-[11px] font-mono text-[#CCCCCC]">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div>
                <div className="text-[10px] uppercase text-[#6E7681]">Span / Parent ID</div>
                <div className="truncate text-[#CCCCCC]">
                  {span.spanId}
                  {span.parentSpanId ? ` ← ${span.parentSpanId}` : " (root)"}
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase text-[#6E7681]">Timeline Offset</div>
                <div className="text-[#CCCCCC] tabular-nums">
                  +{formatSpanDuration(offsetMs)} ({formatSpanDuration(span.durationMs)})
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase text-[#6E7681]">Prompt / Completion</div>
                <div className="text-[#CCCCCC] tabular-nums">
                  {span.totalTokens > 0
                    ? `${span.promptTokens.toLocaleString()} in / ${span.completionTokens.toLocaleString()} out`
                    : "No LLM tokens"}
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase text-[#6E7681]">Status / Cost</div>
                <div className={isError ? "text-rose-300" : "text-emerald-300"}>
                  {span.status} · {span.credits > 0 ? `${span.credits.toFixed(4)} cr` : "0 cr"}
                </div>
              </div>
            </div>

            {span.error && (
              <div className="mt-2.5 rounded border border-rose-500/30 bg-rose-500/10 p-2 text-rose-200 whitespace-pre-wrap [overflow-wrap:anywhere]">
                {span.error}
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
});
