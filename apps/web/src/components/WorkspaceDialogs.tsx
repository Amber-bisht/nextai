"use client";

import { memo } from "react";
import {
  AlertCircle,
  Database,
  Eye,
  EyeOff,
  Github,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Wand2,
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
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
import type { GitCheckpointItem } from "@/components/WorkspacePhase4Panels";
import { apiUrl } from "@/lib/api";

export interface SupabaseProjectOption {
  id: string;
  name: string;
  region: string;
}

export interface SupabaseOrgOption {
  id: string;
  name: string;
}

export const DbSetupDialog = memo(function DbSetupDialog({
  open,
  projectId,
  supabaseConnected,
  supaProjects,
  supaOrgs,
  dbMode,
  selectedSupaId,
  selectedOrgId,
  newSupaName,
  dbPassword,
  showDbPassword,
  customDatabaseUrl,
  customDirectUrl,
  submittingDb,
  dbError,
  createdProjectNote,
  onMinimize,
  onSetDbMode,
  onSetSelectedSupaId,
  onSetSelectedOrgId,
  onSetNewSupaName,
  onSetDbPassword,
  onToggleShowDbPassword,
  onGeneratePassword,
  onSetCustomDatabaseUrl,
  onSetCustomDirectUrl,
  onSubmit,
}: {
  open: boolean;
  projectId: string;
  supabaseConnected: boolean;
  supaProjects: SupabaseProjectOption[];
  supaOrgs: SupabaseOrgOption[];
  dbMode: "existing" | "new" | "custom";
  selectedSupaId: string;
  selectedOrgId: string;
  newSupaName: string;
  dbPassword: string;
  showDbPassword: boolean;
  customDatabaseUrl: string;
  customDirectUrl: string;
  submittingDb: boolean;
  dbError: string | null;
  /** Shown when a Supabase project was already created by an earlier attempt and will be reused. */
  createdProjectNote?: string | null;
  onMinimize: () => void;
  onSetDbMode: (mode: "existing" | "new" | "custom") => void;
  onSetSelectedSupaId: (id: string) => void;
  onSetSelectedOrgId: (id: string) => void;
  onSetNewSupaName: (name: string) => void;
  onSetDbPassword: (val: string) => void;
  onToggleShowDbPassword: () => void;
  onGeneratePassword: () => void;
  onSetCustomDatabaseUrl: (val: string) => void;
  onSetCustomDirectUrl: (val: string) => void;
  onSubmit: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onMinimize();
      }}
    >
      <DialogContent className="sm:max-w-[38rem] border-border bg-card p-6 gap-5">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Database className="w-4 h-4 text-primary" />
            Database Setup
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            Your app keeps all database queries server-side via Prisma 7 + Supabase Postgres
            (encrypted with AES-256-GCM). App-specific env vars are declared dynamically after AI
            planning.
          </DialogDescription>
        </DialogHeader>

        {!supabaseConnected ? (
          <div className="rounded-xl border border-primary/35 bg-background p-3.5 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs space-y-0.5">
              <p className="font-medium text-foreground">Connect Supabase for this project</p>
              <p className="text-muted-foreground">
                Required to link a Supabase database, Auth, and Storage to this project.
              </p>
            </div>
            <Button size="sm" asChild>
              <a
                href={apiUrl(
                  `/api/auth/supabase?projectId=${encodeURIComponent(projectId)}&returnTo=${encodeURIComponent(`/workspace/${projectId}`)}`,
                )}
              >
                <Database className="w-3.5 h-3.5" />
                Connect Supabase
              </a>
            </Button>
          </div>
        ) : (
          <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-emerald-200 font-medium inline-flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
              Supabase connected for this project
            </span>
            <a
              href={apiUrl(
                `/api/auth/supabase?projectId=${encodeURIComponent(projectId)}&returnTo=${encodeURIComponent(`/workspace/${projectId}`)}`,
              )}
              className="text-[11px] text-neutral-300 hover:text-primary underline"
            >
              Switch account
            </a>
          </div>
        )}

        <Tabs
          value={dbMode}
          onValueChange={(v) => onSetDbMode(v as "existing" | "new" | "custom")}
        >
          <TabsList className="grid w-full grid-cols-3 h-9 bg-background border border-border">
            <TabsTrigger value="existing" className="text-xs data-active:bg-primary/15 data-active:text-primary">
              Existing Supabase
            </TabsTrigger>
            <TabsTrigger value="new" className="text-xs data-active:bg-primary/15 data-active:text-primary">
              Create New Project
            </TabsTrigger>
            <TabsTrigger value="custom" className="text-xs data-active:bg-primary/15 data-active:text-primary">
              Custom Postgres URL
            </TabsTrigger>
          </TabsList>
        </Tabs>

        {dbMode === "existing" && (
          <div className="space-y-3 text-xs">
            {supaProjects.length === 0 ? (
              <div className="rounded-lg border border-border bg-background p-3 text-muted-foreground">
                {supabaseConnected
                  ? "No existing Supabase projects found. Switch to Create New Project or Custom Postgres URL."
                  : "Connect Supabase above or switch to Custom Postgres URL."}
              </div>
            ) : (
              <div className="space-y-1.5">
                <label htmlFor="existing-supa-select" className="block text-neutral-300 font-medium">
                  Supabase Project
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
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="existing-db-password" className="block text-neutral-300 font-medium">
                Database Password
              </label>
              <div className="relative flex items-center">
                <Input
                  id="existing-db-password"
                  type={showDbPassword ? "text" : "password"}
                  autoFocus
                  autoComplete="new-password"
                  value={dbPassword}
                  onChange={(e) => onSetDbPassword(e.target.value)}
                  placeholder="Paste your Supabase database password"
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
                Verified live against your Supabase pooler before continuing and stored encrypted.
              </p>
            </div>
          </div>
        )}

        {dbMode === "new" && (
          <div className="space-y-3 text-xs">
            {createdProjectNote && (
              <p className="rounded-lg border border-border bg-background p-2.5 text-neutral-300">
                {createdProjectNote}
              </p>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label htmlFor="new-supa-org" className="block text-neutral-300 font-medium">
                  Supabase Organization
                </label>
                <Select
                  value={selectedOrgId}
                  onValueChange={onSetSelectedOrgId}
                  disabled={supaOrgs.length === 0}
                >
                  <SelectTrigger id="new-supa-org" className="w-full h-10 bg-background text-xs">
                    <SelectValue placeholder="Connect Supabase first" />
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
                  placeholder="e.g. acme-app-db"
                  className="h-10 bg-background text-xs"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="new-db-password" className="text-neutral-300 font-medium">
                  Database Password
                </label>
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
              </div>
              <div className="relative flex items-center">
                <Input
                  id="new-db-password"
                  type={showDbPassword ? "text" : "password"}
                  autoComplete="new-password"
                  value={dbPassword}
                  onChange={(e) => onSetDbPassword(e.target.value)}
                  placeholder="Enter password (or auto-generate)"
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
            </div>
          </div>
        )}

        {dbMode === "custom" && (
          <div className="space-y-3 text-xs">
            <div className="space-y-1.5">
              <label htmlFor="custom-db-url" className="block text-neutral-300 font-medium">
                DATABASE_URL (Pooled / Direct PostgreSQL)
              </label>
              <Input
                id="custom-db-url"
                type={showDbPassword ? "text" : "password"}
                autoFocus
                autoComplete="off"
                value={customDatabaseUrl}
                onChange={(e) => onSetCustomDatabaseUrl(e.target.value)}
                placeholder="postgresql://postgres.ref:[PASSWORD]@...pooler.supabase.com:6543/postgres?pgbouncer=true"
                className="h-10 bg-background font-mono text-xs"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="custom-direct-url" className="block text-neutral-300 font-medium">
                DIRECT_URL (Optional — Session Mode for Prisma Migrations)
              </label>
              <Input
                id="custom-direct-url"
                type={showDbPassword ? "text" : "password"}
                autoComplete="off"
                value={customDirectUrl}
                onChange={(e) => onSetCustomDirectUrl(e.target.value)}
                placeholder="postgresql://postgres.ref:[PASSWORD]@...pooler.supabase.com:5432/postgres"
                className="h-10 bg-background font-mono text-xs"
              />
            </div>
          </div>
        )}

        {dbError && (
          <Alert variant="destructive" className="border-rose-500/40 bg-rose-950/60 text-rose-200">
            <AlertCircle className="w-4 h-4" />
            <AlertDescription className="text-xs text-rose-200">{dbError}</AlertDescription>
          </Alert>
        )}

        <DialogFooter className="bg-transparent border-t-0 p-0 sm:justify-between items-center">
          <span className="text-[11px] text-muted-foreground">
            A database connection is required for every project.
          </span>

          <Button type="button" disabled={submittingDb} onClick={onSubmit}>
            {submittingDb && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
            {submittingDb ? "Verifying Postgres..." : "Save Encrypted & Continue →"}
          </Button>
        </DialogFooter>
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
      <DialogContent className="sm:max-w-[28rem] border-border bg-card p-6 gap-5">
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
      <DialogContent className="sm:max-w-[28rem] border-border bg-card p-6 gap-5">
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
