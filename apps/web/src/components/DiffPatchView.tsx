"use client";

import { memo, useMemo } from "react";
import { Columns2, Rows3 } from "lucide-react";
import { FileTypeIcon } from "@/components/workspace/FileTypeIcon";

export type DiffViewMode = "unified" | "split";

export interface DiffLineTones {
  added: string;
  removed: string;
  hunk: string;
  context: string;
}

export const WORKSPACE_DIFF_TONES: DiffLineTones = {
  added: "bg-[#2EA043]/15 text-[#A7F3D0]",
  removed: "bg-[#F85149]/15 text-[#FECACA]",
  hunk: "bg-[#161B22] text-[#79C0FF]",
  context: "text-[#D4D4D4]",
};

export const INSPECTOR_DIFF_TONES: DiffLineTones = {
  added: "bg-[#2EA043]/15 text-[#A7F3D0]",
  removed: "bg-[#F85149]/15 text-[#FECACA]",
  hunk: "bg-[#161B22] text-[#79C0FF]",
  context: "text-[#D4D4D4]",
};

type ParsedRow =
  | { kind: "hunk"; text: string }
  | { kind: "add"; oldNum: null; newNum: number | null; text: string }
  | { kind: "del"; oldNum: number | null; newNum: null; text: string }
  | { kind: "context"; oldNum: number | null; newNum: number | null; text: string };

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parseUnifiedPatch(patch: string): ParsedRow[] {
  const rows: ParsedRow[] = [];
  let oldLine: number | null = null;
  let newLine: number | null = null;

  for (const raw of patch.split("\n")) {
    if (
      raw.startsWith("diff --git ") ||
      raw.startsWith("index ") ||
      raw.startsWith("--- ") ||
      raw.startsWith("+++ ")
    ) {
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(raw);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1]!, 10);
      newLine = Number.parseInt(hunkMatch[2]!, 10);
      rows.push({ kind: "hunk", text: raw });
      continue;
    }

    if (raw.startsWith("+")) {
      rows.push({ kind: "add", oldNum: null, newNum: newLine, text: raw.slice(1) });
      if (newLine !== null) newLine += 1;
      continue;
    }

    if (raw.startsWith("-")) {
      rows.push({ kind: "del", oldNum: oldLine, newNum: null, text: raw.slice(1) });
      if (oldLine !== null) oldLine += 1;
      continue;
    }

    if (raw.startsWith("\\")) {
      // Git "No newline at end of file" marker — treat as subtle hunk note without advancing lines.
      rows.push({ kind: "hunk", text: raw });
      continue;
    }

    rows.push({
      kind: "context",
      oldNum: oldLine,
      newNum: newLine,
      text: raw.startsWith(" ") ? raw.slice(1) : raw,
    });
    if (oldLine !== null) oldLine += 1;
    if (newLine !== null) newLine += 1;
  }

  return rows;
}

type SplitPair =
  | { kind: "hunk"; text: string }
  | {
      kind: "pair";
      left: { num: number | null; type: "del" | "context" | "empty"; text: string };
      right: { num: number | null; type: "add" | "context" | "empty"; text: string };
    };

function buildSplitPairs(rows: ParsedRow[]): SplitPair[] {
  const pairs: SplitPair[] = [];
  let i = 0;

  while (i < rows.length) {
    const row = rows[i]!;
    if (row.kind === "hunk") {
      pairs.push({ kind: "hunk", text: row.text });
      i += 1;
      continue;
    }

    if (row.kind === "context") {
      pairs.push({
        kind: "pair",
        left: { num: row.oldNum, type: "context", text: row.text },
        right: { num: row.newNum, type: "context", text: row.text },
      });
      i += 1;
      continue;
    }

    const dels: Array<Extract<ParsedRow, { kind: "del" }>> = [];
    const adds: Array<Extract<ParsedRow, { kind: "add" }>> = [];
    while (i < rows.length && rows[i]!.kind === "del") {
      dels.push(rows[i]! as Extract<ParsedRow, { kind: "del" }>);
      i += 1;
    }
    while (i < rows.length && rows[i]!.kind === "add") {
      adds.push(rows[i]! as Extract<ParsedRow, { kind: "add" }>);
      i += 1;
    }

    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      const d = dels[k];
      const a = adds[k];
      pairs.push({
        kind: "pair",
        left: d
          ? { num: d.oldNum, type: "del", text: d.text }
          : { num: null, type: "empty", text: "" },
        right: a
          ? { num: a.newNum, type: "add", text: a.text }
          : { num: null, type: "empty", text: "" },
      });
    }
  }

  return pairs;
}

/** Renders a VS Code-style diff with line-number gutters in Unified or Side-by-Side Split mode. */
export const DiffPatchView = memo(function DiffPatchView({
  patch,
  tones,
  viewMode = "unified",
  className,
}: {
  patch: string;
  tones: DiffLineTones;
  viewMode?: DiffViewMode;
  className?: string;
}) {
  const rows = useMemo(() => parseUnifiedPatch(patch), [patch]);
  const splitPairs = useMemo(
    () => (viewMode === "split" ? buildSplitPairs(rows) : []),
    [rows, viewMode],
  );

  if (rows.length === 0) {
    return (
      <div className="px-4 py-6 text-xs text-[#858585] font-mono">
        // Binary change or empty diff hunk
      </div>
    );
  }

  if (viewMode === "split") {
    return (
      <div className={`min-w-[680px] font-mono text-[12px] leading-[20px] ${className ?? ""}`}>
        {splitPairs.map((pair, idx) => {
          if (pair.kind === "hunk") {
            return (
              <div
                key={idx}
                className={`px-3 py-1 border-y border-[#252526] text-[11px] select-none ${tones.hunk}`}
              >
                {pair.text}
              </div>
            );
          }

          return (
            <div key={idx} className="grid grid-cols-2 border-b border-[#252526]/40">
              {/* Left (Old) */}
              <div
                className={`flex min-w-0 border-r border-[#252526] ${
                  pair.left.type === "del"
                    ? `${tones.removed} border-l-2 border-l-[#F85149]`
                    : pair.left.type === "empty"
                      ? "bg-[#141414]/70"
                      : tones.context
                }`}
              >
                <span className="w-10 shrink-0 px-1.5 text-right select-none text-[#6E7681] tabular-nums border-r border-[#252526]/60">
                  {pair.left.num ?? ""}
                </span>
                <span
                  className={`w-5 shrink-0 text-center select-none ${
                    pair.left.type === "del" ? "text-[#F85149]" : "text-transparent"
                  }`}
                >
                  {pair.left.type === "del" ? "-" : " "}
                </span>
                <span className="flex-1 min-w-0 pr-3 whitespace-pre overflow-x-auto no-scrollbar">
                  {pair.left.text || " "}
                </span>
              </div>

              {/* Right (New) */}
              <div
                className={`flex min-w-0 ${
                  pair.right.type === "add"
                    ? `${tones.added} border-l-2 border-l-[#3FB950]`
                    : pair.right.type === "empty"
                      ? "bg-[#141414]/70"
                      : tones.context
                }`}
              >
                <span className="w-10 shrink-0 px-1.5 text-right select-none text-[#6E7681] tabular-nums border-r border-[#252526]/60">
                  {pair.right.num ?? ""}
                </span>
                <span
                  className={`w-5 shrink-0 text-center select-none ${
                    pair.right.type === "add" ? "text-[#3FB950]" : "text-transparent"
                  }`}
                >
                  {pair.right.type === "add" ? "+" : " "}
                </span>
                <span className="flex-1 min-w-0 pr-3 whitespace-pre overflow-x-auto no-scrollbar">
                  {pair.right.text || " "}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className={`min-w-max font-mono text-[12px] leading-[20px] ${className ?? ""}`}>
      {rows.map((row, idx) => {
        if (row.kind === "hunk") {
          return (
            <div
              key={idx}
              className={`px-3 py-1 border-y border-[#252526] text-[11px] select-none ${tones.hunk}`}
            >
              {row.text}
            </div>
          );
        }

        const isAdd = row.kind === "add";
        const isDel = row.kind === "del";
        const rowTone = isAdd
          ? `${tones.added} border-l-2 border-l-[#3FB950]`
          : isDel
            ? `${tones.removed} border-l-2 border-l-[#F85149]`
            : `${tones.context} border-l-2 border-l-transparent`;

        return (
          <div key={idx} className={`flex items-stretch ${rowTone}`}>
            <span className="w-10 shrink-0 px-1.5 text-right select-none text-[#6E7681] tabular-nums border-r border-[#252526]/60">
              {row.oldNum ?? ""}
            </span>
            <span className="w-10 shrink-0 px-1.5 text-right select-none text-[#6E7681] tabular-nums border-r border-[#252526]/60">
              {row.newNum ?? ""}
            </span>
            <span
              className={`w-6 shrink-0 text-center select-none ${
                isAdd ? "text-[#3FB950]" : isDel ? "text-[#F85149]" : "text-transparent"
              }`}
            >
              {isAdd ? "+" : isDel ? "-" : " "}
            </span>
            <span className="flex-1 pr-4 whitespace-pre">{row.text || " "}</span>
          </div>
        );
      })}
    </div>
  );
});

const GIT_DECORATION: Record<
  "added" | "modified" | "deleted",
  { letter: string; cls: string; title: string }
> = {
  added: { letter: "A", cls: "text-[#3FB950]", title: "Added" },
  modified: { letter: "M", cls: "text-[#E2C08D]", title: "Modified" },
  deleted: { letter: "D", cls: "text-[#F85149]", title: "Deleted" },
};

export const DiffFileListItem = memo(function DiffFileListItem({
  path,
  status,
  additions,
  deletions,
  selected,
  onSelect,
}: {
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const parts = path.split("/");
  const fileName = parts.pop() ?? path;
  const dirPath = parts.join("/");
  const git = GIT_DECORATION[status];

  return (
    <button
      type="button"
      title={path}
      onClick={onSelect}
      className={`w-full text-left px-2.5 py-1.5 transition-colors flex items-center gap-2 select-none ${
        selected
          ? "bg-[#37373D] text-white shadow-[inset_2px_0_0_#FFC900]"
          : "text-[#CCCCCC] hover:bg-[#2A2D2E] hover:text-white"
      }`}
    >
      <FileTypeIcon path={path} className="w-3.5 h-3.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className={`truncate text-[12px] ${
              status === "deleted" ? "line-through opacity-75" : ""
            }`}
          >
            {fileName}
          </span>
        </div>
        {dirPath && (
          <div className="truncate text-[10px] font-mono text-[#858585]">{dirPath}</div>
        )}
      </div>

      <div className="flex items-center gap-1.5 shrink-0 font-mono text-[10px] tabular-nums">
        {additions > 0 && <span className="text-[#3FB950]">+{additions}</span>}
        {deletions > 0 && <span className="text-[#F85149]">-{deletions}</span>}
        <span title={git.title} className={`font-bold w-3 text-center ${git.cls}`}>
          {git.letter}
        </span>
      </div>
    </button>
  );
});

export const DiffModeToggle = memo(function DiffModeToggle({
  mode,
  onChange,
}: {
  mode: DiffViewMode;
  onChange: (next: DiffViewMode) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Diff view layout"
      className="inline-flex items-center rounded border border-[#3C3C3C] bg-[#252526] p-0.5 text-[11px]"
    >
      <button
        type="button"
        onClick={() => onChange("unified")}
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[3px] transition-colors ${
          mode === "unified"
            ? "bg-[#37373D] text-white font-medium"
            : "text-[#858585] hover:text-[#CCCCCC]"
        }`}
      >
        <Rows3 className="w-3 h-3" />
        <span>Inline</span>
      </button>
      <button
        type="button"
        onClick={() => onChange("split")}
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[3px] transition-colors ${
          mode === "split"
            ? "bg-[#37373D] text-white font-medium"
            : "text-[#858585] hover:text-[#CCCCCC]"
        }`}
      >
        <Columns2 className="w-3 h-3" />
        <span>Split</span>
      </button>
    </div>
  );
});
