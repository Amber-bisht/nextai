"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  Database,
  ExternalLink,
  FolderGit2,
  Github,
  ImagePlus,
  KeyRound,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

interface AuthStatus {
  authenticated: boolean;
  user: { name: string; email: string } | null;
  githubConnected: boolean;
  githubUser: string | null;
  supabaseConnected: boolean;
}

interface DesignPreferences {
  themeMode?: "light" | "dark" | "system";
  palettePreset?: string;
  styleMood?: string;
  primaryColor?: string;
  accentColor?: string;
  backgroundColor?: string;
}

interface ProjectRecord {
  id: string;
  name: string;
  prompt: string;
  runId: string;
  design?: DesignPreferences;
  envKeys?: string[];
  assets?: string[];
  supabaseProjectName?: string;
  githubRepoName?: string;
  githubVisibility?: "public" | "private";
  repoUrl?: string;
  vercelDeployUrl?: string;
  status: string;
  creditsUsed?: number;
  createdAt: string;
  updatedAt?: string;
}

interface AccountUsageInfo {
  projectCount: number;
  maxProjects: number;
  totalCreditsUsed: number;
  totalTokensUsed: number;
}

interface EnvEntry {
  key: string;
  value: string;
}

interface AssetUpload {
  filename: string;
  base64: string;
  mimeType: string;
}

const PROMPT_TEMPLATES = [
  {
    label: "Clinic Portal + RBAC",
    prompt:
      "Build a clinic appointment and patient records portal with doctor/patient RBAC roles, bookings calendar, and prescription PDF/file uploads.",
  },
  {
    label: "SaaS Analytics + Stripe",
    prompt:
      "Build a subscription analytics SaaS with Stripe Pro/Team plans, team workspaces, CSV export, and real-time KPI charts.",
  },
  {
    label: "Creator Storefront + S3",
    prompt:
      "Build a digital design assets marketplace with creator storefronts, image uploads stored in S3/Supabase Storage, and order history.",
  },
  {
    label: "Internal Issue Tracker",
    prompt:
      "Build a sprint and bug tracker with Kanban boards, priority filters, team assignments, and activity audit logs.",
  },
] as const;

const PALETTE_COLOR_MAP: Record<string, { bg: string; surface: string; accent: string; dark: boolean }> = {
  "modern-slate": { bg: "#F8FAFC", surface: "#FFFFFF", accent: "#2563EB", dark: false },
  "midnight-amber": { bg: "#090B10", surface: "#131722", accent: "#FFC900", dark: true },
  "ocean-blue": { bg: "#F0F9FF", surface: "#FFFFFF", accent: "#0284C7", dark: false },
  "emerald-forest": { bg: "#F3FAF7", surface: "#FFFFFF", accent: "#059669", dark: false },
  "rose-editorial": { bg: "#FFF5F7", surface: "#FFFFFF", accent: "#E11D48", dark: false },
};

function formatRelativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "Edited just now";
  if (mins < 60) return `Edited ${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `Edited ${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 14) return `Edited ${days}d ago`;
  return `Edited ${new Date(iso).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  })}`;
}

function getThumbnailTheme(design?: DesignPreferences) {
  if (design?.primaryColor || design?.accentColor || design?.backgroundColor) {
    const bg = design.backgroundColor || (design.themeMode === "dark" ? "#0B0E14" : "#F8FAFC");
    const isDark = design.themeMode === "dark" || bg.toLowerCase().startsWith("#0") || bg.toLowerCase().startsWith("#1");
    return {
      bg,
      surface: isDark ? "#141821" : "#FFFFFF",
      accent: design.accentColor || design.primaryColor || "#FFC900",
      dark: isDark,
    };
  }
  if (design?.palettePreset && PALETTE_COLOR_MAP[design.palettePreset]) {
    return PALETTE_COLOR_MAP[design.palettePreset];
  }
  if (design?.themeMode === "light") {
    return { bg: "#F8FAFC", surface: "#FFFFFF", accent: "#0F172A", dark: false };
  }
  return { bg: "#12151C", surface: "#1B1F2A", accent: "#FFC900", dark: true };
}

function getStatusBadge(status: string): { label: string; tone: string } | null {
  switch (status) {
    case "DEPLOYED":
      return {
        label: "Published",
        tone: "bg-black/75 text-white border-white/15",
      };
    case "READY":
      return {
        label: "Ready",
        tone: "bg-emerald-950/85 text-emerald-300 border-emerald-500/30",
      };
    case "AWAITING_DB_SETUP":
      return {
        label: "DB Setup",
        tone: "bg-amber-950/90 text-[#FFC900] border-[#FFC900]/35",
      };
    case "AWAITING_CLARIFICATION":
      return {
        label: "Questions",
        tone: "bg-amber-950/90 text-[#FFC900] border-[#FFC900]/35",
      };
    case "AWAITING_PLAN_APPROVAL":
      return {
        label: "Plan Review",
        tone: "bg-amber-950/90 text-[#FFC900] border-[#FFC900]/35",
      };
    case "AWAITING_CONFIRMATION":
      return {
        label: "Confirm",
        tone: "bg-rose-950/90 text-rose-300 border-rose-500/35",
      };
    case "FAILED":
      return {
        label: "Needs Fix",
        tone: "bg-rose-950/90 text-rose-300 border-rose-500/35",
      };
    default:
      return {
        label: status.replaceAll("_", " "),
        tone: "bg-black/70 text-[#FFC900] border-[#FFC900]/25",
      };
  }
}

export default function DashboardPage() {
  const router = useRouter();
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [quota, setQuota] = useState<{ used: number; max: number }>({ used: 0, max: 5 });
  const [usage, setUsage] = useState<AccountUsageInfo | null>(null);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // Hero composer state
  const [prompt, setPrompt] = useState("");
  const [requirePlanApproval, setRequirePlanApproval] = useState(true);
  const [requireDbSetup, setRequireDbSetup] = useState(true);
  const [githubVisibility, setGithubVisibility] = useState<"public" | "private">("public");
  const [optionalName, setOptionalName] = useState("");
  const [envEntries, setEnvEntries] = useState<EnvEntry[]>([]);
  const [assets, setAssets] = useState<AssetUpload[]>([]);
  const [creating, setCreating] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);

  // Popovers & native dialogs
  const [showPlusMenu, setShowPlusMenu] = useState(false);
  const [showModeMenu, setShowModeMenu] = useState(false);
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [showPreConfigModal, setShowPreConfigModal] = useState(false);

  // Project list filters
  const [searchQuery, setSearchQuery] = useState("");
  const [filterTab, setFilterTab] = useState<"all" | "published" | "active">("all");

  const connectDialogRef = useRef<HTMLDialogElement>(null);
  const preConfigDialogRef = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const modeMenuRef = useRef<HTMLDivElement>(null);

  async function loadProjects() {
    setRefreshing(true);
    try {
      const r = await fetch(`${API_URL}/api/projects`, { credentials: "include" });
      if (r.ok) {
        const res = (await r.json()) as {
          projects?: ProjectRecord[];
          quota?: { used: number; max: number };
          usage?: AccountUsageInfo;
        };
        const list = res.projects ?? [];
        setProjects(list);
        setQuota(res.quota ?? { used: list.length, max: 5 });
        if (res.usage) setUsage(res.usage);
      }
    } finally {
      setRefreshing(false);
    }
  }

  async function handleDeleteProject(projectId: string, projectName: string) {
    if (!window.confirm(`Delete project "${projectName}" and free 1 of your 5 project slots?`)) {
      return;
    }
    setDeletingProjectId(projectId);
    try {
      const res = await fetch(`${API_URL}/api/projects/${projectId}?confirmed=true`, {
        method: "DELETE",
        credentials: "include",
      });
      if (res.ok) {
        await loadProjects();
      }
    } finally {
      setDeletingProjectId(null);
    }
  }

  useEffect(() => {
    fetch(`${API_URL}/api/auth/status`, { credentials: "include" })
      .then((r) => r.json())
      .then((data: AuthStatus) => {
        if (!data.authenticated) {
          router.replace("/");
          return;
        }
        setAuth(data);
        void loadProjects();
      })
      .catch(() => router.replace("/"));
  }, [router]);

  useEffect(() => {
    const dialog = connectDialogRef.current;
    if (!dialog) return;
    if (showConnectModal && !dialog.open) dialog.showModal();
    if (!showConnectModal && dialog.open) dialog.close();
  }, [showConnectModal]);

  useEffect(() => {
    const dialog = preConfigDialogRef.current;
    if (!dialog) return;
    if (showPreConfigModal && !dialog.open) dialog.showModal();
    if (!showPreConfigModal && dialog.open) dialog.close();
  }, [showPreConfigModal]);

  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      const target = e.target as Node;
      if (showPlusMenu && plusMenuRef.current && !plusMenuRef.current.contains(target)) {
        setShowPlusMenu(false);
      }
      if (showModeMenu && modeMenuRef.current && !modeMenuRef.current.contains(target)) {
        setShowModeMenu(false);
      }
    }
    function handleEsc(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setShowPlusMenu(false);
        setShowModeMenu(false);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [showPlusMenu, showModeMenu]);

  async function handleLogout() {
    await fetch(`${API_URL}/api/auth/logout`, { method: "POST", credentials: "include" });
    router.replace("/");
  }

  function addEnvPreset(keys: string[]) {
    setEnvEntries((prev) => {
      const existing = new Set(prev.map((e) => e.key));
      const added = keys.filter((k) => !existing.has(k)).map((k) => ({ key: k, value: "" }));
      return [...prev, ...added];
    });
  }

  function handleAssetFiles(filesList: FileList | null) {
    if (!filesList) return;
    Array.from(filesList)
      .slice(0, 5 - assets.length)
      .forEach((file) => {
        if (file.size > 1_500_000) {
          setComposerError(`Asset "${file.name}" exceeds the 1.5MB upload limit.`);
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result ?? "");
          const base64 = result.includes(",") ? (result.split(",")[1] ?? "") : result;
          if (base64) {
            setAssets((prev) => [
              ...prev.slice(0, 4),
              {
                filename: file.name,
                base64,
                mimeType: file.type || "application/octet-stream",
              },
            ]);
          }
        };
        reader.readAsDataURL(file);
      });
  }

  async function submitHeroPrompt() {
    setComposerError(null);
    if (quota.used >= quota.max) {
      setComposerError(
        `Project limit reached (${quota.used} / ${quota.max} max projects per account). Delete an existing project below to create a new one.`,
      );
      return;
    }
    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length < 3) {
      setComposerError("Tell us what you want to build (at least a few words).");
      return;
    }

    setCreating(true);
    try {
      const envVars: Record<string, string> = {};
      for (const item of envEntries) {
        const k = item.key.trim();
        const v = item.value.trim();
        if (k && v) envVars[k] = v;
      }

      const res = await fetch(`${API_URL}/api/projects`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: optionalName.trim().length >= 2 ? optionalName.trim() : undefined,
          prompt: trimmedPrompt,
          envVars: Object.keys(envVars).length > 0 ? envVars : undefined,
          assets: assets.length > 0 ? assets : undefined,
          requirePlanApproval,
          requireDbSetup,
          githubVisibility,
        }),
      });

      const data = (await res.json()) as { project?: ProjectRecord; error?: unknown };
      if (!res.ok || !data.project) {
        setComposerError(
          typeof data.error === "string" ? data.error : "Could not create project. Check inputs.",
        );
        return;
      }

      router.push(`/workspace/${data.project.id}`);
    } catch {
      setComposerError("Network error talking to the Studio API.");
    } finally {
      setCreating(false);
    }
  }

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return projects.filter((p) => {
      if (filterTab === "published" && p.status !== "DEPLOYED") return false;
      if (filterTab === "active" && (p.status === "DEPLOYED" || p.status === "READY")) {
        return false;
      }
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.prompt.toLowerCase().includes(q) ||
        p.status.toLowerCase().includes(q)
      );
    });
  }, [projects, searchQuery, filterTab]);

  if (!auth) {
    return (
      <div className="min-h-screen bg-[#08090B] text-[#F5F3EF] flex items-center justify-center text-xs text-neutral-400">
        Loading studio...
      </div>
    );
  }

  const firstName = (auth.user?.name || "Builder").split(/\s+/)[0] || "Builder";
  const userInitial = firstName[0]?.toUpperCase() || "A";
  const configuredEnvCount = envEntries.filter((e) => e.key.trim() && e.value.trim()).length;

  return (
    <div className="min-h-screen bg-[#08090B] text-[#F5F3EF] flex flex-col">
      {/* Ambient Hero + Top Navigation */}
      <div className="relative overflow-hidden border-b border-[#1B1E24]">
        {/* Atmospheric cobalt-to-magenta radial mesh fading into #08090B */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              "radial-gradient(ellipse 68% 58% at 15% 42%, rgba(37, 99, 235, 0.56), transparent 65%), radial-gradient(ellipse 65% 58% at 86% 42%, rgba(56, 114, 240, 0.48), transparent 65%), radial-gradient(ellipse 80% 62% at 50% 96%, rgba(236, 72, 153, 0.52), transparent 66%), linear-gradient(180deg, #08090B 0%, rgba(12, 14, 22, 0.72) 55%, #08090B 100%)",
          }}
        />

        {/* Header Bar */}
        <header className="relative z-10 px-6 py-4">
          <div className="max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-4">
            <Link href="/dashboard" className="flex items-center gap-2.5 group">
              <div className="w-8 h-8 rounded-lg bg-[#FFC900] text-[#08090B] flex items-center justify-center shadow-sm">
                <Terminal className="w-4 h-4" />
              </div>
              <span className="font-semibold tracking-tight text-[#F5F3EF] text-base">
                next-amber
              </span>
            </Link>

            <div className="flex items-center gap-2.5">
              <div
                title="Usage credits consumed across all runs (informational only)"
                className="hidden md:flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-white/10 bg-[#0F1115]/80 text-xs text-neutral-300"
              >
                <Sparkles className="w-3.5 h-3.5 text-[#FFC900]" />
                <span>{(usage?.totalCreditsUsed ?? 0).toFixed(2)} credits used</span>
              </div>

              <div
                title="Maximum 5 active projects per account"
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs ${
                  quota.used >= quota.max
                    ? "border-rose-500/40 bg-rose-950/60 text-rose-200"
                    : "border-white/10 bg-[#0F1115]/80 text-neutral-300"
                }`}
              >
                <span>
                  {quota.used} / {quota.max} projects
                </span>
              </div>

              <button
                type="button"
                onClick={() => setShowConnectModal(true)}
                className="text-xs flex items-center gap-2 px-3 py-1.5 rounded-full border border-white/15 bg-[#0F1115]/80 backdrop-blur-md hover:border-white/30 transition"
              >
                <Github className="w-3.5 h-3.5" />
                <span>{auth.githubConnected ? `@${auth.githubUser}` : "GitHub"}</span>
                <span className="text-neutral-600">·</span>
                <Database className="w-3.5 h-3.5 text-[#FFC900]" />
                <span>{auth.supabaseConnected ? "Supabase OK" : "Connect Supabase"}</span>
              </button>

              <div className="hidden sm:flex items-center gap-2 px-2.5 py-1 rounded-full bg-[#0F1115]/75 border border-white/10 text-xs text-neutral-300">
                <span className="w-5 h-5 rounded-full bg-orange-600 text-white text-[10px] font-semibold flex items-center justify-center">
                  {userInitial}
                </span>
                <span className="max-w-[120px] truncate">{firstName}</span>
              </div>

              <button
                type="button"
                onClick={handleLogout}
                title="Sign out"
                aria-label="Sign out"
                className="p-2 rounded-full border border-white/10 bg-[#0F1115]/75 text-neutral-300 hover:text-white hover:border-white/25 transition"
              >
                <LogOut className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </header>

        {/* Prompt-First Centered Hero Composer */}
        <section className="relative z-10 px-6 pt-12 pb-16 sm:pt-16 sm:pb-20">
          <div className="max-w-3xl mx-auto text-center space-y-6">
            <h1 className="text-3xl sm:text-5xl font-semibold tracking-tight text-white drop-shadow-sm">
              What&apos;s on your mind, {firstName}?
            </h1>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submitHeroPrompt();
              }}
              className="text-left"
            >
              <div className="rounded-[26px] border border-white/15 bg-[#15171D]/92 shadow-[0_24px_80px_rgba(0,0,0,0.65)] backdrop-blur-xl p-4 sm:p-5 focus-within:border-[#FFC900]/60 transition">
                <label htmlFor="hero-prompt" className="sr-only">
                  Describe the full-stack Next.js app you want to build
                </label>
                <textarea
                  id="hero-prompt"
                  rows={3}
                  value={prompt}
                  onChange={(e) => {
                    setPrompt(e.target.value);
                    if (composerError) setComposerError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void submitHeroPrompt();
                    }
                  }}
                  placeholder="Describe your Next.js 16 + Prisma + Supabase app — e.g. SaaS invoicing portal with RBAC roles, S3 receipts, and Stripe billing..."
                  className="w-full bg-transparent text-base text-[#F5F3EF] placeholder:text-neutral-400 resize-none focus:outline-none leading-relaxed"
                />

                {/* Optional attachment summary pills */}
                {(assets.length > 0 ||
                  configuredEnvCount > 0 ||
                  optionalName.trim() ||
                  !requireDbSetup) && (
                  <div className="flex flex-wrap items-center gap-1.5 pb-3">
                    {optionalName.trim() && (
                      <span className="inline-flex items-center gap-1.5 text-[11px] px-2.5 py-1 rounded-full bg-white/5 border border-white/10 text-neutral-200">
                        Site: {optionalName.trim()}
                        <button
                          type="button"
                          onClick={() => setOptionalName("")}
                          aria-label="Clear optional site name"
                          className="text-neutral-400 hover:text-white"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    )}
                    {assets.map((a) => (
                      <span
                        key={a.filename}
                        className="inline-flex items-center gap-1.5 text-[11px] px-2.5 py-1 rounded-full bg-white/5 border border-white/10 text-neutral-200"
                      >
                        <ImagePlus className="w-3 h-3 text-[#FFC900]" />
                        {a.filename}
                        <button
                          type="button"
                          onClick={() =>
                            setAssets((prev) => prev.filter((item) => item.filename !== a.filename))
                          }
                          aria-label={`Remove ${a.filename}`}
                          className="text-neutral-400 hover:text-white"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                    {configuredEnvCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowPreConfigModal(true)}
                        className="inline-flex items-center gap-1 text-[11px] px-2.5 py-1 rounded-full bg-white/5 border border-white/10 text-neutral-200 hover:border-white/25"
                      >
                        <KeyRound className="w-3 h-3 text-[#FFC900]" />
                        {configuredEnvCount} secret(s) attached
                      </button>
                    )}
                    {!requireDbSetup && (
                      <button
                        type="button"
                        onClick={() => setRequireDbSetup(true)}
                        className="inline-flex items-center gap-1 text-[11px] px-2.5 py-1 rounded-full bg-white/5 border border-white/10 text-neutral-300 hover:border-white/25"
                      >
                        DB popup skipped
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                )}

                {/* Bottom Action Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-white/10">
                  <div className="flex items-center gap-2">
                    {/* + Menu */}
                    <div ref={plusMenuRef} className="relative">
                      <button
                        type="button"
                        aria-haspopup="menu"
                        aria-expanded={showPlusMenu}
                        aria-label="Attach logo, secrets, or options"
                        onClick={() => {
                          setShowPlusMenu((v) => !v);
                          setShowModeMenu(false);
                        }}
                        className="w-9 h-9 rounded-full border border-white/15 bg-white/5 hover:bg-white/10 text-neutral-200 flex items-center justify-center transition"
                      >
                        <Plus className="w-4 h-4" />
                      </button>

                      {showPlusMenu && (
                        <div
                          role="menu"
                          className="absolute left-0 bottom-11 z-30 w-64 rounded-xl border border-[#262933] bg-[#0F1115] shadow-2xl p-1.5 space-y-0.5 text-xs"
                        >
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setShowPlusMenu(false);
                              fileInputRef.current?.click();
                            }}
                            className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-neutral-200 hover:bg-white/5"
                          >
                            <ImagePlus className="w-3.5 h-3.5 text-[#FFC900]" />
                            <span>Upload Logo / Brand Asset</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setShowPlusMenu(false);
                              setShowPreConfigModal(true);
                            }}
                            className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-neutral-200 hover:bg-white/5"
                          >
                            <KeyRound className="w-3.5 h-3.5 text-[#FFC900]" />
                            <span>Add Optional Env Secrets / Name</span>
                          </button>
                          <hr className="border-[#1B1E24] my-1" />
                          <button
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={requireDbSetup}
                            onClick={() => setRequireDbSetup((v) => !v)}
                            className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-left text-neutral-200 hover:bg-white/5"
                          >
                            <span className="flex items-center gap-2">
                              <Database className="w-3.5 h-3.5 text-neutral-400" />
                              <span>Ask DB &amp; Password on open</span>
                            </span>
                            {requireDbSetup && <Check className="w-3.5 h-3.5 text-[#FFC900]" />}
                          </button>
                          <button
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={githubVisibility === "private"}
                            onClick={() =>
                              setGithubVisibility((v) => (v === "private" ? "public" : "private"))
                            }
                            className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-left text-neutral-200 hover:bg-white/5"
                          >
                            <span className="flex items-center gap-2">
                              <Github className="w-3.5 h-3.5 text-neutral-400" />
                              <span>Private GitHub Repo</span>
                            </span>
                            {githubVisibility === "private" && (
                              <Check className="w-3.5 h-3.5 text-[#FFC900]" />
                            )}
                          </button>
                        </div>
                      )}

                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/*,.svg"
                        multiple
                        className="sr-only"
                        onChange={(e) => handleAssetFiles(e.target.files)}
                      />
                    </div>

                    <span className="text-[11px] text-neutral-400 hidden sm:inline">
                      DB password &amp; site style are asked right inside your workspace.
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    {/* Mode Switcher */}
                    <div ref={modeMenuRef} className="relative">
                      <button
                        type="button"
                        aria-haspopup="menu"
                        aria-expanded={showModeMenu}
                        onClick={() => {
                          setShowModeMenu((v) => !v);
                          setShowPlusMenu(false);
                        }}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium text-neutral-200 bg-white/5 border border-white/10 hover:border-white/25 transition"
                      >
                        <Sparkles className="w-3.5 h-3.5 text-[#FFC900]" />
                        <span>{requirePlanApproval ? "Plan First" : "Fast Build"}</span>
                        <ChevronDown className="w-3.5 h-3.5 text-neutral-400" />
                      </button>

                      {showModeMenu && (
                        <div
                          role="menu"
                          className="absolute right-0 bottom-11 z-30 w-64 rounded-xl border border-[#262933] bg-[#0F1115] shadow-2xl p-1.5 space-y-1 text-xs"
                        >
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={requirePlanApproval}
                            onClick={() => {
                              setRequirePlanApproval(true);
                              setShowModeMenu(false);
                            }}
                            className="w-full text-left px-3 py-2 rounded-lg hover:bg-white/5 flex items-start justify-between gap-2"
                          >
                            <div>
                              <div className="font-medium text-[#F5F3EF]">Plan First (Recommended)</div>
                              <div className="text-[11px] text-neutral-400">
                                Clarifies brand/RBAC, pauses for plan review before writing code.
                              </div>
                            </div>
                            {requirePlanApproval && (
                              <Check className="w-3.5 h-3.5 text-[#FFC900] shrink-0 mt-0.5" />
                            )}
                          </button>

                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={!requirePlanApproval}
                            onClick={() => {
                              setRequirePlanApproval(false);
                              setShowModeMenu(false);
                            }}
                            className="w-full text-left px-3 py-2 rounded-lg hover:bg-white/5 flex items-start justify-between gap-2"
                          >
                            <div>
                              <div className="font-medium text-[#F5F3EF]">Fast Build</div>
                              <div className="text-[11px] text-neutral-400">
                                Clarifies requirements, then auto-approves the architecture plan.
                              </div>
                            </div>
                            {!requirePlanApproval && (
                              <Check className="w-3.5 h-3.5 text-[#FFC900] shrink-0 mt-0.5" />
                            )}
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Submit Circular CTA */}
                    <button
                      type="submit"
                      disabled={creating}
                      aria-label="Start building project"
                      className={`w-9 h-9 rounded-full flex items-center justify-center transition disabled:opacity-50 ${
                        prompt.trim().length >= 3
                          ? "bg-[#FFC900] text-[#08090B] hover:brightness-110 shadow-md"
                          : "bg-white/15 text-neutral-300 hover:bg-white/25"
                      }`}
                    >
                      <ArrowUp className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </div>

              {composerError && (
                <p
                  role="alert"
                  className="mt-2.5 text-xs text-rose-300 bg-rose-950/70 border border-rose-500/30 rounded-lg px-3 py-2"
                >
                  {composerError}
                </p>
              )}
            </form>

            {/* Starter Prompt Suggestions */}
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              {PROMPT_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.label}
                  type="button"
                  onClick={() => {
                    setPrompt(tpl.prompt);
                    setComposerError(null);
                  }}
                  className="text-xs px-3 py-1.5 rounded-full border border-white/15 bg-[#0F1115]/70 text-neutral-200 hover:border-[#FFC900]/50 hover:text-white transition"
                >
                  {tpl.label}
                </button>
              ))}
            </div>
          </div>
        </section>
      </div>

      {/* Sleek Dark Projects Grid */}
      <main className="flex-1 bg-[#08090B] px-6 py-10">
        <div className="max-w-6xl mx-auto space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <h2 className="text-lg font-semibold text-[#F5F3EF]">Your Projects</h2>
              <span className="text-xs px-2 py-0.5 rounded-full bg-[#0F1115] border border-[#1B1E24] text-neutral-400">
                {quota.used} / {quota.max}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search projects..."
                  aria-label="Search projects"
                  className="pl-8 pr-3 py-1.5 rounded-lg border border-[#1B1E24] bg-[#0F1115] text-xs text-[#F5F3EF] placeholder:text-neutral-500 focus:outline-none focus:border-[#FFC900]/60 w-48 sm:w-56"
                />
              </div>

              <div className="flex items-center rounded-lg border border-[#1B1E24] bg-[#0F1115] p-0.5 text-xs">
                {(
                  [
                    { id: "all", label: "All" },
                    { id: "published", label: "Published" },
                    { id: "active", label: "In Progress" },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setFilterTab(tab.id)}
                    className={`px-2.5 py-1 rounded-md transition ${
                      filterTab === tab.id
                        ? "bg-[#1B1E24] text-[#F5F3EF] font-medium"
                        : "text-neutral-400 hover:text-neutral-200"
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() => void loadProjects()}
                disabled={refreshing}
                aria-label="Refresh projects"
                className="p-2 rounded-lg border border-[#1B1E24] bg-[#0F1115] text-neutral-400 hover:text-[#F5F3EF] transition"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
              </button>
            </div>
          </div>

          {filteredProjects.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[#1B1E24] bg-[#0F1115]/70 p-12 text-center space-y-3">
              <FolderGit2 className="w-8 h-8 text-neutral-600 mx-auto" />
              <p className="text-sm font-medium text-[#F5F3EF]">
                {projects.length === 0
                  ? "No projects yet — type what you want to build above"
                  : "No matching projects found"}
              </p>
              <p className="text-xs text-neutral-400 max-w-md mx-auto">
                Each app opens directly in your workspace where you configure your Supabase DB
                password, answer tailored questions, approve the plan, and export to GitHub.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {filteredProjects.map((proj) => {
                const theme = getThumbnailTheme(proj.design);
                const badge = getStatusBadge(proj.status);
                const hasMock = proj.status === "DEPLOYED" || proj.status === "READY";

                return (
                  <article key={proj.id} className="group relative flex flex-col">
                    <Link
                      href={`/workspace/${proj.id}`}
                      className="block rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FFC900]"
                    >
                      {/* Thumbnail Canvas */}
                      <div
                        className="relative aspect-[16/10] rounded-xl overflow-hidden border border-[#1B1E24] group-hover:border-[#FFC900]/45 transition shadow-sm"
                        style={{ backgroundColor: theme.bg }}
                      >
                        {hasMock ? (
                          <div className="h-full w-full p-3.5 flex flex-col justify-between">
                            {/* Mini nav */}
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className="w-2.5 h-2.5 rounded-sm"
                                  style={{ backgroundColor: theme.accent }}
                                />
                                <span
                                  className={`text-[10px] font-semibold truncate max-w-[120px] ${
                                    theme.dark ? "text-neutral-200" : "text-neutral-800"
                                  }`}
                                >
                                  {proj.name}
                                </span>
                              </div>
                              <div className="flex gap-1">
                                <span
                                  className={`h-1.5 w-6 rounded-full ${
                                    theme.dark ? "bg-white/15" : "bg-black/10"
                                  }`}
                                />
                                <span
                                  className="h-1.5 w-4 rounded-full"
                                  style={{ backgroundColor: theme.accent }}
                                />
                              </div>
                            </div>

                            {/* Mini hero content */}
                            <div className="space-y-1.5 my-auto">
                              <p
                                className={`text-xs font-bold leading-snug line-clamp-2 ${
                                  theme.dark ? "text-white" : "text-neutral-900"
                                }`}
                              >
                                {proj.name}
                              </p>
                              <p
                                className={`text-[10px] line-clamp-2 leading-tight ${
                                  theme.dark ? "text-neutral-400" : "text-neutral-600"
                                }`}
                              >
                                {proj.prompt}
                              </p>
                            </div>

                            {/* Mini cards */}
                            <div className="grid grid-cols-2 gap-2">
                              <div
                                className="h-7 rounded-md border p-1.5 flex items-center gap-1.5"
                                style={{
                                  backgroundColor: theme.surface,
                                  borderColor: theme.dark
                                    ? "rgba(255,255,255,0.08)"
                                    : "rgba(0,0,0,0.08)",
                                }}
                              >
                                <span
                                  className="w-2 h-2 rounded-full shrink-0"
                                  style={{ backgroundColor: theme.accent }}
                                />
                                <span
                                  className={`h-1.5 flex-1 rounded-full ${
                                    theme.dark ? "bg-white/15" : "bg-black/10"
                                  }`}
                                />
                              </div>
                              <div
                                className="h-7 rounded-md border p-1.5 flex items-center gap-1.5"
                                style={{
                                  backgroundColor: theme.surface,
                                  borderColor: theme.dark
                                    ? "rgba(255,255,255,0.08)"
                                    : "rgba(0,0,0,0.08)",
                                }}
                              >
                                <span
                                  className={`h-1.5 flex-1 rounded-full ${
                                    theme.dark ? "bg-white/15" : "bg-black/10"
                                  }`}
                                />
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="h-full w-full flex flex-col items-center justify-center gap-2 p-4 bg-[#17181D]">
                            <div className="w-9 h-9 rounded-xl bg-white/5 border border-white/10 flex items-center justify-center">
                              <Terminal className="w-4 h-4 text-neutral-500" />
                            </div>
                            <p className="text-[11px] text-neutral-400 line-clamp-2 text-center max-w-[85%]">
                              {proj.prompt}
                            </p>
                          </div>
                        )}

                        {badge && (
                          <span
                            className={`absolute bottom-2.5 left-2.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full border backdrop-blur-sm ${badge.tone}`}
                          >
                            {badge.label}
                          </span>
                        )}
                      </div>

                      {/* Card Footer */}
                      <div className="mt-3 flex items-center justify-between gap-2.5">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span className="w-8 h-8 rounded-full bg-orange-600/90 text-white text-xs font-semibold flex items-center justify-center shrink-0">
                            {userInitial}
                          </span>
                          <div className="min-w-0">
                            <h3 className="text-sm font-medium text-[#F5F3EF] truncate group-hover:text-[#FFC900] transition">
                              {proj.name}
                            </h3>
                            <p className="text-xs text-neutral-500">
                              {formatRelativeTime(proj.updatedAt ?? proj.createdAt)} ·{" "}
                              {(proj.creditsUsed ?? 0).toFixed(2)} cr
                            </p>
                          </div>
                        </div>
                      </div>
                    </Link>

                    <button
                      type="button"
                      disabled={deletingProjectId === proj.id}
                      onClick={() => void handleDeleteProject(proj.id, proj.name)}
                      title="Delete project to free a slot"
                      aria-label={`Delete ${proj.name}`}
                      className="absolute bottom-3 right-1 p-1.5 rounded-md text-neutral-500 hover:text-rose-400 hover:bg-rose-950/40 transition disabled:opacity-40"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>

                    {/* Sibling GitHub Repo Quick Link (outside <Link> for clean HTML) */}
                    {proj.repoUrl && (
                      <a
                        href={proj.repoUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Open exported GitHub repository"
                        aria-label={`Open ${proj.name} on GitHub`}
                        className="absolute top-2.5 right-2.5 px-2 py-1 rounded-md bg-black/70 border border-white/15 text-[11px] text-neutral-200 hover:text-white hover:border-white/35 flex items-center gap-1 opacity-85 group-hover:opacity-100 transition"
                      >
                        <Github className="w-3 h-3" />
                        <ExternalLink className="w-2.5 h-2.5" />
                      </a>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </main>

      {/* Native Connect GitHub & Supabase Dialog */}
      <dialog
        ref={connectDialogRef}
        aria-labelledby="connect-accounts-title"
        onCancel={() => setShowConnectModal(false)}
      >
        <div className="w-[min(92vw,28rem)] rounded-2xl border border-[#1B1E24] bg-[#0F1115] p-6 space-y-5 shadow-2xl">
          <div className="flex items-center justify-between">
            <h1 id="connect-accounts-title" className="text-base font-semibold text-[#F5F3EF]">
              Connect Your Accounts
            </h1>
            <button
              type="button"
              onClick={() => setShowConnectModal(false)}
              aria-label="Close connect accounts modal"
              className="text-neutral-500 hover:text-[#F5F3EF] p-1"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <p className="text-xs text-neutral-400 leading-relaxed">
            next-amber deploys directly to <strong className="text-[#F5F3EF]">your</strong> GitHub
            and provisions Prisma + Postgres inside <strong className="text-[#F5F3EF]">your</strong>{" "}
            Supabase account. Secrets stay encrypted on the server.
          </p>

          <div className="space-y-3">
            <a
              href={`${API_URL}/api/auth/github?returnTo=/dashboard`}
              className="w-full flex items-center justify-between px-4 py-3 rounded-xl border border-[#1B1E24] bg-[#08090B] hover:border-neutral-600 transition"
            >
              <span className="flex items-center gap-2.5 text-sm font-medium text-[#F5F3EF]">
                <Github className="w-4 h-4" />
                {auth.githubConnected ? `GitHub (@${auth.githubUser})` : "Connect GitHub"}
              </span>
              {auth.githubConnected ? (
                <CheckCircle2 className="w-4 h-4 text-[#FFC900]" />
              ) : (
                <ExternalLink className="w-3.5 h-3.5 text-neutral-400" />
              )}
            </a>

            <a
              href={`${API_URL}/api/auth/supabase?returnTo=/dashboard`}
              className="w-full flex items-center justify-between px-4 py-3 rounded-xl border border-[#1B1E24] bg-[#08090B] hover:border-neutral-600 transition"
            >
              <span className="flex items-center gap-2.5 text-sm font-medium text-[#F5F3EF]">
                <Database className="w-4 h-4 text-[#FFC900]" />
                {auth.supabaseConnected ? "Supabase Connected" : "Connect Supabase"}
              </span>
              {auth.supabaseConnected ? (
                <CheckCircle2 className="w-4 h-4 text-[#FFC900]" />
              ) : (
                <ExternalLink className="w-3.5 h-3.5 text-neutral-400" />
              )}
            </a>
          </div>
        </div>
      </dialog>

      {/* Native Pre-Attach Env Vars & Optional Site Name Dialog */}
      <dialog
        ref={preConfigDialogRef}
        aria-labelledby="preconfig-title"
        onCancel={() => setShowPreConfigModal(false)}
      >
        <div className="w-[min(92vw,34rem)] rounded-2xl border border-[#1B1E24] bg-[#0F1115] p-6 space-y-5 shadow-2xl">
          <div className="flex items-center justify-between">
            <h1 id="preconfig-title" className="text-base font-semibold text-[#F5F3EF]">
              Optional Project Settings &amp; Env Secrets
            </h1>
            <button
              type="button"
              onClick={() => setShowPreConfigModal(false)}
              aria-label="Close optional settings modal"
              className="text-neutral-500 hover:text-[#F5F3EF] p-1"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="space-y-4 text-xs">
            <div className="space-y-1.5">
              <label htmlFor="opt-site-name" className="block text-neutral-300 font-medium">
                Site / Project Name (optional — AI can ask or suggest later)
              </label>
              <input
                id="opt-site-name"
                type="text"
                autoFocus
                value={optionalName}
                onChange={(e) => setOptionalName(e.target.value)}
                placeholder="Leave blank so AI asks your site name"
                className="w-full px-3 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-sm text-[#F5F3EF] placeholder:text-neutral-500 focus:outline-none focus:border-[#FFC900]"
              />
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-neutral-300 font-medium">Environment Secrets</span>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      addEnvPreset([
                        "STRIPE_SECRET_KEY",
                        "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY",
                      ])
                    }
                    className="px-2 py-1 rounded bg-[#1B1E24] hover:bg-neutral-700 text-neutral-200"
                  >
                    + Stripe
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      addEnvPreset([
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
                    onClick={() => addEnvPreset(["RESEND_API_KEY"])}
                    className="px-2 py-1 rounded bg-[#1B1E24] hover:bg-neutral-700 text-neutral-200"
                  >
                    + Resend
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setEnvEntries((prev) => [...prev, { key: "", value: "" }])
                    }
                    className="px-2 py-1 rounded bg-[#1B1E24] hover:bg-neutral-700 text-[#FFC900]"
                  >
                    + Custom
                  </button>
                </div>
              </div>

              {envEntries.length === 0 ? (
                <p className="text-neutral-500 py-2">
                  Optional. You can also enter these in the DB &amp; Secrets popup once the
                  workspace opens.
                </p>
              ) : (
                <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                  {envEntries.map((item, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <input
                        type="text"
                        value={item.key}
                        onChange={(e) => {
                          const val = e.target.value;
                          setEnvEntries((prev) =>
                            prev.map((row, i) => (i === idx ? { ...row, key: val } : row)),
                          );
                        }}
                        placeholder="ENV_KEY"
                        className="w-44 px-2.5 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                      />
                      <input
                        type="password"
                        value={item.value}
                        onChange={(e) => {
                          const val = e.target.value;
                          setEnvEntries((prev) =>
                            prev.map((row, i) => (i === idx ? { ...row, value: val } : row)),
                          );
                        }}
                        placeholder="Secret value"
                        className="flex-1 px-2.5 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                      />
                      <button
                        type="button"
                        aria-label="Remove secret"
                        onClick={() =>
                          setEnvEntries((prev) => prev.filter((_, i) => i !== idx))
                        }
                        className="p-1.5 text-neutral-500 hover:text-rose-400"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setShowPreConfigModal(false)}
              className="px-4 py-2 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 transition"
            >
              Done
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}
