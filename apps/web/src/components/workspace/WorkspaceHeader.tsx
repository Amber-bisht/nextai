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
  UploadCloud,
} from "lucide-react";
import { BrandLogoMark, CreditsCoinIcon } from "@/components/BrandLogo";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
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
  canPushUpdate,
  publishing,
  canExportGithub,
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
  canPushUpdate: boolean;
  publishing: boolean;
  canExportGithub: boolean;
  onCancel: () => void;
  onOpenDbSetup: () => void;
  onMigrate: () => void;
  onOpenExport: () => void;
  onPushUpdate: () => void;
}) {
  const phaseBadgeClass =
    currentPhase === "READY"
      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
      : currentPhase === "FAILED"
        ? "border-rose-500/40 bg-rose-500/10 text-rose-300"
        : isWaitingHuman
          ? "border-[#FFC900]/50 bg-[#FFC900]/15 text-[#FFC900]"
          : "border-[#FFC900]/40 bg-[#FFC900]/10 text-[#FFC900]";

  return (
    <header className="shrink-0 border-b border-border bg-background/80 backdrop-blur-md px-5 py-3 flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-3 min-w-0">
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
          <p className="text-xs text-muted-foreground truncate max-w-md">{project?.prompt}</p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="outline" className="h-7 px-2.5 gap-1.5 bg-card text-neutral-300 font-normal">
              <CreditsCoinIcon size={14} />
              <span className="tabular-nums">{displayCredits.toFixed(2)} cr</span>
            </Badge>
          </TooltipTrigger>
          <TooltipContent>Usage credits consumed on this run (informational only)</TooltipContent>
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

        <Badge variant="outline" className={`h-7 px-2.5 rounded-md ${phaseBadgeClass}`}>
          {currentPhase.replaceAll("_", " ")}
        </Badge>

        {currentPhase === "AWAITING_DB_SETUP" && (
          <Button size="sm" onClick={onOpenDbSetup}>
            <Database className="w-3.5 h-3.5" />
            Configure DB &amp; Password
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
            {migrating ? "Pushing Schema..." : "Push Prisma Schema"}
          </Button>
        )}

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
                    {publishing ? "Pushing..." : "Push Update"}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  Push the current workspace code to your existing GitHub repository
                </TooltipContent>
              </Tooltip>
            )}
            <Button variant="outline" size="sm" asChild>
              <a href={project.repoUrl} target="_blank" rel="noopener noreferrer">
                <Github className="w-3.5 h-3.5" />
                GitHub Repo
                <ExternalLink className="w-3 h-3" />
              </a>
            </Button>
            {project.vercelDeployUrl && (
              <Button size="sm" asChild>
                <a href={project.vercelDeployUrl} target="_blank" rel="noopener noreferrer">
                  <Rocket className="w-3.5 h-3.5" />
                  Deploy on Vercel
                </a>
              </Button>
            )}
          </div>
        ) : (
          <Tooltip>
            <TooltipTrigger asChild>
              <span>
                <Button size="sm" onClick={onOpenExport} disabled={!canExportGithub}>
                  <Github className="w-3.5 h-3.5" />
                  Export to GitHub
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent>
              {canExportGithub
                ? "Export verified app cleanly to your private GitHub repository"
                : "Available once the app is Ready"}
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </header>
  );
});
