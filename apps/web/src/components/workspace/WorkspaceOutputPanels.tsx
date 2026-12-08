"use client";

import { memo, useMemo, useRef } from "react";
import {
  Activity,
  CheckCircle2,
  Code2,
  ExternalLink,
  Eye,
  FileDiff,
  Github,
  HelpCircle,
  Loader2,
  Rocket,
  XCircle,
} from "lucide-react";
import { apiOrigin } from "@/lib/api";
import { nextTabIndexForKey } from "@/lib/hooks";

export type WorkspaceTabId = "preview" | "code" | "diff" | "traces";

export const WORKSPACE_TABS: Array<{ id: WorkspaceTabId; label: string }> = [
  { id: "preview", label: "Live Preview" },
  { id: "code", label: "Generated Code" },
  { id: "diff", label: "Diff & Checkpoints" },
  { id: "traces", label: "Traces & Credits" },
];

export const WorkspaceTabBar = memo(function WorkspaceTabBar({
  tab,
  fileCount,
  diffFileCount,
  spanCount,
  previewUrl,
  onSelectTab,
}: {
  tab: WorkspaceTabId;
  fileCount: number;
  diffFileCount: number | null;
  spanCount: number | null;
  previewUrl: string | null;
  onSelectTab: (id: WorkspaceTabId) => void;
}) {
  const tabRefs = useRef<Record<WorkspaceTabId, HTMLButtonElement | null>>({
    preview: null,
    code: null,
    diff: null,
    traces: null,
  });

  return (
    <div className="border-b border-[#1B1E24] px-4 py-1.5 flex items-center justify-between gap-3 bg-[#0F1115]/50">
      <div
        role="tablist"
        aria-label="Workspace Output Views"
        className="flex items-center gap-1 overflow-x-auto flex-nowrap"
      >
        {WORKSPACE_TABS.map((t, idx) => {
          const selected = tab === t.id;
          return (
            <button
              key={t.id}
              ref={(el) => {
                tabRefs.current[t.id] = el;
              }}
              id={`ws-tab-${t.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              onClick={() => onSelectTab(t.id)}
              onKeyDown={(e) => {
                const nextIdx = nextTabIndexForKey(e, idx, WORKSPACE_TABS.length);
                if (nextIdx === null) return;
                const nextTab = WORKSPACE_TABS[nextIdx]!;
                onSelectTab(nextTab.id);
                tabRefs.current[nextTab.id]?.focus();
              }}
              className={`relative shrink-0 text-xs px-3 py-2 rounded-md flex items-center gap-1.5 transition whitespace-nowrap ${
                selected
                  ? "bg-[#1B1E24] text-[#F5F3EF] after:content-[''] after:absolute after:inset-x-1 after:bottom-0 after:border-b-2 after:border-[#FFC900]"
                  : "text-neutral-400 hover:text-[#F5F3EF]"
              }`}
            >
              {t.id === "preview" && <Eye className="w-3.5 h-3.5" />}
              {t.id === "code" && <Code2 className="w-3.5 h-3.5" />}
              {t.id === "diff" && <FileDiff className="w-3.5 h-3.5" />}
              {t.id === "traces" && <Activity className="w-3.5 h-3.5" />}
              <span>
                {t.label}
                {t.id === "code" ? ` (${fileCount})` : ""}
                {t.id === "diff" && diffFileCount !== null ? ` (${diffFileCount})` : ""}
                {t.id === "traces" && spanCount !== null ? ` (${spanCount})` : ""}
              </span>
            </button>
          );
        })}
      </div>

      {previewUrl && (
        <a
          href={previewUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs text-neutral-400 hover:text-[#FFC900] flex items-center gap-1 shrink-0"
        >
          Open Tab
          <ExternalLink className="w-3 h-3" />
        </a>
      )}
    </div>
  );
});

export const ExportedRepoBanner = memo(function ExportedRepoBanner({
  repoUrl,
  vercelDeployUrl,
}: {
  repoUrl: string;
  vercelDeployUrl?: string;
}) {
  return (
    <div className="m-6 rounded-xl border border-[#FFC900]/40 bg-[#0F1115] p-6 space-y-3">
      <div className="flex items-center gap-2 text-emerald-400 text-sm font-semibold">
        <CheckCircle2 className="w-4 h-4" />
        Exported to Your GitHub! Idle VM Snapshot Saved.
      </div>
      <p className="text-xs text-neutral-400">
        Your generated Next.js 16 + Prisma + Supabase code is safely pushed to your own repository.
        Click Deploy on Vercel whenever you want to ship live, or switch to the Generated Code tab to
        inspect files. After a follow-up change, use Push Update to send the new code to the same
        repository.
      </p>
      <div className="flex flex-wrap gap-3 pt-1">
        <a
          href={repoUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="px-4 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs font-medium text-[#F5F3EF] hover:border-neutral-600 flex items-center gap-1.5"
        >
          <Github className="w-3.5 h-3.5" />
          Open Repository
        </a>
        {vercelDeployUrl && (
          <a
            href={vercelDeployUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="px-4 py-2 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 flex items-center gap-1.5"
          >
            <Rocket className="w-3.5 h-3.5" />
            Deploy to Vercel (with Env Keys)
          </a>
        )}
      </div>
    </div>
  );
});

/**
 * The preview runs model-written code. allow-same-origin is only kept while the preview is on a
 * different origin than the Studio and the API; otherwise it could read their cookies/storage.
 */
function previewSandboxAttr(previewUrl: string): string {
  const base = "allow-scripts allow-forms allow-popups";
  if (typeof window === "undefined") return base;
  try {
    const origin = new URL(previewUrl, window.location.href).origin;
    if (origin === window.location.origin || origin === apiOrigin()) return base;
    return `${base} allow-same-origin`;
  } catch {
    return base;
  }
}

export const PreviewPanel = memo(function PreviewPanel({
  previewUrl,
  reloadKey,
  currentPhase,
  isWaitingHuman,
  sandboxState,
  hasSnapshot,
}: {
  previewUrl: string | null;
  /** Bumped to force the iframe to reload (e.g. after a rollback rebuilt the same URL). */
  reloadKey: number;
  currentPhase: string;
  isWaitingHuman: boolean;
  sandboxState?: string;
  hasSnapshot: boolean;
}) {
  const sandboxAttr = useMemo(
    () => (previewUrl ? previewSandboxAttr(previewUrl) : ""),
    [previewUrl],
  );
  const destroyedWithSnapshot = sandboxState === "DESTROYED" && hasSnapshot;

  return (
    <div className="flex-1 bg-black relative min-h-[540px]">
      {previewUrl ? (
        <iframe
          key={`${previewUrl}#${reloadKey}`}
          src={previewUrl}
          title="Live Next.js Preview"
          sandbox={sandboxAttr}
          className="w-full h-full border-0 bg-white"
        />
      ) : (
        <div className="h-full flex flex-col items-center justify-center text-center p-8 space-y-3">
          {currentPhase === "FAILED" ? (
            <XCircle className="w-8 h-8 text-rose-400" />
          ) : isWaitingHuman ? (
            <HelpCircle className="w-8 h-8 text-[#FFC900]" />
          ) : sandboxState === "DESTROYED" ? (
            <CheckCircle2 className="w-8 h-8 text-emerald-400" />
          ) : (
            <Loader2 className="w-8 h-8 text-[#FFC900] animate-spin" />
          )}
          <p className="text-sm font-medium text-[#F5F3EF]">
            {currentPhase === "AWAITING_DB_SETUP"
              ? "Waiting for Database & Secrets setup in popup..."
              : currentPhase === "AWAITING_PLAN_APPROVAL"
                ? "Review and approve your architecture plan on the left..."
                : currentPhase === "AWAITING_CLARIFICATION"
                  ? "Answer brand and domain questions on the left..."
                  : currentPhase === "AWAITING_CONFIRMATION"
                    ? "Confirm destructive operation on the left..."
                    : destroyedWithSnapshot
                      ? "Idle sandbox destroyed after saving snapshot & pushing backup."
                      : currentPhase === "FAILED"
                        ? "Run failed — check harness logs on the left"
                        : "Building and verifying your Next.js 16 + Prisma + Supabase app..."}
          </p>
          <p className="text-xs text-neutral-500 max-w-md">
            {destroyedWithSnapshot
              ? "Inspect files in the Code tab, export to GitHub, or send a follow-up prompt below to rehydrate a fresh 2 GB microVM."
              : "Every app uses server-side Prisma + Postgres queries plus TypeScript, Next.js build, and Gate 2 runtime verification."}
          </p>
        </div>
      )}
    </div>
  );
});

export const CodePanel = memo(function CodePanel({
  files,
  selectedFile,
  fileContent,
  onOpenFile,
}: {
  files: string[];
  selectedFile: string | null;
  fileContent: string;
  onOpenFile: (path: string) => void;
}) {
  return (
    <div className="flex-1 grid grid-cols-12 min-h-[540px]">
      <div className="col-span-4 border-r border-[#1B1E24] overflow-y-auto p-2 space-y-0.5 bg-[#08090B]">
        {files.map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => onOpenFile(f)}
            className={`w-full text-left px-2.5 py-1.5 rounded text-xs font-mono truncate ${
              selectedFile === f
                ? "bg-[#FFC900]/15 text-[#FFC900]"
                : "text-neutral-400 hover:text-[#F5F3EF] hover:bg-[#0F1115]"
            }`}
          >
            {f}
          </button>
        ))}
      </div>
      <pre className="col-span-8 p-4 overflow-auto text-xs font-mono text-neutral-200 bg-[#0F1115]/40">
        {fileContent || "// Select a file from the left tree to inspect generated code"}
      </pre>
    </div>
  );
});
