"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Github,
  Layers,
  LogOut,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { BrandLogo, CreditsCoinIcon } from "@/components/BrandLogo";
import { BuilderPromptComposer } from "@/components/BuilderPromptComposer";
import { apiFetch, apiUrl, fetchAuthStatus, type AuthStatus } from "@/lib/api";
import { consumeDraftBuilderPrompt } from "@/lib/builder-templates";
import { useModalDialog } from "@/lib/hooks";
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
    const isDark =
      design.themeMode === "dark" ||
      bg.toLowerCase().startsWith("#0") ||
      bg.toLowerCase().startsWith("#1");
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
  return { bg: "#11141C", surface: "#181C26", accent: "#FFC900", dark: true };
}

function getStatusBadge(status: string): { label: string; tone: string } | null {
  switch (status) {
    case "DEPLOYED":
      return {
        label: "Published",
        tone: "bg-black/80 text-white border-white/15",
      };
    case "READY":
      return {
        label: "Live Preview",
        tone: "bg-emerald-950/90 text-emerald-300 border-emerald-500/35",
      };
    case "AWAITING_DB_SETUP":
      return {
        label: "Setup Needed",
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
        label: "Needs Attention",
        tone: "bg-rose-950/90 text-rose-300 border-rose-500/35",
      };
    default:
      return {
        label: "Building",
        tone: "bg-black/75 text-[#FFC900] border-[#FFC900]/30",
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
  const [creating, setCreating] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  // Synchronous guard: Enter and the submit button can both fire before `creating` re-renders (W11).
  const creatingRef = useRef(false);

  // Popovers & native dialogs
  const [showAccountMenu, setShowAccountMenu] = useState(false);
  const [showConnectModal, setShowConnectModal] = useState(false);

  // Project list filters
  const [searchQuery, setSearchQuery] = useState("");
  const [filterTab, setFilterTab] = useState<"all" | "published" | "active">("all");

  const connectDialogRef = useRef<HTMLDialogElement>(null);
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
    const draft = consumeDraftBuilderPrompt();
    if (draft) {
      setPrompt(draft.prompt);
      setRequirePlanApproval(draft.requirePlanApproval);
    }
  }, []);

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

  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      const target = e.target as Node;
      if (showAccountMenu && accountMenuRef.current && !accountMenuRef.current.contains(target)) {
        setShowAccountMenu(false);
      }
    }
    function handleEsc(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setShowAccountMenu(false);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [showAccountMenu]);

  async function handleLogout() {
    await apiFetch("/api/auth/logout", { method: "POST" });
    router.replace("/");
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
          prompt: trimmedPrompt,
          requirePlanApproval,
          requireDbSetup: true,
          githubVisibility: "private",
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
      {/* Ambient Studio Hero + Top Navigation */}
      <div className="relative border-b border-[#1B1E24]">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden"
          style={{
            background:
              "radial-gradient(ellipse 68% 58% at 18% 36%, rgba(37, 99, 235, 0.45), transparent 65%), radial-gradient(ellipse 65% 55% at 84% 38%, rgba(255, 201, 0, 0.14), transparent 64%), radial-gradient(ellipse 80% 62% at 50% 96%, rgba(236, 72, 153, 0.36), transparent 66%), linear-gradient(180deg, #08090B 0%, rgba(12, 14, 22, 0.72) 55%, #08090B 100%)",
          }}
        />

        {/* Header Bar */}
        <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#08090B]/70 backdrop-blur-xl">
          <div
            aria-hidden="true"
            className="h-px w-full bg-gradient-to-r from-transparent via-[#FFC900]/45 to-transparent"
          />
          <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between gap-6">
            <div className="flex items-center gap-4 min-w-0">
              <Link
                href="/dashboard"
                className="flex items-center shrink-0 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFC900]/60 transition hover:opacity-90"
              >
                <BrandLogo size="sm" />
              </Link>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              {auth.isAdmin && (
                <Link
                  href="/session"
                  title="Inspect sessions, latency & traces"
                  className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg border border-white/10 bg-white/[0.04] text-xs font-medium text-neutral-300 hover:border-[#FFC900]/50 hover:text-[#FFC900] transition"
                >
                  <Terminal className="w-3.5 h-3.5 text-[#FFC900]" />
                  <span className="hidden sm:inline">Sessions</span>
                </Link>
              )}

              <div
                title={`${(usage?.totalCreditsUsed ?? 0).toFixed(2)} credits used (${(usage?.totalTokensUsed ?? 0).toLocaleString()} tokens across all runs)`}
                className="h-9 inline-flex items-center gap-2 px-2.5 rounded-lg bg-white/[0.03] border border-white/[0.07] text-xs"
              >
                <CreditsCoinIcon size={16} />
                <span className="tabular-nums font-semibold text-[#F5F3EF]">
                  {(usage?.totalCreditsUsed ?? 0).toFixed(2)}
                </span>
                <span className="text-[11px] text-neutral-400 hidden sm:inline">credits</span>
              </div>

              {auth.githubConnected ? (
                <button
                  type="button"
                  onClick={() => setShowConnectModal(true)}
                  title={`Connected as @${auth.githubUser} — click to manage`}
                  className="h-9 inline-flex items-center gap-2 px-3 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.07] text-xs font-medium text-emerald-200 hover:border-emerald-500/40 hover:bg-emerald-500/[0.12] transition"
                >
                  <Github className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline max-w-[96px] truncate">
                    @{auth.githubUser}
                  </span>
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowConnectModal(true)}
                  className="h-9 inline-flex items-center gap-2 px-3 rounded-lg border border-white/12 bg-white/[0.04] text-xs font-medium text-neutral-200 hover:border-white/25 hover:bg-white/[0.08] hover:text-white transition"
                >
                  <Github className="w-3.5 h-3.5 text-neutral-300" />
                  <span className="hidden sm:inline">Connect Code Sync</span>
                </button>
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
        <section className="relative z-10 px-6 pt-12 pb-14 sm:pt-16 sm:pb-18">
          <div className="max-w-4xl mx-auto text-center space-y-6">
            <div className="space-y-2.5">
              <h1 className="text-3xl sm:text-5xl font-semibold tracking-tight text-white drop-shadow-sm">
                What will you build today, {firstName}?
              </h1>
              <p className="text-sm sm:text-base text-neutral-300 max-w-xl mx-auto">
                Describe your full-stack app — pages, user accounts, database, and design — and watch it come alive.
              </p>
            </div>

            <BuilderPromptComposer
              value={prompt}
              onChange={(next) => {
                setPrompt(next);
                if (composerError) setComposerError(null);
              }}
              onSubmit={() => void submitHeroPrompt()}
              requirePlanApproval={requirePlanApproval}
              onTogglePlanApproval={setRequirePlanApproval}
              submitting={creating}
              error={composerError}
              submitLabel="Create app"
            />
          </div>
        </section>
      </div>

      {/* Projects Workspace */}
      <main id="your-projects" className="flex-1 bg-[#08090B] px-6 py-10 scroll-mt-16">
        {/* Section 1: Recent Projects */}
        <section className="max-w-6xl mx-auto space-y-6">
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
                  id="search-projects"
                  name="search"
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
              <Layers className="w-8 h-8 text-neutral-600 mx-auto" />
              <p className="text-sm font-medium text-[#F5F3EF]">
                {projects.length === 0
                  ? "No projects yet — describe an app above or pick a starter category"
                  : "No matching projects found"}
              </p>
              <p className="text-xs text-neutral-400 max-w-md mx-auto leading-relaxed">
                Each app opens inside your workspace where you can review the plan, configure accounts &amp; database, preview live changes, and publish when ready.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {filteredProjects.map((proj) => {
                const theme = getThumbnailTheme(proj.design);
                const badge = getStatusBadge(proj.status);
                const isReady = proj.status === "DEPLOYED" || proj.status === "READY";

                return (
                  <article key={proj.id} className="group relative flex flex-col">
                    <Link
                      href={`/workspace/${proj.id}`}
                      className="block rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FFC900]"
                    >
                      {/* Clean Cohesive 16:10 Mini-Browser Preview */}
                      <div
                        className="relative aspect-[16/10] rounded-xl overflow-hidden border border-[#1B1E24] group-hover:border-[#FFC900]/45 transition shadow-sm flex flex-col"
                        style={{ backgroundColor: theme.bg }}
                      >
                        {/* Window Chrome */}
                        <div
                          className={`px-3 py-2 border-b flex items-center justify-between ${
                            theme.dark
                              ? "border-white/[0.07] bg-black/25"
                              : "border-black/[0.07] bg-black/[0.03]"
                          }`}
                        >
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`w-2 h-2 rounded-full ${
                                theme.dark ? "bg-white/20" : "bg-black/15"
                              }`}
                            />
                            <span
                              className={`w-2 h-2 rounded-full ${
                                theme.dark ? "bg-white/20" : "bg-black/15"
                              }`}
                            />
                            <span
                              className={`w-2 h-2 rounded-full ${
                                theme.dark ? "bg-white/20" : "bg-black/15"
                              }`}
                            />
                          </div>
                          <span
                            className="h-1.5 w-8 rounded-full opacity-80"
                            style={{ backgroundColor: theme.accent }}
                          />
                        </div>

                        {/* Abstract App Layout Mockup (clean, no duplicate prompt/title noise) */}
                        <div className="flex-1 p-3.5 grid grid-cols-12 gap-2.5 items-stretch">
                          <div
                            className="col-span-4 rounded-lg border p-2 flex flex-col justify-between"
                            style={{
                              backgroundColor: theme.surface,
                              borderColor: theme.dark
                                ? "rgba(255,255,255,0.08)"
                                : "rgba(0,0,0,0.08)",
                            }}
                          >
                            <div className="space-y-1.5">
                              <span
                                className="block h-1.5 w-8 rounded-full"
                                style={{ backgroundColor: theme.accent }}
                              />
                              <span
                                className={`block h-1.5 w-10 rounded-full ${
                                  theme.dark ? "bg-white/15" : "bg-black/10"
                                }`}
                              />
                              <span
                                className={`block h-1.5 w-7 rounded-full ${
                                  theme.dark ? "bg-white/10" : "bg-black/10"
                                }`}
                              />
                            </div>
                            <span
                              className={`block h-3 w-full rounded ${
                                theme.dark ? "bg-white/[0.06]" : "bg-black/[0.05]"
                              }`}
                            />
                          </div>

                          <div className="col-span-8 flex flex-col gap-2">
                            <div
                              className="flex-1 rounded-lg border p-2.5 flex items-center justify-between"
                              style={{
                                backgroundColor: theme.surface,
                                borderColor: theme.dark
                                  ? "rgba(255,255,255,0.08)"
                                  : "rgba(0,0,0,0.08)",
                              }}
                            >
                              <div className="space-y-1.5 w-2/3">
                                <span
                                  className={`block h-2 w-4/5 rounded-full ${
                                    theme.dark ? "bg-white/25" : "bg-black/20"
                                  }`}
                                />
                                <span
                                  className={`block h-1.5 w-3/5 rounded-full ${
                                    theme.dark ? "bg-white/12" : "bg-black/10"
                                  }`}
                                />
                              </div>
                              <span
                                className={`w-6 h-6 rounded-md shrink-0 ${
                                  isReady ? "opacity-90" : "opacity-45"
                                }`}
                                style={{ backgroundColor: theme.accent }}
                              />
                            </div>
                            <div className="grid grid-cols-2 gap-2 h-8">
                              <div
                                className="rounded-md border"
                                style={{
                                  backgroundColor: theme.surface,
                                  borderColor: theme.dark
                                    ? "rgba(255,255,255,0.08)"
                                    : "rgba(0,0,0,0.08)",
                                }}
                              />
                              <div
                                className="rounded-md border"
                                style={{
                                  backgroundColor: theme.surface,
                                  borderColor: theme.dark
                                    ? "rgba(255,255,255,0.08)"
                                    : "rgba(0,0,0,0.08)",
                                }}
                              />
                            </div>
                          </div>
                        </div>

                        {badge && (
                          <span
                            className={`absolute bottom-2.5 left-2.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full border backdrop-blur-sm ${badge.tone}`}
                          >
                            {badge.label}
                          </span>
                        )}
                      </div>

                      {/* Clean Single-Row Footer */}
                      <div className="mt-3 flex items-center justify-between gap-2.5 pr-8">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span className="w-8 h-8 rounded-full bg-gradient-to-br from-[#FF9900] to-[#EA580C] text-white text-xs font-semibold flex items-center justify-center shrink-0">
                            {userInitial}
                          </span>
                          <div className="min-w-0">
                            <h3 className="text-sm font-medium text-[#F5F3EF] truncate group-hover:text-[#FFC900] transition">
                              {proj.name}
                            </h3>
                            <p className="text-xs text-neutral-500 truncate">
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
                      className="absolute bottom-2.5 right-1 z-10 p-1.5 rounded-md text-neutral-500 hover:text-rose-400 hover:bg-rose-950/40 transition disabled:opacity-40"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>

                    {/* Sibling Quick External Link (outside <Link> for valid HTML) */}
                    {proj.repoUrl && (
                      <a
                        href={proj.repoUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Open connected repository"
                        aria-label={`Open ${proj.name} repository`}
                        className="absolute top-1.5 right-2 z-10 px-2 py-0.5 rounded-md bg-black/75 border border-white/15 text-[10px] text-neutral-200 hover:text-white hover:border-white/35 inline-flex items-center gap-1 opacity-85 group-hover:opacity-100 transition"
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
        </section>
      </main>

      {/* Native Account Connection Dialog */}
      <dialog
        ref={connectDialogRef}
        aria-labelledby="connect-accounts-title"
        onCancel={() => setShowConnectModal(false)}
      >
        <div className="w-[min(92vw,28rem)] rounded-2xl border border-[#1B1E24] bg-[#0F1115] p-6 space-y-5 shadow-2xl">
          <div className="flex items-center justify-between">
            <h1 id="connect-accounts-title" className="text-base font-semibold text-[#F5F3EF]">
              Code Sync Account
            </h1>
            <button
              type="button"
              onClick={() => setShowConnectModal(false)}
              aria-label="Close modal"
              className="text-neutral-500 hover:text-[#F5F3EF] p-1"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <p className="text-xs text-neutral-400 leading-relaxed">
            Sync generated projects directly to <strong className="text-[#F5F3EF]">your</strong>{" "}
            connected code repository. Database and app settings are managed inside each project workspace.
          </p>

          <div className="space-y-3">
            <a
              href={apiUrl("/api/auth/github?returnTo=/dashboard")}
              className="w-full flex items-center justify-between px-4 py-3 rounded-xl border border-[#1B1E24] bg-[#08090B] hover:border-neutral-600 transition"
            >
              <span className="flex items-center gap-2.5 text-sm font-medium text-[#F5F3EF]">
                <Github className="w-4 h-4" />
                {auth.githubConnected ? `Connected (@${auth.githubUser})` : "Connect Repository"}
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
    </div>
  );
}
