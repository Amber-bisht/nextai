"use client";

import { memo } from "react";
import Link from "next/link";
import {
  Activity,
  ArrowLeft,
  Database,
  Download,
  ExternalLink,
  Github,
  Loader2,
  Rocket,
  UploadCloud,
} from "lucide-react";
import { BrandLogoMark, CreditsCoinIcon } from "@/components/BrandLogo";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ProjectRecord } from "@/lib/types";

const PHASE_LABEL: Record<string, string> = {
  QUEUED: "Starting",
  PREFLIGHT: "Understanding",
  PLAN: "Planning",
  AWAITING_DB_SETUP: "Setup Needed",
  AWAITING_CLARIFICATION: "Questions",
  AWAITING_PLAN_APPROVAL: "Plan Review",
  AWAITING_CONFIRMATION: "Confirm Action",
  PROVISION_DB: "Preparing DB",
  BOOT_SANDBOX: "Starting Preview",
  GENERATE_CODE: "Building",
  GATE_CHECK: "Verifying",
  REPAIR: "Refining",
  READY: "Live",
  FAILED: "Stopped",
};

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
  canPushUpdate,
  publishing,
  canExportGithub,
  canExportEnv,
  exportingEnv,
  onCancel,
  onOpenDbSetup,
  onMigrate,
  onOpenExport,
  onExportEnv,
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
  canPushUpdate: boolean;
  publishing: boolean;
  canExportGithub: boolean;
  canExportEnv: boolean;
  exportingEnv: boolean;
  onCancel: () => void;
  onOpenDbSetup: () => void;
  onMigrate: () => void;
  onOpenExport: () => void;
  onExportEnv: () => void;
  onPushUpdate: () => void;
}) {
  const phaseLabel = PHASE_LABEL[currentPhase] ?? currentPhase.replaceAll("_", " ");
  const statusDotClass =
    currentPhase === "READY"
      ? "bg-emerald-400"
      : currentPhase === "FAILED"
        ? "bg-rose-400"
        : isWaitingHuman || isActiveBuild
          ? "bg-[#FFC900]"
          : "bg-neutral-400";

  return (
    <header className="shrink-0 border-b border-white/[0.08] bg-[#0B0D12]/90 backdrop-blur-md px-3.5 py-2.5 sm:px-5 sm:py-3 flex flex-wrap items-center justify-between gap-2.5 sm:gap-3">
      <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="outline" size="icon-sm" asChild aria-label="Back to dashboard">
              <Link href="/dashboard">
                <ArrowLeft className="w-4 h-4" />
              </Link>
            </Button>
          </TooltipTrigger>
          <TooltipContent>Back to dashboard</TooltipContent>
        </Tooltip>

        <BrandLogoMark size={22} />

        <div className="min-w-0">
          <h1 className="text-sm font-semibold text-foreground truncate">{title}</h1>
          <p className="hidden sm:block text-xs text-muted-foreground truncate max-w-md">
            {project?.prompt}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge
              variant="outline"
              className="h-7 px-2.5 gap-1.5 bg-white/[0.03] border-white/10 text-neutral-300 font-normal"
            >
              <CreditsCoinIcon size={14} />
              <span className="tabular-nums">{displayCredits.toFixed(2)} cr</span>
            </Badge>
          </TooltipTrigger>
          <TooltipContent>Usage credits consumed on this app</TooltipContent>
        </Tooltip>

        {isAdmin && project?.runId && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="outline" size="sm" asChild>
                <Link href={`/session/${project.runId}`}>
                  <Activity className="w-3.5 h-3.5 text-[#FFC900]" />
                  <span>Debug Session</span>
                </Link>
              </Button>
            </TooltipTrigger>
            <TooltipContent>Inspect prompts, model breakdown, latency, diffs &amp; traces</TooltipContent>
          </Tooltip>
        )}

        {isActiveBuild && (
          <Button variant="destructive" size="sm" onClick={onCancel}>
            Cancel
          </Button>
        )}

        <Badge
          variant="outline"
          className="h-7 px-2.5 rounded-md border-white/10 bg-white/[0.04] text-neutral-200 gap-1.5 font-medium"
        >
          <span className={`w-1.5 h-1.5 rounded-full ${statusDotClass}`} />
          <span>{phaseLabel}</span>
        </Badge>

        {currentPhase === "AWAITING_DB_SETUP" && (
          <Button size="sm" onClick={onOpenDbSetup}>
            <Database className="w-3.5 h-3.5" />
            Connect Database
          </Button>
        )}

        {showMigrate && (
          <Button
            variant="outline"
            size="sm"
            onClick={onMigrate}
            disabled={migrating}
            className="border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20 hover:text-amber-200"
          >
            <Database className="w-3.5 h-3.5" />
            {migrating ? "Syncing Database..." : "Sync Database"}
          </Button>
        )}

        <Tooltip>
          <TooltipTrigger asChild>
            <span>
              <Button
                variant="outline"
                size="sm"
                onClick={onExportEnv}
                disabled={!canExportEnv || exportingEnv}
              >
                {exportingEnv ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                {exportingEnv ? "Exporting..." : "Export .env"}
              </Button>
            </span>
          </TooltipTrigger>
          <TooltipContent>
            {canExportEnv
              ? "Download runtime .env.local for local development"
              : "Available once environment variables are configured"}
          </TooltipContent>
        </Tooltip>

        {project?.repoUrl ? (
          <div className="flex items-center gap-2">
            {canPushUpdate && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={onPushUpdate}
                    disabled={publishing}
                    className="border-[#FFC900]/40 bg-[#FFC900]/10 text-[#FFC900] hover:bg-[#FFC900]/20 hover:text-[#FFC900]"
                  >
                    {publishing ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <UploadCloud className="w-3.5 h-3.5" />
                    )}
                    {publishing ? "Syncing..." : "Push Update"}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  Sync current workspace changes to your repository
                </TooltipContent>
              </Tooltip>
            )}
            <Button variant="outline" size="sm" asChild>
              <a href={project.repoUrl} target="_blank" rel="noopener noreferrer">
                <Github className="w-3.5 h-3.5" />
                Repository
                <ExternalLink className="w-3 h-3" />
              </a>
            </Button>
            {project.vercelDeployUrl && (
              <Button size="sm" asChild>
                <a href={project.vercelDeployUrl} target="_blank" rel="noopener noreferrer">
                  <Rocket className="w-3.5 h-3.5" />
                  Publish Live
                </a>
              </Button>
            )}
          </div>
        ) : (
          <Tooltip>
            <TooltipTrigger asChild>
              <span>
                <Button
                  size="sm"
                  variant={canExportGithub ? "default" : "outline"}
                  onClick={onOpenExport}
                  disabled={!canExportGithub}
                >
                  <Github className="w-3.5 h-3.5" />
                  Export Code
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent>
              {canExportGithub
                ? "Export verified app code to your repository"
                : "Available once your app preview is live"}
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </header>
  );
});
