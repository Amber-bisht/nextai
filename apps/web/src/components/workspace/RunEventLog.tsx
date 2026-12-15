"use client";

import { memo, useMemo, useState } from "react";
import {
  CheckCircle2,
  Cpu,
  Database,
  FileCode2,
  FileSearch,
  Loader2,
  Package,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { RunEvent } from "@/lib/types";

const DEFAULT_VISIBLE = 8;

type StepKind =
  | "read"
  | "write"
  | "search"
  | "check"
  | "install"
  | "delete"
  | "plan"
  | "db"
  | "sandbox"
  | "repair"
  | "ready"
  | "failed"
  | "info";

interface GroupedStep {
  key: string;
  phase: string;
  kind: StepKind;
  label: string;
  count: number;
  timestamp: string;
  groupTag?: string;
}

function classifyToolMessage(msg: string): { kind: StepKind; groupTag: string; singular: string; plural: (n: number) => string } | null {
  const m = /^(?:Repair tool|Tool):\s*(\w+)$/i.exec(msg.trim());
  if (!m) return null;
  const tool = m[1]!;
  switch (tool) {
    case "readFile":
      return { kind: "read", groupTag: "readFile", singular: "Read file", plural: (n) => `Read ${n} files` };
    case "writeFile":
      return { kind: "write", groupTag: "writeFile", singular: "Created / updated file", plural: (n) => `Updated ${n} files` };
    case "applyPatch":
      return { kind: "write", groupTag: "applyPatch", singular: "Patched file", plural: (n) => `Patched ${n} files` };
    case "deleteFile":
      return { kind: "delete", groupTag: "deleteFile", singular: "Removed file", plural: (n) => `Removed ${n} files` };
    case "listFiles":
    case "grep":
      return { kind: "search", groupTag: "scan", singular: "Inspected codebase", plural: (n) => `Inspected codebase (${n}×)` };
    case "runTypecheck":
      return { kind: "check", groupTag: "runTypecheck", singular: "Ran TypeScript check", plural: (n) => `Ran TypeScript check (${n}×)` };
    case "installPackage":
      return { kind: "install", groupTag: "installPackage", singular: "Installed package", plural: (n) => `Installed ${n} packages` };
    default:
      return { kind: "info", groupTag: tool, singular: `Ran ${tool}`, plural: (n) => `Ran ${tool} (${n}×)` };
  }
}

function classifyPhaseKind(phase: string): StepKind {
  switch (phase) {
    case "PREFLIGHT":
    case "PLAN":
      return "plan";
    case "PROVISION_DB":
      return "db";
    case "BOOT_SANDBOX":
      return "sandbox";
    case "GATE_CHECK":
      return "check";
    case "REPAIR":
      return "repair";
    case "READY":
      return "ready";
    case "FAILED":
      return "failed";
    default:
      return "info";
  }
}

function groupEvents(events: RunEvent[]): GroupedStep[] {
  const out: GroupedStep[] = [];
  for (let i = 0; i < events.length; i++) {
    const evt = events[i]!;
    const toolInfo = classifyToolMessage(evt.message);
    const prev = out[out.length - 1];
    if (toolInfo && prev && prev.groupTag === toolInfo.groupTag && prev.phase === evt.phase) {
      prev.count += 1;
      prev.label = toolInfo.plural(prev.count);
      prev.timestamp = evt.timestamp;
      continue;
    }
    const key = evt.id || `${evt.timestamp}|${evt.phase}|${i}`;
    if (toolInfo) {
      out.push({
        key,
        phase: evt.phase,
        kind: toolInfo.kind,
        label: toolInfo.singular,
        count: 1,
        timestamp: evt.timestamp,
        groupTag: toolInfo.groupTag,
      });
    } else {
      out.push({
        key,
        phase: evt.phase,
        kind: classifyPhaseKind(evt.phase),
        label: evt.message,
        count: 1,
        timestamp: evt.timestamp,
      });
    }
  }
  return out;
}

function StepIcon({ kind, active }: { kind: StepKind; active: boolean }) {
  if (active) return <Loader2 className="w-3.5 h-3.5 animate-spin text-primary shrink-0" />;
  switch (kind) {
    case "read":
      return <FileSearch className="w-3.5 h-3.5 text-sky-400 shrink-0" />;
    case "write":
      return <FileCode2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
    case "search":
      return <Search className="w-3.5 h-3.5 text-neutral-400 shrink-0" />;
    case "check":
      return <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
    case "install":
      return <Package className="w-3.5 h-3.5 text-amber-300 shrink-0" />;
    case "delete":
      return <Trash2 className="w-3.5 h-3.5 text-rose-400 shrink-0" />;
    case "plan":
      return <Sparkles className="w-3.5 h-3.5 text-primary shrink-0" />;
    case "db":
      return <Database className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
    case "sandbox":
      return <Cpu className="w-3.5 h-3.5 text-sky-400 shrink-0" />;
    case "repair":
      return <Wrench className="w-3.5 h-3.5 text-amber-300 shrink-0" />;
    case "ready":
      return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
    case "failed":
      return <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />;
    default:
      return <Terminal className="w-3.5 h-3.5 text-neutral-400 shrink-0" />;
  }
}

/** Clean vertical agent step timeline with grouped tool events and no inner scrollbars. */
export const RunEventLog = memo(function RunEventLog({
  events,
  isBuilding = false,
}: {
  events: RunEvent[];
  isBuilding?: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const grouped = useMemo(() => groupEvents(events), [events]);
  const hiddenCount = showAll ? 0 : Math.max(0, grouped.length - DEFAULT_VISIBLE);
  const visible = hiddenCount > 0 ? grouped.slice(hiddenCount) : grouped;

  if (visible.length === 0) return null;

  return (
    <div className="space-y-2 font-sans">
      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="text-[11px] text-muted-foreground hover:text-foreground underline underline-offset-4 transition cursor-pointer"
        >
          Show {hiddenCount} earlier {hiddenCount === 1 ? "step" : "steps"}
        </button>
      )}

      {showAll && grouped.length > DEFAULT_VISIBLE && (
        <button
          type="button"
          onClick={() => setShowAll(false)}
          className="text-[11px] text-muted-foreground hover:text-foreground underline underline-offset-4 transition cursor-pointer"
        >
          Show latest {DEFAULT_VISIBLE} steps
        </button>
      )}

      <div className="relative pl-4 space-y-2 before:content-[''] before:absolute before:left-[6px] before:top-2 before:bottom-2 before:w-px before:bg-border">
        {visible.map((step, idx) => {
          const isCurrentActive = isBuilding && idx === visible.length - 1;
          return (
            <div key={step.key} className="relative flex items-start justify-between gap-2 text-xs">
              <span className="absolute -left-4 top-0.5 bg-card p-0.5 rounded-full">
                <StepIcon kind={step.kind} active={isCurrentActive} />
              </span>
              <div className="min-w-0 flex items-center gap-1.5 flex-wrap">
                <span
                  className={`leading-snug [overflow-wrap:anywhere] ${
                    step.kind === "failed"
                      ? "text-rose-300"
                      : isCurrentActive
                        ? "text-foreground font-medium"
                        : "text-neutral-300"
                  }`}
                >
                  {step.label}
                </span>
                {step.count > 1 && (
                  <Badge
                    variant="secondary"
                    className="h-4 px-1.5 text-[10px] font-normal text-muted-foreground tabular-nums"
                  >
                    ×{step.count}
                  </Badge>
                )}
              </div>
              <span className="text-[10px] text-neutral-500 tabular-nums shrink-0 pt-0.5">
                {new Date(step.timestamp).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                  hour12: false,
                })}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
});
