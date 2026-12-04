"use client";

import { useEffect, useRef } from "react";
import {
  Database,
  Eye,
  EyeOff,
  Github,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import type { GitCheckpointItem } from "@/components/WorkspacePhase4Panels";

export interface SupabaseProjectOption {
  id: string;
  name: string;
  region: string;
}

export interface SupabaseOrgOption {
  id: string;
  name: string;
}

export interface EnvEntryItem {
  key: string;
  value: string;
}

export function DbSetupDialog({
  open,
  apiUrl,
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
  dbExtraEnvs,
  submittingDb,
  dbError,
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
  onAddDbEnvPreset,
  onSetDbExtraEnvs,
  onSubmit,
}: {
  open: boolean;
  apiUrl: string;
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
  dbExtraEnvs: EnvEntryItem[];
  submittingDb: boolean;
  dbError: string | null;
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
  onAddDbEnvPreset: (keys: string[]) => void;
  onSetDbExtraEnvs: (updater: (prev: EnvEntryItem[]) => EnvEntryItem[]) => void;
  onSubmit: (skipDb: boolean) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="db-setup-modal-title"
      onCancel={(e) => {
        e.preventDefault();
        onMinimize();
      }}
    >
      <div className="w-[min(92vw,38rem)] rounded-2xl border border-[#1B1E24] bg-[#0F1115] p-6 space-y-5 shadow-2xl">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Database className="w-4 h-4 text-[#FFC900]" />
              <h1 id="db-setup-modal-title" className="text-base font-semibold text-[#F5F3EF]">
                Database &amp; Encrypted Secrets Setup
              </h1>
            </div>
            <p className="text-xs text-neutral-400 leading-relaxed">
              Your app keeps all database queries server-side via Prisma 7 + Supabase Postgres.
              Passwords and API keys are encrypted with AES-256-GCM before saving.
            </p>
          </div>
          <button
            type="button"
            onClick={onMinimize}
            aria-label="Minimize database setup popup"
            className="text-neutral-500 hover:text-[#F5F3EF] p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {!supabaseConnected && (
          <div className="rounded-xl border border-[#FFC900]/35 bg-[#08090B] p-3.5 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs space-y-0.5">
              <p className="font-medium text-[#F5F3EF]">Connect Supabase for 1-click DB setup</p>
              <p className="text-neutral-400">
                Authorizes Auth, Storage buckets, and returns right back to this workspace.
              </p>
            </div>
            <a
              href={`${apiUrl}/api/auth/supabase?returnTo=/workspace/${projectId}`}
              className="px-3 py-2 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 inline-flex items-center gap-1.5"
            >
              <Database className="w-3.5 h-3.5" />
              Connect Supabase
            </a>
          </div>
        )}

        <div className="grid grid-cols-3 gap-2 text-xs">
          {(
            [
              { id: "existing", label: "Existing Supabase" },
              { id: "new", label: "Create New Project" },
              { id: "custom", label: "Custom Postgres URL" },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onSetDbMode(item.id)}
              className={`px-3 py-2 rounded-lg border font-medium transition ${
                dbMode === item.id
                  ? "border-[#FFC900] bg-[#FFC900]/10 text-[#FFC900]"
                  : "border-[#1B1E24] bg-[#08090B] text-neutral-400 hover:text-neutral-200"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {dbMode === "existing" && (
          <div className="space-y-3 text-xs">
            {supaProjects.length === 0 ? (
              <div className="rounded-lg border border-[#1B1E24] bg-[#08090B] p-3 text-neutral-400">
                {supabaseConnected
                  ? "No existing Supabase projects found. Switch to Create New Project or Custom Postgres URL."
                  : "Connect Supabase above or switch to Custom Postgres URL."}
              </div>
            ) : (
              <div className="space-y-1.5">
                <label htmlFor="existing-supa-select" className="block text-neutral-300 font-medium">
                  Supabase Project
                </label>
                <select
                  id="existing-supa-select"
                  value={selectedSupaId}
                  onChange={(e) => onSetSelectedSupaId(e.target.value)}
                  className="w-full px-3 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-sm text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                >
                  {supaProjects.map((sp) => (
                    <option key={sp.id} value={sp.id}>
                      {sp.name} ({sp.region})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="existing-db-password" className="block text-neutral-300 font-medium">
                Database Password
              </label>
              <div className="relative flex items-center">
                <input
                  id="existing-db-password"
                  type={showDbPassword ? "text" : "password"}
                  autoFocus
                  autoComplete="current-password"
                  value={dbPassword}
                  onChange={(e) => onSetDbPassword(e.target.value)}
                  placeholder="Paste your Supabase database password"
                  className="w-full pl-3 pr-10 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-sm font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                />
                <button
                  type="button"
                  aria-pressed={showDbPassword}
                  aria-label={showDbPassword ? "Hide password" : "Show password"}
                  onClick={onToggleShowDbPassword}
                  className="absolute right-3 text-neutral-400 hover:text-white"
                >
                  {showDbPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <p className="text-[11px] text-neutral-500 flex items-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                Verified live against your Supabase pooler before continuing and stored encrypted.
              </p>
            </div>
          </div>
        )}

        {dbMode === "new" && (
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label htmlFor="new-supa-org" className="block text-neutral-300 font-medium">
                  Supabase Organization
                </label>
                <select
                  id="new-supa-org"
                  value={selectedOrgId}
                  onChange={(e) => onSetSelectedOrgId(e.target.value)}
                  className="w-full px-3 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                >
                  {supaOrgs.length === 0 ? (
                    <option value="">Connect Supabase first</option>
                  ) : (
                    supaOrgs.map((org) => (
                      <option key={org.id} value={org.id}>
                        {org.name}
                      </option>
                    ))
                  )}
                </select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="new-supa-name" className="block text-neutral-300 font-medium">
                  New Project Name
                </label>
                <input
                  id="new-supa-name"
                  type="text"
                  autoFocus
                  value={newSupaName}
                  onChange={(e) => onSetNewSupaName(e.target.value)}
                  placeholder="e.g. acme-app-db"
                  className="w-full px-3 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="new-db-password" className="text-neutral-300 font-medium">
                  Database Password
                </label>
                <button
                  type="button"
                  onClick={onGeneratePassword}
                  className="text-[11px] text-[#FFC900] hover:underline flex items-center gap-1"
                >
                  <Wand2 className="w-3 h-3" />
                  Generate Strong Password
                </button>
              </div>
              <div className="relative flex items-center">
                <input
                  id="new-db-password"
                  type={showDbPassword ? "text" : "password"}
                  autoComplete="new-password"
                  value={dbPassword}
                  onChange={(e) => onSetDbPassword(e.target.value)}
                  placeholder="Enter password (or auto-generate)"
                  className="w-full pl-3 pr-10 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-sm font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                />
                <button
                  type="button"
                  aria-pressed={showDbPassword}
                  aria-label={showDbPassword ? "Hide password" : "Show password"}
                  onClick={onToggleShowDbPassword}
                  className="absolute right-3 text-neutral-400 hover:text-white"
                >
                  {showDbPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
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
              <input
                id="custom-db-url"
                type={showDbPassword ? "text" : "password"}
                autoFocus
                value={customDatabaseUrl}
                onChange={(e) => onSetCustomDatabaseUrl(e.target.value)}
                placeholder="postgresql://postgres.ref:[PASSWORD]@...pooler.supabase.com:6543/postgres?pgbouncer=true"
                className="w-full px-3 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="custom-direct-url" className="block text-neutral-300 font-medium">
                DIRECT_URL (Optional — Session Mode for Prisma Migrations)
              </label>
              <input
                id="custom-direct-url"
                type={showDbPassword ? "text" : "password"}
                value={customDirectUrl}
                onChange={(e) => onSetCustomDirectUrl(e.target.value)}
                placeholder="postgresql://postgres.ref:[PASSWORD]@...pooler.supabase.com:5432/postgres"
                className="w-full px-3 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
              />
            </div>
          </div>
        )}

        <details className="rounded-xl border border-[#1B1E24] bg-[#08090B] p-3 text-xs">
          <summary className="cursor-pointer select-none font-medium text-neutral-300 flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5">
              <Plus className="w-3.5 h-3.5 text-[#FFC900]" />
              Optional API Secrets (Stripe, AWS S3, Resend)
            </span>
            {dbExtraEnvs.length > 0 && (
              <span className="text-[11px] text-[#FFC900]">{dbExtraEnvs.length} key(s)</span>
            )}
          </summary>

          <div className="mt-3 space-y-2.5">
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() =>
                  onAddDbEnvPreset(["STRIPE_SECRET_KEY", "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY"])
                }
                className="px-2 py-1 rounded bg-[#1B1E24] hover:bg-neutral-700 text-neutral-200"
              >
                + Stripe
              </button>
              <button
                type="button"
                onClick={() =>
                  onAddDbEnvPreset([
                    "S3_BUCKET",
                    "S3_REGION",
                    "AWS_ACCESS_KEY_ID",
                    "AWS_SECRET_ACCESS_KEY",
                  ])
                }
                className="px-2 py-1 rounded bg-[#1B1E24] hover:bg-neutral-700 text-neutral-200"
              >
                + AWS S3
              </button>
              <button
                type="button"
                onClick={() => onAddDbEnvPreset(["RESEND_API_KEY"])}
                className="px-2 py-1 rounded bg-[#1B1E24] hover:bg-neutral-700 text-neutral-200"
              >
                + Resend
              </button>
              <button
                type="button"
                onClick={() => onSetDbExtraEnvs((prev) => [...prev, { key: "", value: "" }])}
                className="px-2 py-1 rounded bg-[#1B1E24] hover:bg-neutral-700 text-[#FFC900]"
              >
                + Custom Key
              </button>
            </div>

            {dbExtraEnvs.map((entry, idx) => (
              <div key={idx} className="flex items-center gap-2">
                <input
                  type="text"
                  value={entry.key}
                  onChange={(e) => {
                    const val = e.target.value;
                    onSetDbExtraEnvs((prev) =>
                      prev.map((r, i) => (i === idx ? { ...r, key: val } : r)),
                    );
                  }}
                  placeholder="KEY_NAME"
                  className="w-40 px-2.5 py-1.5 rounded border border-[#1B1E24] bg-[#0F1115] font-mono text-[#F5F3EF]"
                />
                <input
                  type="password"
                  value={entry.value}
                  onChange={(e) => {
                    const val = e.target.value;
                    onSetDbExtraEnvs((prev) =>
                      prev.map((r, i) => (i === idx ? { ...r, value: val } : r)),
                    );
                  }}
                  placeholder="Secret value"
                  className="flex-1 px-2.5 py-1.5 rounded border border-[#1B1E24] bg-[#0F1115] font-mono text-[#F5F3EF]"
                />
                <button
                  type="button"
                  aria-label="Remove secret"
                  onClick={() => onSetDbExtraEnvs((prev) => prev.filter((_, i) => i !== idx))}
                  className="text-neutral-500 hover:text-rose-400"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        </details>

        {dbError && (
          <p
            role="alert"
            className="text-xs text-rose-300 bg-rose-950/60 border border-rose-500/40 rounded-lg px-3 py-2"
          >
            {dbError}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <button
            type="button"
            disabled={submittingDb}
            onClick={() => onSubmit(true)}
            className="px-3.5 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-neutral-300 hover:text-white hover:border-neutral-600 transition"
          >
            Skip DB (No Database)
          </button>

          <button
            type="button"
            disabled={submittingDb}
            onClick={() => onSubmit(false)}
            className="px-5 py-2.5 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 disabled:opacity-50 flex items-center gap-2 transition"
          >
            {submittingDb && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
            {submittingDb ? "Verifying Postgres..." : "Save Encrypted & Continue →"}
          </button>
        </div>
      </div>
    </dialog>
  );
}

export function ExportGithubDialog({
  open,
  apiUrl,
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
  apiUrl: string;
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
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="export-github-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!publishing) onClose();
      }}
    >
      <div className="w-[min(92vw,28rem)] rounded-2xl border border-[#1B1E24] bg-[#0F1115] p-6 space-y-5 shadow-2xl">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Github className="w-4 h-4 text-[#FFC900]" />
            <h1 id="export-github-title" className="text-base font-semibold text-[#F5F3EF]">
              Export Project to GitHub
            </h1>
          </div>
          <button
            type="button"
            disabled={publishing}
            onClick={onClose}
            aria-label="Close export modal"
            className="text-neutral-500 hover:text-[#F5F3EF] p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {!githubConnected ? (
          <div className="space-y-4 text-xs">
            <p className="text-neutral-300 leading-relaxed">
              Connect your GitHub account so next-amber can create the repository in{" "}
              <strong className="text-white">your</strong> GitHub and push clean code without
              secrets (only <code className="text-[#FFC900]">.env.example</code>).
            </p>
            <a
              href={`${apiUrl}/api/auth/github?returnTo=/workspace/${projectId}`}
              className="w-full py-2.5 px-4 rounded-lg bg-[#FFC900] text-[#08090B] font-semibold flex items-center justify-center gap-2 hover:brightness-110 transition"
            >
              <Github className="w-4 h-4" />
              Connect GitHub &amp; Return Here
            </a>
          </div>
        ) : (
          <div className="space-y-4 text-xs">
            <p className="text-neutral-400 leading-relaxed">
              Connected as <strong className="text-[#F5F3EF]">@{githubUser}</strong>.
              Guardrails scan all source files to guarantee zero secrets leak into the repository.
            </p>

            <div className="space-y-1.5">
              <label htmlFor="export-repo-name" className="block text-neutral-300 font-medium">
                GitHub Repository Name
              </label>
              <input
                id="export-repo-name"
                type="text"
                autoFocus
                value={exportRepoName}
                onChange={(e) => onChangeRepoName(e.target.value)}
                placeholder="my-nextjs-app"
                className="w-full px-3 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-sm font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
              />
            </div>

            {exportError && (
              <p
                role="alert"
                className="text-xs text-rose-300 bg-rose-950/60 border border-rose-500/40 rounded-lg px-3 py-2"
              >
                {exportError}
              </p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={publishing}
                onClick={onClose}
                className="px-3.5 py-2 rounded-lg border border-[#1B1E24] text-xs text-neutral-300 hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={publishing}
                onClick={onPublish}
                className="px-4 py-2 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 disabled:opacity-50 flex items-center gap-1.5 transition"
              >
                {publishing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {publishing ? "Pushing to GitHub..." : "Create & Push Repository"}
              </button>
            </div>
          </div>
        )}
      </div>
    </dialog>
  );
}

export function RollbackConfirmDialog({
  candidate,
  rollingBack,
  onClose,
  onConfirm,
}: {
  candidate: GitCheckpointItem | null;
  rollingBack: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (candidate && !dialog.open) dialog.showModal();
    if (!candidate && dialog.open) dialog.close();
  }, [candidate]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="rollback-modal-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!rollingBack) onClose();
      }}
    >
      <div className="w-[min(92vw,28rem)] rounded-2xl border border-[#1B1E24] bg-[#0F1115] p-6 space-y-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <RotateCcw className="w-4 h-4 text-[#FFC900]" />
            <h1 id="rollback-modal-title" className="text-base font-semibold text-[#F5F3EF]">
              Rollback Workspace Checkpoint?
            </h1>
          </div>
          <button
            type="button"
            disabled={rollingBack}
            onClick={onClose}
            aria-label="Close rollback confirmation"
            className="text-neutral-500 hover:text-[#F5F3EF] p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs text-neutral-300 leading-relaxed">
          This resets workspace files back to commit{" "}
          <code className="text-[#FFC900]">{candidate?.shortHash}</code> (
          <span className="text-neutral-200">{candidate?.message}</span>) and rebuilds the
          preview server. Uncommitted edits after that checkpoint will be discarded.
        </p>

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            autoFocus
            disabled={rollingBack}
            onClick={onClose}
            className="px-3.5 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-neutral-200 hover:text-white"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={rollingBack}
            onClick={onConfirm}
            className="px-4 py-2 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 disabled:opacity-50 flex items-center gap-1.5 transition"
          >
            {rollingBack && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {rollingBack ? "Rebuilding & Restarting..." : "Confirm Rollback"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
