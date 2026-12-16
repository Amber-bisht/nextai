"use client";

import { memo, useMemo, useState } from "react";
import {
  CheckCircle2,
  Cpu,
  Database,
  FileCode2,
  FileSearch,
  Image as ImageIcon,
  Loader2,
  Package,
  RotateCcw,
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
  | "image"
  | "search"
  | "check"
  | "install"
  | "delete"
  | "plan"
  | "db"
  | "sandbox"
  | "repair"
  | "rollback"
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
  const m = /^(?:Repair tool|Read tool|Tool):\s*(\w+)(?:\s+(.+))?$/i.exec(msg.trim());
  if (!m) return null;
  const tool = m[1]!;
  const target = m[2]?.trim();
  const suffix = target ? ` ${target}` : " file";
  switch (tool) {
    case "readFile":
      return { kind: "read", groupTag: "readFile", singular: target ? `Read ${target}` : "Read file", plural: (n) => `Read ${n} files` };
    case "writeFile":
      return { kind: "write", groupTag: "writeFile", singular: target ? `Updated ${target}` : "Created / updated file", plural: (n) => `Updated ${n} files` };
    case "applyPatch":
      return { kind: "write", groupTag: "applyPatch", singular: `Patched${suffix}`, plural: (n) => `Patched ${n} files` };
    case "deleteFile":
      return { kind: "delete", groupTag: "deleteFile", singular: `Removed${suffix}`, plural: (n) => `Removed ${n} files` };
    case "generateImage":
      return { kind: "image", groupTag: "generateImage", singular: target ? `Generated image (${target.replace(/^storage:/, "Supabase Storage: ")})` : "Generated image", plural: (n) => `Generated ${n} images` };
    case "listFiles":
    case "grep":
      return { kind: "search", groupTag: "scan", singular: "Inspected codebase", plural: (n) => `Inspected codebase (${n}×)` };
    case "runTypecheck":
      return { kind: "check", groupTag: "runTypecheck", singular: "Ran TypeScript check", plural: (n) => `Ran TypeScript check (${n}×)` };
    case "installPackage":
      return { kind: "install", groupTag: "installPackage", singular: target ? `Installed ${target}` : "Installed package", plural: (n) => `Installed ${n} packages` };
    default:
      return { kind: "info", groupTag: tool, singular: `Ran ${tool}`, plural: (n) => `Ran ${tool} (${n}×)` };
  }
}

function classifyPhaseKind(phase: string, message: string): StepKind {
  if (/rolling back|rollback/i.test(message)) return "rollback";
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
        kind: classifyPhaseKind(evt.phase, evt.message),
        label: evt.message,
        count: 1,
        timestamp: evt.timestamp,
      });
    }
  }
  return out;
}

function StepIcon({ kind, active }: { kind: StepKind; active: boolean }) {
  if (active) return <Loader2 className="w-3 h-3 animate-spin text-primary shrink-0" />;
  switch (kind) {
    case "read":
      return <FileSearch className="w-3 h-3 text-sky-400 shrink-0" />;
    case "write":
      return <FileCode2 className="w-3 h-3 text-emerald-400 shrink-0" />;
    case "image":
      return <ImageIcon className="w-3 h-3 text-primary shrink-0" />;
    case "search":
      return <Search className="w-3 h-3 text-neutral-400 shrink-0" />;
    case "check":
      return <ShieldCheck className="w-3 h-3 text-emerald-400 shrink-0" />;
    case "install":
      return <Package className="w-3 h-3 text-amber-300 shrink-0" />;
    case "delete":
      return <Trash2 className="w-3 h-3 text-rose-400 shrink-0" />;
    case "plan":
      return <Sparkles className="w-3 h-3 text-primary shrink-0" />;
    case "db":
      return <Database className="w-3 h-3 text-emerald-400 shrink-0" />;
    case "sandbox":
      return <Cpu className="w-3 h-3 text-sky-400 shrink-0" />;
    case "repair":
      return <Wrench className="w-3 h-3 text-amber-300 shrink-0" />;
    case "rollback":
      return <RotateCcw className="w-3 h-3 text-amber-400 shrink-0" />;
    case "ready":
      return <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />;
    case "failed":
      return <XCircle className="w-3 h-3 text-rose-400 shrink-0" />;
    default:
      return <Terminal className="w-3 h-3 text-neutral-400 shrink-0" />;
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
    <div className="space-y-2.5 font-sans">
      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="inline-flex items-center gap-1 rounded-md border border-[#2D2D30] bg-[#1F1F1F] px-2 py-1 text-[11px] text-[#9E9E9E] hover:text-white hover:border-[#3C3C3C] transition cursor-pointer"
        >
          Show {hiddenCount} earlier {hiddenCount === 1 ? "step" : "steps"}
        </button>
      )}

      {showAll && grouped.length > DEFAULT_VISIBLE && (
        <button
          type="button"
          onClick={() => setShowAll(false)}
          className="inline-flex items-center gap-1 rounded-md border border-[#2D2D30] bg-[#1F1F1F] px-2 py-1 text-[11px] text-[#9E9E9E] hover:text-white hover:border-[#3C3C3C] transition cursor-pointer"
        >
          Show latest {DEFAULT_VISIBLE} steps
        </button>
      )}

      <div className="relative pl-7 space-y-2.5 before:content-[''] before:absolute before:left-[9px] before:top-2.5 before:bottom-2.5 before:w-px before:bg-[#2D2D30]">
        {visible.map((step, idx) => {
          const isCurrentActive = isBuilding && idx === visible.length - 1;
          return (
            <div key={step.key} className="relative flex items-start justify-between gap-3 text-[11.5px] leading-[18px]">
              <span className="absolute -left-7 top-0 w-[19px] h-[19px] flex items-center justify-center rounded-full bg-[#181818] border border-[#2D2D30]">
                <StepIcon kind={step.kind} active={isCurrentActive} />
              </span>
              <div className="min-w-0 flex items-center gap-1.5 flex-wrap pt-px">
                <span
                  className={`[overflow-wrap:anywhere] ${
                    step.kind === "failed"
                      ? "text-rose-300"
                      : isCurrentActive
                        ? "text-[#F5F3EF] font-medium"
                        : "text-[#CCCCCC]"
                  }`}
                >
                  {step.label}
                </span>
                {step.count > 1 && (
                  <Badge
                    variant="secondary"
                    className="h-4 px-1.5 text-[10px] font-normal bg-[#252526] text-[#9E9E9E] tabular-nums"
                  >
                    ×{step.count}
                  </Badge>
                )}
              </div>
              <span className="text-[10px] text-[#6E7681] tabular-nums shrink-0 pt-0.5">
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
