"use client";

import { memo, useMemo } from "react";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DinoRunnerGame } from "@/components/workspace/DinoRunnerGame";
import { apiOrigin } from "@/lib/api";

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
  return (
    <div className="border-b border-border px-4 py-2 flex items-center justify-between gap-3 bg-card/50">
      <Tabs
        value={tab}
        onValueChange={(v) => onSelectTab(v as WorkspaceTabId)}
        className="min-w-0"
      >
        <TabsList
          aria-label="Workspace Output Views"
          variant="line"
          className="h-auto bg-transparent p-0 gap-1 overflow-x-auto flex-nowrap"
        >
          {WORKSPACE_TABS.map((t) => {
            const count =
              t.id === "code"
                ? fileCount
                : t.id === "diff"
                  ? diffFileCount
                  : t.id === "traces"
                    ? spanCount
                    : null;
            return (
              <TabsTrigger
                key={t.id}
                id={`ws-tab-${t.id}`}
                value={t.id}
                className="shrink-0 text-xs px-3 py-1.5 rounded-md gap-1.5 text-muted-foreground data-active:bg-secondary data-active:text-foreground after:bg-primary"
              >
                {t.id === "preview" && <Eye className="w-3.5 h-3.5" />}
                {t.id === "code" && <Code2 className="w-3.5 h-3.5" />}
                {t.id === "diff" && <FileDiff className="w-3.5 h-3.5" />}
                {t.id === "traces" && <Activity className="w-3.5 h-3.5" />}
                <span>{t.label}</span>
                {count !== null && (
                  <Badge
                    variant="secondary"
                    className="h-4 px-1.5 text-[10px] tabular-nums bg-background/70 text-muted-foreground"
                  >
                    {count}
                  </Badge>
                )}
              </TabsTrigger>
            );
          })}
        </TabsList>
      </Tabs>

      {previewUrl && (
        <Button variant="ghost" size="xs" asChild className="shrink-0 text-muted-foreground hover:text-primary">
          <a href={previewUrl} target="_blank" rel="noopener noreferrer">
            Open Tab
            <ExternalLink className="w-3 h-3" />
          </a>
        </Button>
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
    <Card className="m-6 border-primary/40 ring-primary/30 bg-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-emerald-400 text-sm">
          <CheckCircle2 className="w-4 h-4" />
          Exported to Your Private GitHub Repo! Idle VM Snapshot Saved.
        </CardTitle>
        <CardDescription className="text-xs">
          Your generated Next.js 16 + Prisma + Supabase code is safely pushed to your private
          repository. Click Deploy on Vercel whenever you want to ship live, or switch to Generated
          Code to inspect files. After a follow-up change, use Push Update to send the new code.
        </CardDescription>
      </CardHeader>
      <CardFooter className="bg-transparent border-t-0 pt-0 flex flex-wrap gap-3">
        <Button variant="outline" size="sm" asChild>
          <a href={repoUrl} target="_blank" rel="noopener noreferrer">
            <Github className="w-3.5 h-3.5" />
            Open Repository
          </a>
        </Button>
        {vercelDeployUrl && (
          <Button size="sm" asChild>
            <a href={vercelDeployUrl} target="_blank" rel="noopener noreferrer">
              <Rocket className="w-3.5 h-3.5" />
              Deploy to Vercel (with Env Keys)
            </a>
          </Button>
        )}
      </CardFooter>
    </Card>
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
      ) : !isWaitingHuman && !destroyedWithSnapshot && currentPhase !== "FAILED" ? (
        <div className="h-full flex flex-col items-center justify-center p-6 sm:p-8 space-y-5">
          <div className="flex flex-col items-center text-center space-y-1.5">
            <div className="inline-flex items-center gap-2 rounded-full border border-border bg-[#0F1115] px-3.5 py-1.5 text-xs font-medium text-foreground">
              <Loader2 className="w-3.5 h-3.5 text-primary animate-spin shrink-0" />
              <span>Building your app...</span>
            </div>
            <p className="text-xs text-muted-foreground">
              Your live preview will appear here automatically as soon as it is ready.
            </p>
          </div>
          <DinoRunnerGame />
        </div>
      ) : (
        <div className="h-full flex flex-col items-center justify-center text-center p-8 space-y-3">
          {currentPhase === "FAILED" ? (
            <XCircle className="w-8 h-8 text-rose-400" />
          ) : isWaitingHuman ? (
            <HelpCircle className="w-8 h-8 text-primary" />
          ) : (
            <CheckCircle2 className="w-8 h-8 text-emerald-400" />
          )}
          <p className="text-sm font-medium text-foreground">
            {currentPhase === "AWAITING_DB_SETUP"
              ? "Connect Supabase to get started..."
              : currentPhase === "AWAITING_PLAN_APPROVAL"
                ? "Review and approve your plan on the left..."
                : currentPhase === "AWAITING_CLARIFICATION"
                  ? "Answer the quick questions on the left..."
                  : currentPhase === "AWAITING_CONFIRMATION"
                    ? "Confirm the action on the left to continue..."
                    : destroyedWithSnapshot
                      ? "Preview paused after inactivity (your files are saved)."
                      : "Build stopped — check the error details on the left."}
          </p>
          <p className="text-xs text-muted-foreground max-w-md">
            {destroyedWithSnapshot
              ? "Browse files in Generated Code, export to GitHub, or send a follow-up message to restart the preview."
              : "Complete the step on the left and your app build will resume automatically."}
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
      <ScrollArea className="col-span-4 border-r border-border bg-background h-full max-h-[calc(100vh-12rem)]">
        <div className="p-2 space-y-0.5">
          {files.map((f) => (
            <Button
              key={f}
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onOpenFile(f)}
              className={`w-full justify-start px-2.5 py-1.5 h-auto text-xs font-mono truncate ${
                selectedFile === f
                  ? "bg-primary/15 text-primary hover:bg-primary/20 hover:text-primary"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <span className="truncate">{f}</span>
            </Button>
          ))}
        </div>
      </ScrollArea>
      <ScrollArea className="col-span-8 bg-card/40 h-full max-h-[calc(100vh-12rem)]">
        <pre className="p-4 text-xs font-mono text-neutral-200 whitespace-pre">
          {fileContent || "// Select a file from the left tree to inspect generated code"}
        </pre>
      </ScrollArea>
    </div>
  );
});
