"use client";

import { memo } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  Eye,
  EyeOff,
  Github,
  Globe,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Wand2,
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SupabaseLogoIcon } from "@/components/BrandLogo";
import type { GitCheckpointItem } from "@/components/WorkspacePhase4Panels";
import { apiUrl } from "@/lib/api";

export type DbWizardStep = "connect" | "choose" | "password";

export interface SupabaseProjectOption {
  id: string;
  name: string;
  region: string;
}

export interface SupabaseOrgOption {
  id: string;
  name: string;
}

const STEP_LABELS: Array<{ id: DbWizardStep; num: number; label: string }> = [
  { id: "connect", num: 1, label: "Connect" },
  { id: "choose", num: 2, label: "Project" },
  { id: "password", num: 3, label: "Password" },
];

export const DbSetupDialog = memo(function DbSetupDialog({
  open,
  projectId,
  step,
  supabaseConnected,
  loadingSupabase,
  supaProjects,
  supaOrgs,
  dbMode,
  selectedSupaId,
  selectedSupaProject,
  selectedOrgId,
  newSupaName,
  dbPassword,
  showDbPassword,
  submittingDb,
  dbError,
  createdProjectNote,
  onMinimize,
  onSetStep,
  onSetDbMode,
  onSetSelectedSupaId,
  onSetSelectedOrgId,
  onSetNewSupaName,
  onSetDbPassword,
  onToggleShowDbPassword,
  onGeneratePassword,
  onNextToPassword,
  onSubmit,
}: {
  open: boolean;
  projectId: string;
  step: DbWizardStep;
  supabaseConnected: boolean;
  loadingSupabase: boolean;
  supaProjects: SupabaseProjectOption[];
  supaOrgs: SupabaseOrgOption[];
  dbMode: "existing" | "new";
  selectedSupaId: string;
  selectedSupaProject: SupabaseProjectOption | null;
  selectedOrgId: string;
  newSupaName: string;
  dbPassword: string;
  showDbPassword: boolean;
  submittingDb: boolean;
  dbError: string | null;
  /** Shown when a Supabase project was already created by an earlier attempt and will be reused. */
  createdProjectNote?: string | null;
  onMinimize: () => void;
  onSetStep: (step: DbWizardStep) => void;
  onSetDbMode: (mode: "existing" | "new") => void;
  onSetSelectedSupaId: (id: string) => void;
  onSetSelectedOrgId: (id: string) => void;
  onSetNewSupaName: (name: string) => void;
  onSetDbPassword: (val: string) => void;
  onToggleShowDbPassword: () => void;
  onGeneratePassword: () => void;
  onNextToPassword: () => void;
  onSubmit: () => void;
}) {
  const oauthUrl = apiUrl(
    `/api/auth/supabase?projectId=${encodeURIComponent(projectId)}&returnTo=${encodeURIComponent(`/workspace/${projectId}`)}`,
  );
  const currentStepIdx = step === "connect" ? 0 : step === "choose" ? 1 : 2;
  const linkedRef = selectedSupaProject?.id || (dbMode === "existing" ? selectedSupaId : "");
  const linkedName =
    selectedSupaProject?.name || (dbMode === "new" ? newSupaName.trim() : selectedSupaId);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onMinimize();
      }}
    >
      <DialogContent className="w-[calc(100vw-2rem)] sm:max-w-[34rem] max-h-[90dvh] overflow-x-hidden overflow-y-auto border-border bg-card p-4 sm:p-6 gap-4 sm:gap-5">
        <DialogHeader className="pr-7">
          <DialogTitle className="flex items-center gap-2 text-base">
            <SupabaseLogoIcon size={18} />
            Database &amp; Storage Setup
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            {step === "connect" &&
              "Step 1: Link your database provider to enable user accounts, data tables, and media storage."}
            {step === "choose" &&
              "Step 2: Choose an existing project or create a fresh one for this app."}
            {step === "password" &&
              "Step 3: Your database project is linked — enter or generate a password to finish."}
          </DialogDescription>
        </DialogHeader>

        {/* Clean Responsive 3-Step Indicator */}
        <div className="grid grid-cols-3 gap-1.5 sm:gap-2 text-[11px]">
          {STEP_LABELS.map((s, idx) => {
            const done = supabaseConnected && (idx === 0 || currentStepIdx > idx);
            const active = currentStepIdx === idx;
            return (
              <div key={s.id} className="min-w-0">
                <div
                  className={`flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg border w-full min-w-0 transition ${
                    active
                      ? "border-primary/50 bg-primary/10 text-primary font-medium"
                      : done
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                        : "border-border bg-background text-muted-foreground"
                  }`}
                >
                  <span className="w-4 h-4 rounded-full border border-current/30 flex items-center justify-center text-[10px] shrink-0">
                    {done && !active ? <Check className="w-2.5 h-2.5" /> : s.num}
                  </span>
                  <span className="truncate">{s.label}</span>
                </div>
              </div>
            );
          })}
        </div>

        {/* STEP 1: Connect Database Provider */}
        {step === "connect" && (
          <div className="rounded-xl border border-emerald-500/30 bg-background p-4 sm:p-5 text-center space-y-4">
            <div className="w-11 h-11 rounded-full bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center mx-auto">
              <SupabaseLogoIcon size={24} />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-semibold text-foreground">Connect Database Account</p>
              <p className="text-xs text-muted-foreground max-w-sm mx-auto leading-relaxed">
                Required for user sign-in, persistent app data, and file uploads. Link your
                account to pick an existing project or create a new one.
              </p>
            </div>
            <Button size="lg" className="w-full" asChild>
              <a href={oauthUrl}>
                <SupabaseLogoIcon size={16} />
                Connect Supabase
                <ArrowRight className="w-4 h-4" />
              </a>
            </Button>
          </div>
        )}

        {/* STEP 2: Choose Existing or Create New Supabase Project */}
        {step === "choose" && (
          <div className="space-y-4 text-xs">
            <div className="flex items-center justify-between rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] px-3 py-2">
              <span className="text-emerald-200 font-medium inline-flex items-center gap-1.5">
                <SupabaseLogoIcon size={14} />
                Supabase connected
              </span>
              <a href={oauthUrl} className="text-[11px] text-neutral-300 hover:text-primary underline">
                Switch account
              </a>
            </div>

            <Tabs
              value={dbMode}
              onValueChange={(v) => onSetDbMode(v as "existing" | "new")}
            >
              <TabsList className="grid w-full grid-cols-2 h-9 bg-background border border-border">
                <TabsTrigger
                  value="existing"
                  className="text-xs data-active:bg-primary/15 data-active:text-primary"
                >
                  Existing Project ({supaProjects.length})
                </TabsTrigger>
                <TabsTrigger
                  value="new"
                  className="text-xs data-active:bg-primary/15 data-active:text-primary"
                >
                  Create New Project
                </TabsTrigger>
              </TabsList>
            </Tabs>

            {dbMode === "existing" && (
              <div className="space-y-2">
                {loadingSupabase ? (
                  <div className="rounded-lg border border-border bg-background p-4 flex items-center gap-2 text-muted-foreground">
                    <Loader2 className="w-4 h-4 animate-spin text-primary" />
                    Loading your Supabase projects...
                  </div>
                ) : supaProjects.length === 0 ? (
                  <div className="rounded-lg border border-border bg-background p-3.5 text-muted-foreground">
                    No existing Supabase projects found on this account. Switch to{" "}
                    <button
                      type="button"
                      onClick={() => onSetDbMode("new")}
                      className="text-primary underline"
                    >
                      Create New Project
                    </button>
                    .
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <label htmlFor="existing-supa-select" className="block text-neutral-300 font-medium">
                      Choose Supabase Project
                    </label>
                    <Select value={selectedSupaId} onValueChange={onSetSelectedSupaId}>
                      <SelectTrigger id="existing-supa-select" className="w-full h-10 bg-background">
                        <SelectValue placeholder="Choose a Supabase project" />
                      </SelectTrigger>
                      <SelectContent>
                        {supaProjects.map((sp) => (
                          <SelectItem key={sp.id} value={sp.id}>
                            {sp.name} ({sp.region})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {selectedSupaId && (
                      <p className="text-[11px] font-mono text-muted-foreground flex items-center gap-1.5 pt-1">
                        <Globe className="w-3 h-3 text-primary" />
                        https://{selectedSupaId}.supabase.co
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            {dbMode === "new" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label htmlFor="new-supa-org" className="block text-neutral-300 font-medium">
                    Organization
                  </label>
                  <Select
                    value={selectedOrgId}
                    onValueChange={onSetSelectedOrgId}
                    disabled={supaOrgs.length === 0}
                  >
                    <SelectTrigger id="new-supa-org" className="w-full h-10 bg-background text-xs">
                      <SelectValue placeholder="Select organization" />
                    </SelectTrigger>
                    <SelectContent>
                      {supaOrgs.map((org) => (
                        <SelectItem key={org.id} value={org.id}>
                          {org.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="new-supa-name" className="block text-neutral-300 font-medium">
                    New Project Name
                  </label>
                  <Input
                    id="new-supa-name"
                    type="text"
                    autoFocus
                    value={newSupaName}
                    onChange={(e) => onSetNewSupaName(e.target.value)}
                    placeholder="e.g. my-app-db"
                    className="h-10 bg-background text-xs"
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* STEP 3: App URL Linked -> Final Database Password */}
        {step === "password" && (
          <div className="space-y-4 text-xs">
            <div className="rounded-xl border border-border bg-background p-3.5 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground truncate">{linkedName}</span>
                <Badge variant="outline" className="text-[10px] border-emerald-500/35 bg-emerald-500/10 text-emerald-300">
                  {dbMode === "new" ? "New Project" : "Linked"}
                </Badge>
              </div>
              {linkedRef ? (
                <p className="text-[11px] font-mono text-primary flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5 shrink-0" />
                  https://{linkedRef}.supabase.co
                </p>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  Supabase URL will be generated automatically once provisioned.
                </p>
              )}
            </div>

            {createdProjectNote && (
              <p className="rounded-lg border border-border bg-background p-2.5 text-neutral-300">
                {createdProjectNote}
              </p>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="final-db-password" className="text-neutral-300 font-medium">
                  Database Password
                </label>
                {dbMode === "new" && (
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    onClick={onGeneratePassword}
                    className="h-auto p-0 text-[11px]"
                  >
                    <Wand2 className="w-3 h-3" />
                    Generate Strong Password
                  </Button>
                )}
              </div>
              <div className="relative flex items-center">
                <Input
                  id="final-db-password"
                  type={showDbPassword ? "text" : "password"}
                  autoFocus
                  autoComplete="new-password"
                  value={dbPassword}
                  onChange={(e) => onSetDbPassword(e.target.value)}
                  placeholder={
                    dbMode === "new"
                      ? "Enter password (or click Generate)"
                      : "Paste your Supabase database password"
                  }
                  className="h-10 pr-10 bg-background font-mono text-sm"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-pressed={showDbPassword}
                  aria-label={showDbPassword ? "Hide password" : "Show password"}
                  onClick={onToggleShowDbPassword}
                  className="absolute right-1.5 text-muted-foreground hover:text-foreground"
                >
                  {showDbPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </Button>
              </div>
              <p className="text-[11px] text-muted-foreground flex items-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                Password is saved in encrypted form.
              </p>
            </div>
          </div>
        )}

        {dbError && (
          <Alert variant="destructive" className="border-rose-500/40 bg-rose-950/60 text-rose-200">
            <AlertCircle className="w-4 h-4" />
            <AlertDescription className="text-xs text-rose-200">{dbError}</AlertDescription>
          </Alert>
        )}

        {step !== "connect" && (
          <DialogFooter
            className={`bg-transparent border-t-0 p-0 items-center ${
              step === "password" ? "sm:justify-between" : "sm:justify-end"
            }`}
          >
            {step === "password" && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={submittingDb}
                onClick={() => onSetStep("choose")}
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                Back
              </Button>
            )}

            {step === "choose" ? (
              <Button
                type="button"
                disabled={loadingSupabase}
                onClick={onNextToPassword}
              >
                Next: Password
                <ArrowRight className="w-3.5 h-3.5" />
              </Button>
            ) : (
              <Button type="button" disabled={submittingDb} onClick={onSubmit}>
                {submittingDb && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                {submittingDb ? "Verifying Postgres..." : "Verify & Continue →"}
              </Button>
            )}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
});

export const ExportGithubDialog = memo(function ExportGithubDialog({
  open,
  projectId,
  githubConnected,
  githubUser,
  exportRepoName,
  publishing,
  exportError,
  onClose,
  onChangeRepoName,
  onPublish,
}: {
  open: boolean;
  projectId: string;
  githubConnected: boolean;
  githubUser: string | null;
  exportRepoName: string;
  publishing: boolean;
  exportError: string | null;
  onClose: () => void;
  onChangeRepoName: (val: string) => void;
  onPublish: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !publishing) onClose();
      }}
    >
      <DialogContent className="w-[calc(100vw-2rem)] sm:max-w-[28rem] overflow-x-hidden border-border bg-card p-4 sm:p-6 gap-4 sm:gap-5">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Github className="w-4 h-4 text-primary" />
            Export Project to GitHub
          </DialogTitle>
        </DialogHeader>

        {!githubConnected ? (
          <div className="space-y-4 text-xs">
            <p className="text-neutral-300 leading-relaxed">
              Connect your GitHub account so nextai can create the repository in{" "}
              <strong className="text-white">your</strong> GitHub and push clean code without
              secrets (only <code className="text-primary">.env.example</code>).
            </p>
            <Button className="w-full" asChild>
              <a href={apiUrl(`/api/auth/github?returnTo=/workspace/${projectId}`)}>
                <Github className="w-4 h-4" />
                Connect GitHub &amp; Return Here
              </a>
            </Button>
          </div>
        ) : (
          <div className="space-y-4 text-xs">
            <p className="text-muted-foreground leading-relaxed">
              Connected as <strong className="text-foreground">@{githubUser}</strong>. Creates a{" "}
              <strong className="text-foreground">private</strong> repository and scans all source
              files so zero secrets leak.
            </p>

            <div className="space-y-1.5">
              <label htmlFor="export-repo-name" className="block text-neutral-300 font-medium">
                GitHub Repository Name
              </label>
              <Input
                id="export-repo-name"
                type="text"
                autoFocus
                value={exportRepoName}
                onChange={(e) => onChangeRepoName(e.target.value)}
                placeholder="my-nextjs-app"
                className="h-10 bg-background font-mono text-sm"
              />
            </div>

            {exportError && (
              <Alert variant="destructive" className="border-rose-500/40 bg-rose-950/60 text-rose-200">
                <AlertCircle className="w-4 h-4" />
                <AlertDescription className="text-xs text-rose-200">{exportError}</AlertDescription>
              </Alert>
            )}

            <DialogFooter className="bg-transparent border-t-0 p-0">
              <Button type="button" variant="outline" disabled={publishing} onClick={onClose}>
                Cancel
              </Button>
              <Button type="button" disabled={publishing} onClick={onPublish}>
                {publishing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {publishing ? "Pushing to GitHub..." : "Create & Push Repository"}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
});

export const RollbackConfirmDialog = memo(function RollbackConfirmDialog({
  candidate,
  rollingBack,
  error,
  onClose,
  onConfirm,
}: {
  candidate: GitCheckpointItem | null;
  rollingBack: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open={Boolean(candidate)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !rollingBack) onClose();
      }}
    >
      <DialogContent className="w-[calc(100vw-2rem)] sm:max-w-[28rem] overflow-x-hidden border-border bg-card p-4 sm:p-6 gap-4 sm:gap-5">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <RotateCcw className="w-4 h-4 text-primary" />
            Rollback Workspace Checkpoint?
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed text-neutral-300">
            This resets workspace files back to commit{" "}
            <code className="text-primary">{candidate?.shortHash}</code> (
            <span className="text-neutral-200">{candidate?.message}</span>) and rebuilds the
            preview server. Uncommitted edits after that checkpoint will be discarded.
          </DialogDescription>
        </DialogHeader>

        {error && (
          <Alert variant="destructive" className="border-rose-500/40 bg-rose-950/60 text-rose-200">
            <AlertCircle className="w-4 h-4" />
            <AlertDescription className="text-xs text-rose-200">{error}</AlertDescription>
          </Alert>
        )}

        <DialogFooter className="bg-transparent border-t-0 p-0">
          <Button type="button" variant="outline" autoFocus disabled={rollingBack} onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={rollingBack} onClick={onConfirm}>
            {rollingBack && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {rollingBack ? "Rebuilding & Restarting..." : "Confirm Rollback"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
