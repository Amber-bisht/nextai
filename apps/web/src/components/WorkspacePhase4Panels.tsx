"use client";

import { memo, useEffect, useRef, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Clock,
  FileDiff,
  GitBranch,
  History,
  RefreshCw,
  RotateCcw,
  Sparkles,
  XCircle,
} from "lucide-react";
import { DiffPatchView, WORKSPACE_DIFF_TONES } from "@/components/DiffPatchView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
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

  return (
    <Card size="sm" className="bg-card overflow-hidden font-sans gap-0 py-0">
      <div className="px-3 py-2 border-b border-border flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Sparkles className="w-3.5 h-3.5 text-primary shrink-0" />
          <span className="text-[11px] font-semibold text-foreground truncate">
            Live Model Stream ({streamRole || activePhase})
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {isBuilding && (
            <progress
              aria-label="Model output streaming"
              className="w-14 h-1.5 accent-[#FFC900]"
            />
          )}
          {streamText && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onClear}
              className="h-5 px-1.5 text-[10px] text-muted-foreground hover:text-foreground"
            >
              Clear
            </Button>
          )}
        </div>
      </div>
      <pre
        ref={preRef}
        aria-live="off"
        className="p-2.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-neutral-300 bg-background"
      >
        {streamText || `Waiting for streamed tokens in ${activePhase.replaceAll("_", " ")}...`}
      </pre>
    </Card>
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
    <div className="flex flex-col h-full min-h-[540px] bg-[#08090B]">
      {/* Controls Bar */}
      <div className="border-b border-border px-4 py-3 flex flex-wrap items-center justify-between gap-3 bg-card/60">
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
      <div className="border-b border-border px-4 py-3 bg-background">
        <div className="flex items-center justify-between mb-2">
          <span className="text-[11px] uppercase tracking-wider text-muted-foreground font-medium flex items-center gap-1.5">
            <GitBranch className="w-3.5 h-3.5 text-primary" />
            Git Checkpoints ({checkpoints.length})
          </span>
          {!sandboxLive && (
            <span className="text-[11px] text-amber-300">
              Hibernated to snapshot — send a follow-up prompt to rehydrate live rollback.
            </span>
          )}
        </div>

        {checkpoints.length === 0 ? (
          <p className="text-xs text-muted-foreground">No checkpoints recorded yet.</p>
        ) : (
          <div className="flex gap-2 overflow-x-auto pb-1">
            {checkpoints.map((cp, idx) => {
              const isCurrent = cp.hash === currentHash;
              const prevHash = idx > 0 ? checkpoints[idx - 1]!.hash : "";
              return (
                <Card
                  key={cp.hash}
                  size="sm"
                  className={`shrink-0 w-60 gap-1.5 py-2.5 ${
                    isCurrent
                      ? "border-primary/50 ring-primary/35 bg-primary/10"
                      : "bg-card"
                  }`}
                >
                  <CardContent className="px-2.5 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[11px] text-primary">{cp.shortHash}</span>
                      <span className="text-[10px] text-muted-foreground">
                        {new Date(cp.timestamp).toLocaleTimeString()}
                      </span>
                    </div>
                    <p className="text-xs text-foreground truncate">{cp.message}</p>
                    <div className="flex items-center gap-1.5 pt-1">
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
        <div className="flex-1 grid grid-cols-12 min-h-0">
          <ScrollArea className="col-span-4 border-r border-border bg-background h-full max-h-[calc(100vh-18rem)]">
            <div className="p-2 space-y-1">
              {diff.files.map((f) => {
                const selected = activeFile?.path === f.path;
                return (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => setSelectedDiffFile(f.path)}
                    className={`w-full text-left px-2.5 py-2 rounded-lg text-xs font-mono space-y-1 transition ${
                      selected
                        ? "bg-primary/15 text-primary border border-primary/30"
                        : "text-neutral-300 hover:bg-card border border-transparent"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate">{f.path}</span>
                      <span
                        className={`text-[10px] uppercase shrink-0 ${
                          f.status === "added"
                            ? "text-emerald-400"
                            : f.status === "deleted"
                              ? "text-rose-400"
                              : "text-amber-300"
                        }`}
                      >
                        {f.status}
                      </span>
                    </div>
                    <div className="text-[10px] text-muted-foreground flex gap-2">
                      <span className="text-emerald-400">+{f.additions}</span>
                      <span className="text-rose-400">-{f.deletions}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </ScrollArea>

          <ScrollArea className="col-span-8 bg-card/40 h-full max-h-[calc(100vh-18rem)]">
            <div className="p-3 font-mono text-xs">
              {activeFile ? (
                <DiffPatchView
                  patch={activeFile.patch}
                  tones={WORKSPACE_DIFF_TONES}
                  className="space-y-0.5"
                />
              ) : null}
            </div>
          </ScrollArea>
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
  const maxSpanMs = Math.max(
    1,
    ...(data?.spans.map((s) => s.durationMs) ?? [1]),
  );

  return (
    <div className="flex flex-col h-full min-h-[540px] bg-[#08090B] overflow-y-auto p-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold text-[#F5F3EF] flex items-center gap-2">
            <Activity className="w-4 h-4 text-[#FFC900]" />
            Run Observability &amp; Span Waterfall
          </h2>
          {data?.traceId && (
            <p className="text-[11px] font-mono text-neutral-500">Trace ID: {data.traceId}</p>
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
          { label: "Total Spans", value: String(data?.summary.spanCount ?? 0) },
          {
            label: "Phase Latency",
            value: `${((data?.summary.totalDurationMs ?? 0) / 1000).toFixed(1)}s`,
          },
          {
            label: "LLM / Tool Calls",
            value: `${data?.summary.llmCalls ?? 0} / ${data?.summary.toolCalls ?? 0}`,
          },
          {
            label: "Metered Credits",
            value: `${(data?.summary.totalCredits ?? 0).toFixed(3)} cr`,
          },
        ].map((card) => (
          <Card key={card.label} size="sm" className="bg-card gap-1 py-3">
            <CardHeader className="px-3.5 pb-0">
              <CardTitle className="text-[11px] font-normal text-muted-foreground">
                {card.label}
              </CardTitle>
            </CardHeader>
            <CardContent className="px-3.5">
              <p className="text-base font-semibold text-foreground font-mono">{card.value}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Span Table */}
      <Card className="bg-card overflow-hidden py-0 gap-0">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <caption className="px-4 py-2.5 text-left text-xs font-medium text-muted-foreground border-b border-border">
              Chronological Execution Spans ({data?.spans.length ?? 0})
            </caption>
            <thead>
              <tr className="border-b border-border text-[11px] text-muted-foreground bg-background">
                <th scope="col" className="px-3 py-2 font-medium">
                  Kind
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Span
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Model / Info
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Latency
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Tokens
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Credits
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Status
                </th>
              </tr>
            </thead>
            <tbody>
              {!data || data.spans.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-6 text-center text-muted-foreground">
                    No trace spans recorded for this run yet.
                  </td>
                </tr>
              ) : (
                data.spans.map((sp) => {
                  const pct = Math.max(4, Math.round((sp.durationMs / maxSpanMs) * 100));
                  return (
                    <tr key={sp.id} className="border-b border-border/70 hover:bg-secondary/40">
                      <td className="px-3 py-2">
                        <Badge variant="outline" className="h-5 px-1.5 rounded text-[10px] font-mono bg-background text-primary">
                          {sp.kind}
                        </Badge>
                      </td>
                      <td className="px-3 py-2 font-mono text-foreground">
                        <div>{sp.name}</div>
                        {sp.phase && (
                          <div className="text-[10px] text-muted-foreground">{sp.phase}</div>
                        )}
                      </td>
                      <td className="px-3 py-2 text-neutral-300 font-mono text-[11px]">
                        {sp.provider && sp.model ? `${sp.provider}/${sp.model}` : "—"}
                      </td>
                      <td className="px-3 py-2 font-mono text-neutral-300 min-w-[120px]">
                        <div className="flex items-center gap-2">
                          <Clock className="w-3 h-3 text-muted-foreground shrink-0" />
                          <span>{sp.durationMs}ms</span>
                        </div>
                        <div className="mt-1 h-1 w-full bg-border rounded-full overflow-hidden">
                          <div
                            className="h-full bg-primary"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </td>
                      <td className="px-3 py-2 font-mono text-neutral-300">
                        {sp.totalTokens > 0 ? sp.totalTokens.toLocaleString() : "—"}
                      </td>
                      <td className="px-3 py-2 font-mono text-primary">
                        {sp.credits > 0 ? sp.credits.toFixed(3) : "—"}
                      </td>
                      <td className="px-3 py-2">
                        {sp.status === "OK" ? (
                          <span className="text-emerald-300">OK</span>
                        ) : (
                          <div className="space-y-0.5">
                            <span className="text-rose-300 inline-flex items-center gap-1">
                              <XCircle className="w-3 h-3" />
                              {sp.status}
                            </span>
                            {sp.error && (
                              <p className="text-[10px] text-rose-400 font-mono max-w-[200px] truncate">
                                {sp.error}
                              </p>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </Card>

      {/* Itemized Credit Ledger */}
      {data && data.usageEvents.length > 0 && (
        <Card className="bg-card overflow-hidden py-0 gap-0">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <caption className="px-4 py-2.5 text-left text-xs font-medium text-muted-foreground border-b border-border">
                Usage Credit Ledger ({data.usageEvents.length} recent entries)
              </caption>
              <thead>
                <tr className="border-b border-border text-[11px] text-muted-foreground bg-background">
                  <th scope="col" className="px-3 py-2 font-medium">
                    Kind
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Provider / Model
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Tokens
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Credits
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.usageEvents.map((u) => (
                  <tr key={u.id} className="border-b border-border/70">
                    <td className="px-3 py-2 font-mono text-foreground">{u.kind}</td>
                    <td className="px-3 py-2 font-mono text-neutral-300">
                      {u.provider && u.model ? `${u.provider}/${u.model}` : "runtime"}
                    </td>
                    <td className="px-3 py-2 font-mono text-neutral-300">
                      {u.totalTokens.toLocaleString()}
                    </td>
                    <td className="px-3 py-2 font-mono text-primary">{u.credits.toFixed(3)}</td>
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
