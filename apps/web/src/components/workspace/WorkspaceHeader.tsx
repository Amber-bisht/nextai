"use client";

import { memo } from "react";
import Link from "next/link";
import {
  Activity,
  ArrowLeft,
  Database,
  ExternalLink,
  Github,
  Loader2,
  Rocket,
  Sparkles,
  UploadCloud,
} from "lucide-react";
import { BrandLogoMark } from "@/components/BrandLogo";
import type { ProjectRecord } from "@/lib/types";

export const WorkspaceHeader = memo(function WorkspaceHeader({
  project,
  title,
  displayCredits,
  isAdmin,
  currentPhase,
  isActiveBuild,
  isWaitingHuman,
  showMigrate,
  migrating,
  canExportGithub,
  canPushUpdate,
  publishing,
  onCancel,
  onOpenDbSetup,
  onMigrate,
  onOpenExport,
  onPushUpdate,
}: {
  project: ProjectRecord | null;
  title: string;
  displayCredits: number;
  isAdmin: boolean;
  currentPhase: string;
  isActiveBuild: boolean;
  isWaitingHuman: boolean;
  showMigrate: boolean;
  migrating: boolean;
  canExportGithub: boolean;
  /** Exported project with newer code in the workspace: push it to the existing repo. */
  canPushUpdate: boolean;
  publishing: boolean;
  onCancel: () => void;
  onOpenDbSetup: () => void;
  onMigrate: () => void;
  onOpenExport: () => void;
  onPushUpdate: () => void;
}) {
  return (
    <header className="border-b border-[#1B1E24] px-5 py-3 flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-3 min-w-0">
        <Link
          href="/dashboard"
          className="p-1.5 rounded-lg border border-[#1B1E24] bg-[#0F1115] text-neutral-400 hover:text-[#F5F3EF] transition shrink-0"
          aria-label="Back to dashboard"
        >
          <ArrowLeft className="w-4 h-4" />
        </Link>
        <BrandLogoMark size={24} />
        <div className="min-w-0">
          <h1 className="text-sm font-semibold text-[#F5F3EF] truncate">{title}</h1>
          <p className="text-xs text-neutral-500 truncate max-w-md">{project?.prompt}</p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span
          title="Usage credits consumed on this run (informational only)"
          className="text-xs px-2.5 py-1 rounded-md border border-[#1B1E24] bg-[#0F1115] text-neutral-300 flex items-center gap-1"
        >
          <Sparkles className="w-3 h-3 text-[#FFC900]" />
          {displayCredits.toFixed(2)} cr
        </span>

        {isAdmin && project?.runId && (
          <Link
            href={`/session/${project.runId}`}
            title="Inspect full prompts, model breakdown, latency, diffs & traces"
            className="text-xs px-2.5 py-1 rounded-md border border-[#1B1E24] bg-[#0F1115] text-neutral-300 hover:text-[#FFC900] hover:border-[#FFC900]/40 inline-flex items-center gap-1.5 transition"
          >
            <Activity className="w-3.5 h-3.5 text-[#FFC900]" />
            <span>Debug Session</span>
          </Link>
        )}

        {isActiveBuild && (
          <button
            type="button"
            onClick={onCancel}
            className="text-xs px-2.5 py-1 rounded-md border border-rose-500/40 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20 transition"
          >
            Cancel
          </button>
        )}

        <span
          className={`text-xs px-2.5 py-1 rounded-md border ${
            currentPhase === "READY"
              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
              : currentPhase === "FAILED"
                ? "border-rose-500/40 bg-rose-500/10 text-rose-300"
                : isWaitingHuman
                  ? "border-[#FFC900]/50 bg-[#FFC900]/15 text-[#FFC900]"
                  : "border-[#FFC900]/40 bg-[#FFC900]/10 text-[#FFC900]"
          }`}
        >
          {currentPhase.replaceAll("_", " ")}
        </span>

        {currentPhase === "AWAITING_DB_SETUP" && (
          <button
            type="button"
            onClick={onOpenDbSetup}
            className="text-xs px-3 py-1.5 rounded-lg bg-[#FFC900] text-[#08090B] font-semibold flex items-center gap-1.5"
          >
            <Database className="w-3.5 h-3.5" />
            Configure DB &amp; Password
          </button>
        )}

        {showMigrate && (
          <button
            type="button"
            onClick={onMigrate}
            disabled={migrating}
            className="text-xs px-3 py-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20 flex items-center gap-1.5"
          >
            <Database className="w-3.5 h-3.5" />
            {migrating ? "Pushing Schema..." : "Push Prisma Schema"}
          </button>
        )}

        {project?.repoUrl ? (
          <div className="flex items-center gap-2">
            {canPushUpdate && (
              <button
                type="button"
                onClick={onPushUpdate}
                disabled={publishing}
                title="Push the current workspace code to your existing GitHub repository"
                className="text-xs px-3 py-1.5 rounded-lg border border-[#FFC900]/40 bg-[#FFC900]/10 text-[#FFC900] hover:bg-[#FFC900]/20 disabled:opacity-50 flex items-center gap-1.5"
              >
                {publishing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <UploadCloud className="w-3.5 h-3.5" />
                )}
                {publishing ? "Pushing..." : "Push Update"}
              </button>
            )}
            <a
              href={project.repoUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs px-3 py-1.5 rounded-lg border border-[#1B1E24] bg-[#0F1115] text-[#F5F3EF] hover:border-neutral-600 flex items-center gap-1.5"
            >
              <Github className="w-3.5 h-3.5" />
              GitHub Repo
              <ExternalLink className="w-3 h-3" />
            </a>
            {project.vercelDeployUrl && (
              <a
                href={project.vercelDeployUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs px-3.5 py-1.5 rounded-lg bg-[#FFC900] text-[#08090B] font-semibold hover:brightness-110 flex items-center gap-1.5"
              >
                <Rocket className="w-3.5 h-3.5" />
                Deploy on Vercel
              </a>
            )}
          </div>
        ) : (
          <button
            type="button"
            onClick={onOpenExport}
            disabled={!canExportGithub}
            title={
              canExportGithub
                ? "Export verified app cleanly to your GitHub repository"
                : "Available once the app is Ready"
            }
            className="text-xs px-3.5 py-1.5 rounded-lg bg-[#FFC900] text-[#08090B] font-semibold hover:brightness-110 disabled:opacity-40 flex items-center gap-1.5 transition"
          >
            <Github className="w-3.5 h-3.5" />
            Export to GitHub
          </button>
        )}
      </div>
    </header>
  );
});
