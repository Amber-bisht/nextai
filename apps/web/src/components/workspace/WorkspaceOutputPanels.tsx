"use client";

import { memo, useMemo } from "react";
import {
  Activity,
  CheckCircle2,
  Code2,
  Database,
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
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CodeEditorPane } from "@/components/workspace/CodeEditorPane";
import { DinoRunnerGame } from "@/components/workspace/DinoRunnerGame";
import { FileTreeView } from "@/components/workspace/FileTreeView";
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
    <div className="shrink-0 min-w-0 max-w-full overflow-x-hidden border-b border-white/[0.08] px-3 sm:px-4 py-2 flex items-center justify-between gap-2 bg-[#14171F]">
      <Tabs
        value={tab}
        onValueChange={(v) => onSelectTab(v as WorkspaceTabId)}
        className="min-w-0 flex-1"
      >
        <TabsList
          aria-label="Workspace Output Views"
          className="h-auto w-full justify-start bg-transparent p-0 gap-1 overflow-x-auto no-scrollbar flex-nowrap"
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
                className="shrink-0 text-xs px-2.5 sm:px-3 py-1.5 rounded-lg border border-transparent gap-1.5 text-[#8B919E] hover:text-[#E5E7EB] hover:bg-white/[0.04] data-active:bg-[#232732] data-active:text-white data-active:border-[#FFC900]/45"
              >
                {t.id === "preview" && <Eye className="w-3.5 h-3.5" />}
                {t.id === "code" && <Code2 className="w-3.5 h-3.5" />}
                {t.id === "diff" && <FileDiff className="w-3.5 h-3.5" />}
                {t.id === "traces" && <Activity className="w-3.5 h-3.5" />}
                <span>{t.label}</span>
                {count !== null && (
                  <Badge
                    variant="secondary"
                    className="h-4 px-1.5 text-[10px] tabular-nums bg-white/[0.07] text-[#CCCCCC]"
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
    <Card className="shrink-0 m-6 border-primary/40 ring-primary/30 bg-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-emerald-400 text-sm">
          <CheckCircle2 className="w-4 h-4" />
          App Code Exported &amp; Snapshot Saved
        </CardTitle>
        <CardDescription className="text-xs">
          Your generated full-stack app code is safely synced to your repository. Click Publish
          Live whenever you want to ship, or inspect files in Generated Code.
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
              Publish Live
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
  wakingPreview,
  onWakePreview,
}: {
  previewUrl: string | null;
  /** Bumped to force the iframe to reload (e.g. after a rollback rebuilt the same URL). */
  reloadKey: number;
  currentPhase: string;
  isWaitingHuman: boolean;
  sandboxState?: string;
  hasSnapshot: boolean;
  wakingPreview?: boolean;
  onWakePreview?: () => void;
}) {
  const sandboxAttr = useMemo(
    () => (previewUrl ? previewSandboxAttr(previewUrl) : ""),
    [previewUrl],
  );
  const destroyedWithSnapshot = sandboxState === "DESTROYED" && hasSnapshot;

  return (
    <div className="flex-1 bg-[#111318] relative min-h-[420px] lg:min-h-0">
      {previewUrl ? (
        <iframe
          key={`${previewUrl}#${reloadKey}`}
          src={previewUrl}
          title="Live App Preview"
          sandbox={sandboxAttr}
          className="w-full h-full border-0 bg-white"
        />
      ) : !isWaitingHuman && !destroyedWithSnapshot && currentPhase !== "FAILED" ? (
        <div className="h-full flex flex-col items-center justify-center py-8 space-y-6">
          <div className="px-6 flex flex-col items-center text-center space-y-1.5">
            <div className="inline-flex items-center gap-2 rounded-full border border-[#2D2D30] bg-[#1F1F1F] px-3.5 py-1.5 text-xs font-medium text-[#F5F3EF]">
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
            <div className="w-11 h-11 rounded-2xl border border-rose-500/30 bg-rose-500/10 flex items-center justify-center">
              <XCircle className="w-5 h-5 text-rose-400" />
            </div>
          ) : currentPhase === "AWAITING_DB_SETUP" ? (
            <div className="w-11 h-11 rounded-2xl border border-[#FFC900]/30 bg-[#FFC900]/10 flex items-center justify-center">
              <Database className="w-5 h-5 text-[#FFC900]" />
            </div>
          ) : isWaitingHuman ? (
            <div className="w-11 h-11 rounded-2xl border border-[#FFC900]/30 bg-[#FFC900]/10 flex items-center justify-center">
              <HelpCircle className="w-5 h-5 text-[#FFC900]" />
            </div>
          ) : (
            <div className="w-11 h-11 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 flex items-center justify-center">
              <CheckCircle2 className="w-5 h-5 text-emerald-400" />
            </div>
          )}
          <p className="text-sm font-medium text-foreground">
            {currentPhase === "AWAITING_DB_SETUP"
              ? "Connect a database to start building"
              : currentPhase === "AWAITING_PLAN_APPROVAL"
                ? "Review and approve your architecture plan"
                : currentPhase === "AWAITING_CLARIFICATION"
                  ? "Answer a few quick questions to tailor your app"
                  : currentPhase === "AWAITING_CONFIRMATION"
                    ? "Confirm the action in the builder panel to continue"
                    : destroyedWithSnapshot
                      ? "Preview paused after inactivity (your app files are saved)"
                      : "Build stopped — inspect the details in the assistant panel"}
          </p>
          <p className="text-xs text-muted-foreground max-w-md leading-relaxed">
            {destroyedWithSnapshot
              ? "Browse files in Generated Code, export code, or wake your live preview (runs up to 15 min of inactivity)."
              : "Complete the setup step in the assistant panel and your full-stack app build will start automatically."}
          </p>
          {destroyedWithSnapshot && onWakePreview && (
            <Button
              size="sm"
              onClick={onWakePreview}
              disabled={wakingPreview}
              className="mt-2"
            >
              {wakingPreview && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {wakingPreview ? "Waking Preview..." : "Wake Preview (15 min)"}
            </Button>
          )}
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
    <div className="flex-1 grid grid-cols-12 min-h-[420px] lg:min-h-0 lg:h-full lg:grid-rows-[minmax(0,1fr)] lg:overflow-hidden bg-[#181818]">
      <div className="col-span-4 border-r border-[#252526] h-full min-h-0 max-h-[540px] lg:max-h-none overflow-hidden">
        <FileTreeView files={files} selectedFile={selectedFile} onSelectFile={onOpenFile} />
      </div>
      <div className="col-span-8 h-full min-h-0 max-h-[540px] lg:max-h-none overflow-hidden flex flex-col">
        <CodeEditorPane filePath={selectedFile} content={fileContent} />
      </div>
    </div>
  );
});
