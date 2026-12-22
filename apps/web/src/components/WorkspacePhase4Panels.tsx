"use client";

import { memo, useEffect, useRef, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  FileDiff,
  GitBranch,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  Terminal,
} from "lucide-react";
import { DiffPatchView, DiffFileListItem, DiffModeToggle, type DiffViewMode, WORKSPACE_DIFF_TONES } from "@/components/DiffPatchView";
import { FileTypeIcon } from "@/components/workspace/FileTypeIcon";
import { formatSpanDuration, SpanWaterfallView } from "@/components/workspace/SpanWaterfallTable";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export interface ConversationTurnRecord {
  id: string;
  timestamp: string;
  mode: "initial" | "iterate" | "replan" | "ask" | "edit";
  prompt: string;
  summary: string;
  routes: string[];
  filesChanged: string[];
  checkpoint?: string;
  status: "READY" | "FAILED";
  creditsUsed: number;
  /** Reply of an "ask" turn (no code was changed). */
  answer?: string;
  /** Clickable follow-up prompt suggestions surfaced after the turn completes. */
  suggestedNextSteps?: string[];
}

export interface GitCheckpointItem {
  hash: string;
  shortHash: string;
  message: string;
  timestamp: string;
}

export interface DiffFileItem {
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
  patch: string;
}

export interface RunDiffResponse {
  fromHash: string;
  toHash: string;
  files: DiffFileItem[];
  source: "sandbox" | "snapshot";
  note?: string;
}

export interface TraceSpanItem {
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
}

export interface UsageEventItem {
  id: string;
  kind: string;
  provider?: string;
  model?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  credits: number;
  createdAt: string;
}

export interface RunTracesResponse {
  traceId?: string;
  summary: {
    traceId?: string;
    spanCount: number;
    llmCalls: number;
    toolCalls: number;
    gateChecks: number;
    rollbacks: number;
    errorSpans: number;
    totalDurationMs: number;
    totalTokens: number;
    totalCredits: number;
  };
  spans: TraceSpanItem[];
  usageEvents: UsageEventItem[];
}

export type TokenStreamSignal =
  | { kind: "chunk"; role?: string; delta: string }
  | { kind: "clear" };

export class TokenStreamBus {
  private readonly listeners = new Set<(evt: TokenStreamSignal) => void>();

  subscribe(fn: (evt: TokenStreamSignal) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  pushChunk(role: string | undefined, delta: string): void {
    for (const fn of this.listeners) fn({ kind: "chunk", role, delta });
  }

  /** Drops the buffered text (new phase, or the server signalled a stream reset). */
  clear(): void {
    for (const fn of this.listeners) fn({ kind: "clear" });
  }
}

const MAX_STREAM_CHARS = 8000;

export const LiveTokenStreamContainer = memo(function LiveTokenStreamContainer({
  bus,
  activePhase,
  isBuilding,
}: {
  bus: TokenStreamBus;
  activePhase: string;
  isBuilding: boolean;
}) {
  const [streamText, setStreamText] = useState("");
  const [streamRole, setStreamRole] = useState("");

  // Token chunks arrive many times per second; buffer them and commit once per animation frame.
  useEffect(() => {
    let pending = "";
    let pendingRole: string | undefined;
    let frame: number | null = null;

    const flush = () => {
      frame = null;
      const text = pending;
      const role = pendingRole;
      pending = "";
      pendingRole = undefined;
      if (role) setStreamRole(role);
      if (text) {
        setStreamText((prev) => {
          const combined = prev + text;
          return combined.length > MAX_STREAM_CHARS ? combined.slice(-MAX_STREAM_CHARS) : combined;
        });
      }
    };

    const unsubscribe = bus.subscribe((evt) => {
      if (evt.kind === "clear") {
        pending = "";
        pendingRole = undefined;
        if (frame !== null) {
          cancelAnimationFrame(frame);
          frame = null;
        }
        setStreamText("");
        setStreamRole("");
        return;
      }
      if (evt.role) pendingRole = evt.role;
      pending += evt.delta;
      if (pending.length > MAX_STREAM_CHARS) pending = pending.slice(-MAX_STREAM_CHARS);
      if (frame === null) frame = requestAnimationFrame(flush);
    });

    return () => {
      unsubscribe();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [bus]);

  return (
    <LiveTokenStreamCard
      streamText={streamText}
      streamRole={streamRole}
      activePhase={activePhase}
      isBuilding={isBuilding}
      onClear={() => setStreamText("")}
    />
  );
});

const STREAM_ROLE_LABELS: Record<string, string> = {
  planner: "Architect plan",
  coder: "Code generation",
  fixer: "Repair assistant",
  triage: "Build diagnostics",
};

const CONCAT_TOOL_CALL_RE = /\}(?=(?:readFile|writeFile|applyPatch|deleteFile|listFiles|grep|runTypecheck|installPackage|listDocs)\()/g;

function formatStreamPreview(text: string): string {
  return text.replace(CONCAT_TOOL_CALL_RE, "}\n");
}

export function LiveTokenStreamCard({
  streamText,
  streamRole,
  activePhase,
  isBuilding,
  onClear,
}: {
  streamText: string;
  streamRole: string;
  activePhase: string;
  isBuilding: boolean;
  onClear: () => void;
}) {
  const preRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
  }, [streamText]);

  if (!isBuilding && !streamText) return null;

  const formattedStream = streamText ? formatStreamPreview(streamText) : "";
  const title = STREAM_ROLE_LABELS[streamRole] ?? (streamRole ? `${streamRole} stream` : "Live stream");

  return (
    <div className="rounded-lg border border-[#2D2D30] bg-[#141414] overflow-hidden font-sans">
      <div className="px-2.5 py-1.5 bg-[#1F1F1F] border-b border-[#252526] flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          {isBuilding ? (
            <Loader2 className="w-3 h-3 animate-spin text-[#FFC900] shrink-0" />
          ) : (
            <Terminal className="w-3 h-3 text-[#858585] shrink-0" />
          )}
          <span className="text-[11px] font-medium text-[#F5F3EF] truncate">
            {title}
          </span>
        </div>
        {streamText && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onClear}
            className="h-5 px-1.5 text-[10px] text-[#858585] hover:text-white shrink-0"
          >
            Clear
          </Button>
        )}
      </div>
      <pre
        ref={preRef}
        aria-live="off"
        className="px-3 py-2.5 max-h-24 overflow-y-auto overflow-x-hidden no-scrollbar whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[11px] leading-[17px] text-[#CCCCCC]"
      >
        {formattedStream || "Waiting for response..."}
      </pre>
    </div>
  );
}

const TURN_MODE_LABELS: Record<string, string> = {
  initial: "initial",
  iterate: "feature",
  replan: "replan",
  ask: "question",
  edit: "small edit",
};

export const ConversationMemoryCard = memo(function ConversationMemoryCard({
  turns,
}: {
  turns: ConversationTurnRecord[];
}) {
  const [expanded, setExpanded] = useState(false);

  if (!turns || turns.length === 0) return null;

  return (
    <div className="border-b border-[#1B1E24] bg-[#08090B]">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="w-full px-4 py-2.5 flex items-center justify-between text-xs text-neutral-300 hover:text-[#F5F3EF] transition"
      >
        <span className="flex items-center gap-1.5 font-medium">
          <History className="w-3.5 h-3.5 text-[#FFC900]" />
          Turn Memory ({turns.length})
        </span>
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5 text-neutral-500" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-neutral-500" />
        )}
      </button>

      {expanded && (
        <ul className="px-4 pb-3 space-y-2 max-h-56 overflow-y-auto">
          {turns
            .slice()
            .reverse()
            .map((t) => (
              <li
                key={t.id}
                className="rounded-lg border border-[#1B1E24] bg-[#0F1115] p-2.5 space-y-1 text-[11px]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="uppercase tracking-wide font-semibold text-[#FFC900] text-[10px]">
                    {TURN_MODE_LABELS[t.mode] ?? t.mode}
                  </span>
                  <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                    <span>{t.creditsUsed.toFixed(2)} cr</span>
                    <Badge
                      variant="outline"
                      className={`h-4 px-1.5 rounded text-[10px] ${
                        t.status === "READY"
                          ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                          : "border-rose-500/40 bg-rose-500/10 text-rose-300"
                      }`}
                    >
                      {t.status}
                    </Badge>
                  </div>
                </div>
                <p className="text-[#F5F3EF] line-clamp-2 font-medium">{t.prompt}</p>
                <p className="text-neutral-400 line-clamp-2">
                  {t.mode === "ask" && t.answer ? t.answer : t.summary}
                </p>
                <div className="flex flex-wrap items-center gap-2 text-[10px] text-neutral-500 pt-0.5">
                  <span>
                    {t.mode === "ask" ? "No code changed" : `${t.filesChanged.length} file change(s)`}
                  </span>
                  {t.checkpoint && (
                    <span className="font-mono text-neutral-400">@{t.checkpoint.slice(0, 7)}</span>
                  )}
                </div>
              </li>
            ))}
        </ul>
      )}
    </div>
  );
});

export const DiffAndCheckpointsPanel = memo(function DiffAndCheckpointsPanel({
  checkpoints,
  currentHash,
  diff,
  fromHash,
  toHash,
  loading,
  rollingBack,
  sandboxLive,
  onChangeFrom,
  onChangeTo,
  onRefresh,
  onSelectCompare,
  onRequestRollback,
}: {
  checkpoints: GitCheckpointItem[];
  currentHash?: string;
  diff: RunDiffResponse | null;
  fromHash: string;
  toHash: string;
  loading: boolean;
  rollingBack: boolean;
  sandboxLive: boolean;
  onChangeFrom: (val: string) => void;
  onChangeTo: (val: string) => void;
  onRefresh: () => void;
  onSelectCompare: (from: string, to: string) => void;
  onRequestRollback: (cp: GitCheckpointItem) => void;
}) {
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
  const [diffViewMode, setDiffViewMode] = useState<DiffViewMode>("unified");
  const [prevDiff, setPrevDiff] = useState(diff);
  if (prevDiff !== diff) {
    // A new diff was loaded: fall back to its first file unless the selected one is still there.
    setPrevDiff(diff);
    if (selectedDiffFile && !diff?.files.some((f) => f.path === selectedDiffFile)) {
      setSelectedDiffFile(null);
    }
  }

  const activeFile =
    diff?.files.find((f) => f.path === selectedDiffFile) ?? diff?.files[0] ?? null;

  return (
    <div className="flex flex-col flex-1 h-full min-h-[420px] lg:min-h-0 bg-[#181818] overflow-hidden">
      {/* Controls Bar */}
      <div className="shrink-0 border-b border-[#252526] px-3 py-2 flex flex-wrap items-center justify-between gap-2.5 bg-[#1F1F1F]">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <div className="flex items-center gap-1.5">
            <label htmlFor="diff-from-select" className="text-muted-foreground">
              From
            </label>
            <Select
              value={fromHash || "__base__"}
              onValueChange={(v) => onChangeFrom(v === "__base__" ? "" : v)}
            >
              <SelectTrigger id="diff-from-select" size="sm" className="bg-background text-xs font-mono min-w-[160px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__base__">Base Checkpoint</SelectItem>
                {checkpoints.map((cp) => (
                  <SelectItem key={cp.hash} value={cp.hash}>
                    {cp.shortHash} — {cp.message.slice(0, 32)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center gap-1.5">
            <label htmlFor="diff-to-select" className="text-muted-foreground">
              To
            </label>
            <Select
              value={toHash || "__head__"}
              onValueChange={(v) => onChangeTo(v === "__head__" ? "" : v)}
            >
              <SelectTrigger id="diff-to-select" size="sm" className="bg-background text-xs font-mono min-w-[160px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__head__">Latest HEAD</SelectItem>
                {checkpoints.map((cp) => (
                  <SelectItem key={cp.hash} value={cp.hash}>
                    {cp.shortHash} — {cp.message.slice(0, 32)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={loading}>
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh Diff
        </Button>
      </div>

      {/* Checkpoint Timeline + Rollback Bar */}
      <div className="shrink-0 border-b border-[#252526] px-3 py-2 bg-[#181818]">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[11px] uppercase tracking-wider text-[#BBBBBB] font-semibold flex items-center gap-1.5">
            <GitBranch className="w-3.5 h-3.5 text-[#FFC900]" />
            Git Checkpoints ({checkpoints.length})
          </span>
          {checkpoints.length > 0 && !sandboxLive && (
            <span className="text-[11px] text-amber-300">
              Hibernated to snapshot — send a follow-up prompt to rehydrate live rollback.
            </span>
          )}
        </div>

        {checkpoints.length === 0 ? (
          <p className="text-xs text-[#858585]">No checkpoints recorded yet.</p>
        ) : (
          <div className="flex gap-2 overflow-x-auto no-scrollbar pb-0.5">
            {checkpoints.map((cp, idx) => {
              const isCurrent = cp.hash === currentHash;
              const prevHash = idx > 0 ? checkpoints[idx - 1]!.hash : "";
              return (
                <Card
                  key={cp.hash}
                  size="sm"
                  className={`shrink-0 w-56 gap-1 py-2 border-[#2D2D30] ${
                    isCurrent
                      ? "border-[#FFC900]/50 ring-1 ring-[#FFC900]/25 bg-[#252526]"
                      : "bg-[#1F1F1F] hover:border-[#3C3C3C]"
                  }`}
                >
                  <CardContent className="px-2.5 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[#2D2D30] text-[#FFC900]">
                        {cp.shortHash}
                      </span>
                      <span className="text-[10px] text-[#858585] tabular-nums">
                        {new Date(cp.timestamp).toLocaleTimeString()}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#CCCCCC] truncate">{cp.message}</p>
                    <div className="flex items-center gap-1.5 pt-0.5">
                      {prevHash && (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => onSelectCompare(prevHash, cp.hash)}
                          className="text-[10px]"
                        >
                          View Delta
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={!sandboxLive || rollingBack}
                        onClick={() => onRequestRollback(cp)}
                        className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-300 hover:bg-amber-500/20 hover:text-amber-200 ml-auto"
                      >
                        <RotateCcw className="w-3 h-3" />
                        Rollback
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </div>

      {/* Main Diff Split */}
      {diff?.note ? (
        <div className="p-6 text-xs text-muted-foreground">{diff.note}</div>
      ) : !diff || diff.files.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-2">
          <FileDiff className="w-7 h-7 text-neutral-600" />
          <p className="text-sm text-neutral-300 font-medium">No file changes between selected checkpoints</p>
          <p className="text-xs text-muted-foreground">
            Select two different commits above or complete a code generation pass to inspect diffs.
          </p>
        </div>
      ) : (
        <div className="flex-1 grid grid-cols-12 min-h-0 lg:grid-rows-[minmax(0,1fr)] overflow-hidden bg-[#181818]">
          {/* VS Code Changes Sidebar */}
          <div className="col-span-4 border-r border-[#252526] bg-[#181818] flex flex-col h-full min-h-0 max-h-[460px] lg:max-h-none overflow-hidden">
            <div className="shrink-0 h-9 px-3 border-b border-[#252526] flex items-center justify-between gap-2 select-none">
              <span className="text-[11px] font-semibold tracking-wider uppercase text-[#BBBBBB]">
                Changes
              </span>
              <span className="text-[10px] font-mono text-[#858585] tabular-nums">
                ({diff.files.length})
              </span>
            </div>
            <ScrollArea className="flex-1 min-h-0 overflow-hidden">
              <div className="py-1">
                {diff.files.map((f) => (
                  <DiffFileListItem
                    key={f.path}
                    path={f.path}
                    status={f.status}
                    additions={f.additions}
                    deletions={f.deletions}
                    selected={activeFile?.path === f.path}
                    onSelect={() => setSelectedDiffFile(f.path)}
                  />
                ))}
              </div>
            </ScrollArea>
          </div>

          {/* VS Code Diff Editor Pane */}
          <div className="col-span-8 bg-[#1E1E1E] flex flex-col h-full min-h-0 max-h-[460px] lg:max-h-none overflow-hidden">
            {activeFile && (
              <div className="shrink-0 h-9 px-3 bg-[#252526] border-b border-[#181818] flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <FileTypeIcon path={activeFile.path} className="w-3.5 h-3.5 shrink-0" />
                  <span className="font-mono text-[12px] text-[#FFFFFF] truncate">
                    {activeFile.path}
                  </span>
                  <span className="text-[10px] font-mono text-[#858585] shrink-0 tabular-nums">
                    <span className="text-[#3FB950]">+{activeFile.additions}</span>{" "}
                    <span className="text-[#F85149]">-{activeFile.deletions}</span>
                  </span>
                </div>
                <DiffModeToggle mode={diffViewMode} onChange={setDiffViewMode} />
              </div>
            )}

            <ScrollArea className="flex-1 min-h-0 overflow-hidden bg-[#1E1E1E]">
              {activeFile ? (
                <DiffPatchView
                  patch={activeFile.patch}
                  tones={WORKSPACE_DIFF_TONES}
                  viewMode={diffViewMode}
                />
              ) : null}
              <ScrollBar orientation="horizontal" />
            </ScrollArea>
          </div>
        </div>
      )}
    </div>
  );
});

export const TracesAndTelemetryPanel = memo(function TracesAndTelemetryPanel({
  data,
  loading,
  onRefresh,
}: {
  data: RunTracesResponse | null;
  loading: boolean;
  onRefresh: () => void;
}) {
  const errorCount = data?.summary.errorSpans ?? 0;

  return (
    <div className="flex flex-col flex-1 h-full min-h-[420px] lg:min-h-0 bg-[#181818] overflow-y-auto p-4 sm:p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold text-[#F5F3EF] flex items-center gap-2">
            <Activity className="w-4 h-4 text-[#FFC900]" />
            Run Observability &amp; Span Waterfall
          </h2>
          {data?.traceId && (
            <p className="text-[11px] font-mono text-[#858585]">Trace ID: {data.traceId}</p>
          )}
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={loading}>
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh Traces
        </Button>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          {
            label: "Total Spans",
            value: String(data?.summary.spanCount ?? 0),
            sub: errorCount > 0 ? `${errorCount} failed` : `${data?.summary.gateChecks ?? 0} gates`,
            subCls: errorCount > 0 ? "text-rose-400" : "text-[#858585]",
          },
          {
            label: "Total Duration",
            value: formatSpanDuration(data?.summary.totalDurationMs ?? 0),
            sub: `${data?.summary.rollbacks ?? 0} rollback(s)`,
            subCls: "text-[#858585]",
          },
          {
            label: "LLM / Tool Calls",
            value: `${data?.summary.llmCalls ?? 0} / ${data?.summary.toolCalls ?? 0}`,
            sub: `${(data?.summary.totalTokens ?? 0).toLocaleString()} tokens`,
            subCls: "text-[#858585]",
          },
          {
            label: "Metered Credits",
            value: `${(data?.summary.totalCredits ?? 0).toFixed(3)} cr`,
            sub: `${data?.usageEvents.length ?? 0} ledger entries`,
            subCls: "text-[#858585]",
          },
        ].map((card) => (
          <Card key={card.label} size="sm" className="bg-[#1F1F1F] border-[#2D2D30] gap-0.5 py-2.5">
            <CardHeader className="px-3.5 pb-0">
              <CardTitle className="text-[11px] font-normal text-[#858585]">
                {card.label}
              </CardTitle>
            </CardHeader>
            <CardContent className="px-3.5 space-y-0.5">
              <p className="text-base font-semibold text-[#F5F3EF] font-mono tabular-nums">
                {card.value}
              </p>
              <p className={`text-[10px] font-mono ${card.subCls}`}>{card.sub}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* True Gantt Span Waterfall */}
      <SpanWaterfallView spans={data?.spans ?? []} traceId={data?.traceId} />

      {/* Itemized Credit Ledger */}
      {data && data.usageEvents.length > 0 && (
        <Card className="bg-[#1F1F1F] border-[#2D2D30] overflow-hidden py-0 gap-0">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <caption className="px-4 py-2 text-left text-[11px] uppercase tracking-wider font-semibold text-[#BBBBBB] bg-[#1F1F1F] border-b border-[#252526]">
                Usage Credit Ledger ({data.usageEvents.length} recent entries)
              </caption>
              <thead>
                <tr className="border-b border-[#252526] text-[10px] uppercase tracking-wider text-[#858585] bg-[#181818]">
                  <th scope="col" className="px-3 py-2 font-semibold">
                    Kind
                  </th>
                  <th scope="col" className="px-3 py-2 font-semibold">
                    Provider / Model
                  </th>
                  <th scope="col" className="px-3 py-2 font-semibold text-right">
                    Tokens
                  </th>
                  <th scope="col" className="px-3 py-2 font-semibold text-right">
                    Credits
                  </th>
                </tr>
              </thead>
              <tbody className="bg-[#1E1E1E]">
                {data.usageEvents.map((u) => (
                  <tr key={u.id} className="border-b border-[#252526]/70 hover:bg-[#252526]/50">
                    <td className="px-3 py-1.5 font-mono text-[11px] text-[#E5E5E5]">{u.kind}</td>
                    <td className="px-3 py-1.5 font-mono text-[11px] text-[#9CDCFE]">
                      {u.provider && u.model ? `${u.provider}/${u.model}` : "runtime"}
                    </td>
                    <td className="px-3 py-1.5 font-mono text-[11px] text-[#CCCCCC] text-right tabular-nums">
                      {u.totalTokens.toLocaleString()}
                    </td>
                    <td className="px-3 py-1.5 font-mono text-[11px] text-[#FFC900] text-right tabular-nums">
                      {u.credits.toFixed(3)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
});
