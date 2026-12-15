"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  FolderGit2,
  Github,
  ImagePlus,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { BrandLogo, CreditsCoinIcon } from "@/components/BrandLogo";
import { apiFetch, apiUrl, fetchAuthStatus, type AuthStatus } from "@/lib/api";
import { readFileAsBase64, useModalDialog } from "@/lib/hooks";
import { MIN_PROJECT_PROMPT_CHARS, type ProjectRecord } from "@/lib/types";

interface DesignPreferences {
  themeMode?: "light" | "dark" | "system";
  palettePreset?: string;
  styleMood?: string;
  primaryColor?: string;
  accentColor?: string;
  backgroundColor?: string;
}

interface AccountUsageInfo {
  projectCount: number;
  maxProjects: number;
  totalCreditsUsed: number;
  totalTokensUsed: number;
}

interface AssetUpload {
  filename: string;
  base64: string;
  mimeType: string;
}

const PALETTE_COLOR_MAP: Record<string, { bg: string; surface: string; accent: string; dark: boolean }> = {
  "modern-slate": { bg: "#F8FAFC", surface: "#FFFFFF", accent: "#2563EB", dark: false },
  "midnight-amber": { bg: "#090B10", surface: "#131722", accent: "#FFC900", dark: true },
  "ocean-blue": { bg: "#F0F9FF", surface: "#FFFFFF", accent: "#0284C7", dark: false },
  "emerald-forest": { bg: "#F3FAF7", surface: "#FFFFFF", accent: "#059669", dark: false },
  "rose-editorial": { bg: "#FFF5F7", surface: "#FFFFFF", accent: "#E11D48", dark: false },
};

function formatRelativeTime(iso: string): string {
  if (!iso || Number.isNaN(new Date(iso).getTime())) return "Edited recently";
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
  const [githubVisibility, setGithubVisibility] = useState<"public" | "private">("private");
  const [optionalName, setOptionalName] = useState("");
  const [assets, setAssets] = useState<AssetUpload[]>([]);
  const [creating, setCreating] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  // Synchronous guard: Enter and the submit button can both fire before `creating` re-renders (W11).
  const creatingRef = useRef(false);

  // Popovers & native dialogs
  const [showPlusMenu, setShowPlusMenu] = useState(false);
  const [showModeMenu, setShowModeMenu] = useState(false);
  const [showAccountMenu, setShowAccountMenu] = useState(false);
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [showPreConfigModal, setShowPreConfigModal] = useState(false);

  // Project list filters
  const [searchQuery, setSearchQuery] = useState("");
  const [filterTab, setFilterTab] = useState<"all" | "published" | "active">("all");

  const connectDialogRef = useRef<HTMLDialogElement>(null);
  const preConfigDialogRef = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const heroPromptRef = useRef<HTMLTextAreaElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const modeMenuRef = useRef<HTMLDivElement>(null);
  const accountMenuRef = useRef<HTMLDivElement>(null);

  async function loadProjects(signal?: AbortSignal) {
    setRefreshing(true);
    const res = await apiFetch<{
      projects?: ProjectRecord[];
      quota?: { used: number; max: number };
      usage?: AccountUsageInfo;
    }>("/api/projects", { signal, fallbackError: "Could not load your projects." });
    if (res.aborted) return;
    setRefreshing(false);
    if (!res.ok || !res.data) {
      setListError(res.error);
      return;
    }
    setListError(null);
    const list = res.data.projects ?? [];
    setProjects(list);
    setQuota(res.data.quota ?? { used: list.length, max: 5 });
    if (res.data.usage) setUsage(res.data.usage);
  }

  async function handleDeleteProject(projectId: string, projectName: string) {
    if (!window.confirm(`Delete project "${projectName}" and free 1 of your 5 project slots?`)) {
      return;
    }
    setDeletingProjectId(projectId);
    try {
      const res = await apiFetch(`/api/projects/${projectId}?confirmed=true`, {
        method: "DELETE",
        fallbackError: "Could not delete the project.",
      });
      if (res.ok) {
        await loadProjects();
      } else {
        setListError(res.error);
      }
    } finally {
      setDeletingProjectId(null);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void fetchAuthStatus(controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      if (!data?.authenticated) {
        router.replace("/");
        return;
      }
      setAuth(data);
      void loadProjects(controller.signal);
    });
    return () => controller.abort();
  }, [router]);

  useModalDialog(connectDialogRef, showConnectModal);
  useModalDialog(preConfigDialogRef, showPreConfigModal);

  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      const target = e.target as Node;
      if (showPlusMenu && plusMenuRef.current && !plusMenuRef.current.contains(target)) {
        setShowPlusMenu(false);
      }
      if (showModeMenu && modeMenuRef.current && !modeMenuRef.current.contains(target)) {
        setShowModeMenu(false);
      }
      if (showAccountMenu && accountMenuRef.current && !accountMenuRef.current.contains(target)) {
        setShowAccountMenu(false);
      }
    }
    function handleEsc(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setShowPlusMenu(false);
        setShowModeMenu(false);
        setShowAccountMenu(false);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [showPlusMenu, showModeMenu, showAccountMenu]);

  async function handleLogout() {
    await apiFetch("/api/auth/logout", { method: "POST" });
    router.replace("/");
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
        void readFileAsBase64(file).then((base64) => {
          if (!base64) return;
          setAssets((prev) => [
            ...prev.slice(0, 4),
            {
              filename: file.name,
              base64,
              mimeType: file.type || "application/octet-stream",
            },
          ]);
        });
      });
  }

  async function submitHeroPrompt() {
    if (creatingRef.current) return;
    setComposerError(null);
    if (quota.used >= quota.max) {
      setComposerError(
        `Project limit reached (${quota.used} / ${quota.max} max projects per account). Delete an existing project below to create a new one.`,
      );
      return;
    }
    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length < MIN_PROJECT_PROMPT_CHARS) {
      setComposerError("Tell us what you want to build (at least a few words).");
      return;
    }

    creatingRef.current = true;
    setCreating(true);
    try {
      const res = await apiFetch<{ project?: ProjectRecord }>("/api/projects", {
        json: {
          name: optionalName.trim().length >= 2 ? optionalName.trim() : undefined,
          prompt: trimmedPrompt,
          assets: assets.length > 0 ? assets : undefined,
          requirePlanApproval,
          requireDbSetup: true,
          githubVisibility,
        },
        fallbackError: "Could not create project. Check inputs.",
      });
      if (!res.ok || !res.data?.project) {
        setComposerError(res.error ?? "Could not create project. Check inputs.");
        return;
      }

      router.push(`/workspace/${res.data.project.id}`);
    } finally {
      creatingRef.current = false;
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

  return (
    <div className="min-h-screen bg-[#08090B] text-[#F5F3EF] flex flex-col">
      {/* Ambient Hero + Top Navigation */}
      <div className="relative border-b border-[#1B1E24]">
        {/* Atmospheric cobalt-to-magenta radial mesh fading into #08090B */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden"
          style={{
            background:
              "radial-gradient(ellipse 68% 58% at 15% 42%, rgba(37, 99, 235, 0.56), transparent 65%), radial-gradient(ellipse 65% 58% at 86% 42%, rgba(56, 114, 240, 0.48), transparent 65%), radial-gradient(ellipse 80% 62% at 50% 96%, rgba(236, 72, 153, 0.52), transparent 66%), linear-gradient(180deg, #08090B 0%, rgba(12, 14, 22, 0.72) 55%, #08090B 100%)",
          }}
        />

        {/* Header Bar */}
        <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#08090B]/65 backdrop-blur-xl">
          <div
            aria-hidden="true"
            className="h-px w-full bg-gradient-to-r from-transparent via-[#FFC900]/45 to-transparent"
          />
          <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between gap-6">
            {/* Left: Brand */}
            <div className="flex items-center gap-4 min-w-0">
              <Link
                href="/dashboard"
                className="flex items-center shrink-0 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFC900]/60 transition hover:opacity-90"
              >
                <BrandLogo size="sm" />
              </Link>
            </div>

            {/* Right: Credits + Connection Status + Account Dropdown */}
            <div className="flex items-center gap-2.5 shrink-0">
              {auth.isAdmin && (
                <Link
                  href="/session"
                  title="View all sessions, prompts, models, latency & code diffs"
                  className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg border border-white/10 bg-white/[0.04] text-xs font-medium text-neutral-300 hover:border-[#FFC900]/50 hover:text-[#FFC900] transition"
                >
                  <Terminal className="w-3.5 h-3.5 text-[#FFC900]" />
                  <span className="hidden sm:inline">Sessions</span>
                </Link>
              )}

              <div
                title={`${(usage?.totalCreditsUsed ?? 0).toFixed(2)} credits used (${(usage?.totalTokensUsed ?? 0).toLocaleString()} tokens across all runs)`}
                className="h-9 inline-flex items-center gap-2 px-2 text-xs"
              >
                <CreditsCoinIcon size={18} />
                <div className="flex items-baseline gap-1 leading-none">
                  <span className="tabular-nums font-semibold text-[#F5F3EF]">
                    {(usage?.totalCreditsUsed ?? 0).toFixed(2)}
                  </span>
                  <span className="text-[11px] text-neutral-400">credits</span>
                </div>
                {(usage?.totalTokensUsed ?? 0) > 0 && (
                  <>
                    <span className="h-3 w-px bg-white/10 hidden sm:inline-block" />
                    <span className="hidden sm:inline text-[11px] tabular-nums text-neutral-400">
                      {usage!.totalTokensUsed >= 1000
                        ? `${(usage!.totalTokensUsed / 1000).toFixed(1)}k tok`
                        : `${usage!.totalTokensUsed} tok`}
                    </span>
                  </>
                )}
              </div>

              {auth.githubConnected ? (
                <button
                  type="button"
                  onClick={() => setShowConnectModal(true)}
                  title={`GitHub connected as @${auth.githubUser} — click to manage`}
                  className="h-9 inline-flex items-center gap-2 px-3 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.07] text-xs font-medium text-emerald-200 hover:border-emerald-500/40 hover:bg-emerald-500/[0.12] transition"
                >
                  <Github className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline max-w-[96px] truncate">
                    @{auth.githubUser}
                  </span>
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                </button>
              ) : (
                <a
                  href={apiUrl("/api/auth/github?returnTo=/dashboard")}
                  title="Connect your GitHub account"
                  className="h-9 inline-flex items-center gap-2 px-3 rounded-lg border border-white/12 bg-white/[0.04] text-xs font-medium text-neutral-200 hover:border-white/25 hover:bg-white/[0.08] hover:text-white transition"
                >
                  <Github className="w-3.5 h-3.5 text-neutral-300" />
                  <span className="hidden sm:inline">GitHub</span>
                </a>
              )}

              {/* Account Dropdown */}
              <div ref={accountMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() => setShowAccountMenu((v) => !v)}
                  aria-expanded={showAccountMenu}
                  aria-haspopup="menu"
                  className="h-9 inline-flex items-center gap-2 pl-1.5 pr-2.5 rounded-lg border border-white/12 bg-white/[0.04] hover:bg-white/[0.08] hover:border-white/25 text-xs text-[#F5F3EF] transition"
                >
                  <span className="w-6 h-6 rounded-md bg-gradient-to-br from-[#FF9900] to-[#EA580C] text-white text-[11px] font-semibold flex items-center justify-center shadow-sm">
                    {userInitial}
                  </span>
                  <span className="hidden sm:inline max-w-[110px] truncate font-medium">
                    {firstName}
                  </span>
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-neutral-400 transition-transform ${
                      showAccountMenu ? "rotate-180" : ""
                    }`}
                  />
                </button>

                {showAccountMenu && (
                  <div
                    role="menu"
                    className="absolute right-0 mt-2 w-64 rounded-2xl border border-white/15 bg-[#0F1115]/95 backdrop-blur-xl shadow-[0_20px_60px_rgba(0,0,0,0.75)] p-2 text-xs z-40"
                  >
                    <div className="px-2.5 py-2 border-b border-white/[0.08]">
                      <div className="font-semibold text-[#F5F3EF] truncate">
                        {auth.user?.name || firstName}
                      </div>
                      {auth.user?.email && (
                        <div className="text-[11px] text-neutral-400 truncate mt-0.5">
                          {auth.user.email}
                        </div>
                      )}
                    </div>

                    <div className="pt-1.5 space-y-0.5">
                      {auth.isAdmin && (
                        <Link
                          href="/session"
                          role="menuitem"
                          onClick={() => setShowAccountMenu(false)}
                          className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-neutral-300 hover:text-[#FFC900] hover:bg-white/[0.06] transition"
                        >
                          <Terminal className="w-3.5 h-3.5 text-[#FFC900]" />
                          <span>Session Inspector</span>
                        </Link>
                      )}

                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowAccountMenu(false);
                          void handleLogout();
                        }}
                        className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-rose-300 hover:text-rose-200 hover:bg-rose-500/10 transition"
                      >
                        <LogOut className="w-3.5 h-3.5" />
                        <span>Sign out</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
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
                  ref={heroPromptRef}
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
                      if (!creating) void submitHeroPrompt();
                    }
                  }}
                  placeholder="Describe your Next.js 16 + Prisma + Supabase app — e.g. SaaS invoicing portal with RBAC roles, S3 receipts, and Stripe billing..."
                  className="w-full bg-transparent text-base text-[#F5F3EF] placeholder:text-neutral-400 resize-none focus:outline-none leading-relaxed"
                />

                {/* Optional attachment summary pills */}
                {(assets.length > 0 || optionalName.trim()) && (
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
                            <Sparkles className="w-3.5 h-3.5 text-[#FFC900]" />
                            <span>Set Optional Site Name</span>
                          </button>
                          <hr className="border-[#1B1E24] my-1" />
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
          </div>
        </section>
      </div>

      {/* Sleek Dark Projects Grid */}
      <main id="your-projects" className="flex-1 bg-[#08090B] px-6 py-10 scroll-mt-16">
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

          {listError && (
            <p
              role="alert"
              className="text-xs text-rose-300 bg-rose-950/70 border border-rose-500/30 rounded-lg px-3 py-2"
            >
              {listError}
            </p>
          )}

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
                              {formatRelativeTime(proj.updatedAt ?? proj.createdAt ?? "")} ·{" "}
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

      {/* Native Connect GitHub Dialog */}
      <dialog
        ref={connectDialogRef}
        aria-labelledby="connect-accounts-title"
        onCancel={() => setShowConnectModal(false)}
      >
        <div className="w-[min(92vw,28rem)] rounded-2xl border border-[#1B1E24] bg-[#0F1115] p-6 space-y-5 shadow-2xl">
          <div className="flex items-center justify-between">
            <h1 id="connect-accounts-title" className="text-base font-semibold text-[#F5F3EF]">
              GitHub Account
            </h1>
            <button
              type="button"
              onClick={() => setShowConnectModal(false)}
              aria-label="Close GitHub modal"
              className="text-neutral-500 hover:text-[#F5F3EF] p-1"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <p className="text-xs text-neutral-400 leading-relaxed">
            nextai pushes generated repositories directly to <strong className="text-[#F5F3EF]">your</strong>{" "}
            GitHub account. Database &amp; Supabase credentials are configured per project inside each
            workspace.
          </p>

          <div className="space-y-3">
            <a
              href={apiUrl("/api/auth/github?returnTo=/dashboard")}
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
          </div>
        </div>
      </dialog>

      {/* Native Optional Site Name Dialog */}
      <dialog
        ref={preConfigDialogRef}
        aria-labelledby="preconfig-title"
        onCancel={() => setShowPreConfigModal(false)}
      >
        <div className="w-[min(92vw,34rem)] rounded-2xl border border-[#1B1E24] bg-[#0F1115] p-6 space-y-5 shadow-2xl">
          <div className="flex items-center justify-between">
            <h1 id="preconfig-title" className="text-base font-semibold text-[#F5F3EF]">
              Optional Project Settings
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

            <div className="rounded-xl border border-[#1B1E24] bg-[#08090B] p-3 text-neutral-400 leading-relaxed">
              App environment variables (API keys, webhook secrets, public URLs, numeric or
              boolean flags) are automatically declared with their types after AI planning so you
              only fill in what your app actually needs.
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
