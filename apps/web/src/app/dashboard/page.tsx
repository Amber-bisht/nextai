"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Database,
  ExternalLink,
  FolderGit2,
  Github,
  ImagePlus,
  KeyRound,
  LogOut,
  Palette,
  Plus,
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

interface SupabaseProject {
  id: string;
  name: string;
  region: string;
}

interface SupabaseOrg {
  id: string;
  name: string;
}

interface ProjectRecord {
  id: string;
  name: string;
  prompt: string;
  runId: string;
  supabaseProjectName?: string;
  githubRepoName?: string;
  repoUrl?: string;
  vercelDeployUrl?: string;
  status: string;
  createdAt: string;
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

const PALETTE_PRESETS = [
  { id: "modern-slate", label: "Modern Slate", swatches: ["#FFFFFF", "#0F172A", "#2563EB"] },
  { id: "midnight-amber", label: "Midnight Amber", swatches: ["#08090B", "#0F1115", "#FFC900"] },
  { id: "ocean-blue", label: "Ocean Blue", swatches: ["#F8FBFF", "#0284C7", "#0EA5E9"] },
  { id: "emerald-forest", label: "Emerald", swatches: ["#F9FCFA", "#059669", "#10B981"] },
  { id: "rose-editorial", label: "Rose Editorial", swatches: ["#FFF9FA", "#E11D48", "#FB7185"] },
  { id: "custom", label: "Custom", swatches: ["#111827", "#6366F1", "#EC4899"] },
] as const;

export default function DashboardPage() {
  const router = useRouter();
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [supaProjects, setSupaProjects] = useState<SupabaseProject[]>([]);
  const [supaOrgs, setSupaOrgs] = useState<SupabaseOrg[]>([]);

  const [showConnectModal, setShowConnectModal] = useState(false);
  const [showCreateModal, setShowCreateModal] = useState(false);

  // Create project form
  const [projName, setProjName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [themeMode, setThemeMode] = useState<"system" | "light" | "dark">("system");
  const [palettePreset, setPalettePreset] =
    useState<(typeof PALETTE_PRESETS)[number]["id"]>("modern-slate");
  const [styleMood, setStyleMood] = useState<
    "minimal" | "saas" | "editorial" | "playful" | "brutalist"
  >("minimal");
  const [primaryColor, setPrimaryColor] = useState("#0F172A");
  const [accentColor, setAccentColor] = useState("#2563EB");
  const [backgroundColor, setBackgroundColor] = useState("#FFFFFF");

  const [showEnvSection, setShowEnvSection] = useState(false);
  const [envEntries, setEnvEntries] = useState<EnvEntry[]>([]);
  const [assets, setAssets] = useState<AssetUpload[]>([]);

  const [supaMode, setSupaMode] = useState<"existing" | "new" | "none">("existing");
  const [selectedSupaId, setSelectedSupaId] = useState("");
  const [newSupaName, setNewSupaName] = useState("");
  const [selectedOrgId, setSelectedOrgId] = useState("");
  const [supabaseDbPassword, setSupabaseDbPassword] = useState("");
  const [customDbUrlMode, setCustomDbUrlMode] = useState(false);
  const [customDatabaseUrl, setCustomDatabaseUrl] = useState("");
  const [customDirectUrl, setCustomDirectUrl] = useState("");
  const [githubRepoName, setGithubRepoName] = useState("");
  const [githubVisibility, setGithubVisibility] = useState<"public" | "private">("public");
  const [requirePlanApproval, setRequirePlanApproval] = useState(true);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    fetch(`${API_URL}/api/auth/status`, { credentials: "include" })
      .then((r) => r.json())
      .then((data: AuthStatus) => {
        if (!data.authenticated) {
          router.replace("/");
          return;
        }
        setAuth(data);
        const dismissed = sessionStorage.getItem("connect_modal_dismissed") === "1";
        if ((!data.githubConnected || !data.supabaseConnected) && !dismissed) {
          setShowConnectModal(true);
        }

        fetch(`${API_URL}/api/projects`, { credentials: "include" })
          .then((r) => r.json())
          .then((res: { projects?: ProjectRecord[] }) => setProjects(res.projects ?? []))
          .catch(() => {});

        if (data.supabaseConnected) {
          fetch(`${API_URL}/api/supabase/projects`, { credentials: "include" })
            .then((r) => r.json())
            .then((res: { projects?: SupabaseProject[] }) => {
              const list = res.projects ?? [];
              setSupaProjects(list);
              if (list[0]) setSelectedSupaId(list[0].id);
              else setSupaMode("new");
            })
            .catch(() => {});

          fetch(`${API_URL}/api/supabase/orgs`, { credentials: "include" })
            .then((r) => r.json())
            .then((res: { orgs?: SupabaseOrg[] }) => {
              const list = res.orgs ?? [];
              setSupaOrgs(list);
              if (list[0]) setSelectedOrgId(list[0].id);
            })
            .catch(() => {});
        } else {
          setSupaMode("none");
        }
      })
      .catch(() => router.replace("/"));
  }, [router]);

  async function handleLogout() {
    await fetch(`${API_URL}/api/auth/logout`, { method: "POST", credentials: "include" });
    router.replace("/");
  }

  function addEnvPreset(keys: string[]) {
    setShowEnvSection(true);
    setEnvEntries((prev) => {
      const existing = new Set(prev.map((e) => e.key));
      const added = keys
        .filter((k) => !existing.has(k))
        .map((k) => ({ key: k, value: "" }));
      return [...prev, ...added];
    });
  }

  function handleAssetFiles(filesList: FileList | null) {
    if (!filesList) return;
    Array.from(filesList)
      .slice(0, 5 - assets.length)
      .forEach((file) => {
        if (file.size > 1_500_000) {
          setFormError(`Asset "${file.name}" exceeds 1.5MB limit.`);
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result ?? "");
          const base64 = result.includes(",") ? result.split(",")[1] ?? "" : result;
          if (base64) {
            setAssets((prev) => [
              ...prev.slice(0, 4),
              { filename: file.name, base64, mimeType: file.type || "application/octet-stream" },
            ]);
          }
        };
        reader.readAsDataURL(file);
      });
  }

  async function handleCreateProject(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    if (!projName.trim() || !prompt.trim()) return;
    setCreating(true);

    try {
      let finalSupaId: string | undefined;
      let finalSupaName: string | undefined;

      if (auth?.supabaseConnected && supaMode === "existing" && selectedSupaId) {
        finalSupaId = selectedSupaId;
        finalSupaName = supaProjects.find((p) => p.id === selectedSupaId)?.name;
      } else if (auth?.supabaseConnected && supaMode === "new" && newSupaName.trim() && selectedOrgId) {
        const effectiveNewPass =
          supabaseDbPassword.trim() ||
          `Nb${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}A1!`;
        if (!supabaseDbPassword.trim()) {
          setSupabaseDbPassword(effectiveNewPass);
        }
        const supaRes = await fetch(`${API_URL}/api/supabase/projects`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: newSupaName.trim(),
            organization_id: selectedOrgId,
            db_pass: effectiveNewPass,
          }),
        });
        const supaJson = (await supaRes.json()) as { project?: SupabaseProject; error?: string };
        if (!supaRes.ok || !supaJson.project) {
          setFormError(supaJson.error ?? "Failed to create Supabase project");
          return;
        }
        finalSupaId = supaJson.project.id;
        finalSupaName = supaJson.project.name;
      }

      const envVars: Record<string, string> = {};
      for (const item of envEntries) {
        const k = item.key.trim().toUpperCase();
        const v = item.value.trim();
        if (k && v) envVars[k] = v;
      }
      if (customDbUrlMode && customDatabaseUrl.trim()) {
        envVars.DATABASE_URL = customDatabaseUrl.trim();
        envVars.DIRECT_URL = customDirectUrl.trim() || customDatabaseUrl.trim();
      }

      const designPayload = {
        themeMode,
        palettePreset,
        styleMood,
        ...(palettePreset === "custom"
          ? { primaryColor, accentColor, backgroundColor }
          : {}),
      };

      const res = await fetch(`${API_URL}/api/projects`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: projName.trim(),
          prompt: prompt.trim(),
          design: designPayload,
          envVars: Object.keys(envVars).length > 0 ? envVars : undefined,
          assets: assets.length > 0 ? assets : undefined,
          supabaseProjectId: finalSupaId,
          supabaseProjectName: finalSupaName,
          supabaseDbPassword:
            !customDbUrlMode && supabaseDbPassword.trim()
              ? supabaseDbPassword.trim()
              : undefined,
          requirePlanApproval,
          githubRepoName: githubRepoName.trim() || undefined,
          githubVisibility,
        }),
      });
      const data = (await res.json()) as { project?: ProjectRecord; error?: unknown };
      if (!res.ok || !data.project) {
        setFormError(
          typeof data.error === "string" ? data.error : "Failed to create project. Check inputs.",
        );
        return;
      }

      router.push(`/workspace/${data.project.id}`);
    } finally {
      setCreating(false);
    }
  }

  if (!auth) {
    return (
      <div className="min-h-screen bg-[#08090B] text-[#F5F3EF] flex items-center justify-center text-xs text-neutral-400">
        Loading studio...
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#08090B] text-[#F5F3EF]">
      {/* Header */}
      <header className="border-b border-[#1B1E24] px-6 py-4">
        <div className="max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Terminal className="w-5 h-5 text-[#FFC900]" />
            <span className="font-semibold tracking-tight text-[#F5F3EF]">next-amber</span>
            <span className="text-xs text-neutral-500">/ Dashboard</span>
          </div>

          <div className="flex items-center gap-2.5">
            <button
              onClick={() => setShowConnectModal(true)}
              className="text-xs flex items-center gap-2 px-3 py-1.5 rounded-lg border border-[#1B1E24] bg-[#0F1115] hover:border-neutral-700 transition"
            >
              <Github className="w-3.5 h-3.5" />
              {auth.githubConnected ? `@${auth.githubUser}` : "Connect GitHub"}
              <span className="text-neutral-600">·</span>
              <Database className="w-3.5 h-3.5" />
              {auth.supabaseConnected ? "Supabase OK" : "Connect Supabase"}
            </button>

            <button
              onClick={handleLogout}
              title="Sign out"
              className="p-2 rounded-lg border border-[#1B1E24] text-neutral-400 hover:text-[#F5F3EF]"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </header>

      {/* Main */}
      <main className="max-w-6xl mx-auto px-6 py-10 space-y-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold text-[#F5F3EF]">Your Projects</h1>
            <p className="text-xs text-neutral-400 mt-1">
              Signed in as {auth.user?.email}
            </p>
          </div>

          <button
            onClick={() => setShowCreateModal(true)}
            className="inline-flex items-center gap-2 bg-[#FFC900] text-[#08090B] font-semibold text-xs px-4 py-2.5 rounded-lg hover:brightness-105 transition"
          >
            <Plus className="w-4 h-4" /> New Project
          </button>
        </div>

        {/* Project Grid */}
        {projects.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[#1B1E24] bg-[#0F1115]/60 p-12 text-center space-y-3">
            <p className="text-sm text-[#F5F3EF] font-medium">No projects yet</p>
            <p className="text-xs text-neutral-400 max-w-md mx-auto">
              Create your first Next.js 16 + Supabase app. Configure theme, palette,
              optional secrets (S3/Stripe), and preview live before deploying.
            </p>
            <button
              onClick={() => setShowCreateModal(true)}
              className="inline-flex items-center gap-2 bg-[#FFC900] text-[#08090B] font-semibold text-xs px-4 py-2 rounded-lg mt-2"
            >
              <Plus className="w-3.5 h-3.5" /> Create Project
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {projects.map((p) => (
              <Link
                key={p.id}
                href={`/workspace/${p.id}`}
                className="group rounded-xl border border-[#1B1E24] bg-[#0F1115] p-5 flex flex-col justify-between gap-4 hover:border-[#FFC900]/50 transition"
              >
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="font-medium text-sm text-[#F5F3EF] truncate">{p.name}</h2>
                    <span className="text-[10px] px-2 py-0.5 rounded border border-[#1B1E24] bg-[#08090B] text-neutral-300">
                      {p.status}
                    </span>
                  </div>
                  <p className="text-xs text-neutral-400 line-clamp-2">{p.prompt}</p>
                </div>

                <div className="flex items-center justify-between text-[11px] text-neutral-500 pt-2 border-t border-[#1B1E24]">
                  <span className="flex items-center gap-1 truncate">
                    <Database className="w-3 h-3" />
                    {p.supabaseProjectName ?? "No DB"}
                  </span>
                  <span className="flex items-center gap-1 truncate">
                    <FolderGit2 className="w-3 h-3" />
                    {p.githubRepoName ?? "Not pushed"}
                  </span>
                </div>
              </Link>
            ))}
          </div>
        )}
      </main>

      {/* Connect GitHub & Supabase Modal */}
      {showConnectModal && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl border border-[#1B1E24] bg-[#0F1115] p-6 space-y-5">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-[#F5F3EF]">
                Connect Your Accounts
              </h2>
              <button
                onClick={() => setShowConnectModal(false)}
                className="text-neutral-500 hover:text-[#F5F3EF]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-neutral-400 leading-relaxed">
              next-amber deploys to <strong className="text-[#F5F3EF]">your</strong> GitHub
              and provisions Postgres inside <strong className="text-[#F5F3EF]">your</strong>{" "}
              Supabase account. Tokens stay encrypted on the server.
            </p>

            <div className="space-y-3">
              <a
                href={`${API_URL}/api/auth/github`}
                className="w-full flex items-center justify-between px-4 py-3 rounded-lg border border-[#1B1E24] bg-[#08090B] hover:border-neutral-600 transition"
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
                href={`${API_URL}/api/auth/supabase`}
                className="w-full flex items-center justify-between px-4 py-3 rounded-lg border border-[#1B1E24] bg-[#08090B] hover:border-neutral-600 transition"
              >
                <span className="flex items-center gap-2.5 text-sm font-medium text-[#F5F3EF]">
                  <Database className="w-4 h-4" />
                  {auth.supabaseConnected ? "Supabase Connected" : "Connect Supabase"}
                </span>
                {auth.supabaseConnected ? (
                  <CheckCircle2 className="w-4 h-4 text-[#FFC900]" />
                ) : (
                  <ExternalLink className="w-3.5 h-3.5 text-neutral-400" />
                )}
              </a>
            </div>

            <button
              onClick={() => {
                sessionStorage.setItem("connect_modal_dismissed", "1");
                setShowConnectModal(false);
              }}
              className="w-full text-xs text-neutral-400 hover:text-[#F5F3EF] py-2"
            >
              {auth.githubConnected && auth.supabaseConnected
                ? "Done"
                : "Skip for now (create projects without connecting)"}
            </button>
          </div>
        </div>
      )}

      {/* Create New Project Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <form
            onSubmit={handleCreateProject}
            className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-xl border border-[#1B1E24] bg-[#0F1115] p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-[#F5F3EF]">Create New Project</h2>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="text-neutral-500 hover:text-[#F5F3EF]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {formError && (
              <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                {formError}
              </div>
            )}

            <div className="space-y-1.5">
              <label className="text-xs text-neutral-400">Project Name</label>
              <input
                required
                value={projName}
                onChange={(e) => setProjName(e.target.value)}
                placeholder="saas-feedback-board"
                className="w-full rounded-lg bg-[#08090B] border border-[#1B1E24] px-3 py-2 text-sm text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs text-neutral-400">What should the harness build?</label>
              <textarea
                required
                rows={3}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Build a Next.js 16 feedback board with Supabase auth, upvoting, and category filters..."
                className="w-full rounded-lg bg-[#08090B] border border-[#1B1E24] px-3 py-2 text-sm text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
              />
            </div>

            {/* Theme & Color Palette */}
            <div className="space-y-3 rounded-lg border border-[#1B1E24] bg-[#08090B] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-[#F5F3EF] flex items-center gap-1.5">
                  <Palette className="w-3.5 h-3.5 text-[#FFC900]" /> Theme &amp; Color Palette
                </span>
                <div className="flex items-center gap-1.5">
                  {(["system", "light", "dark"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setThemeMode(m)}
                      className={`text-[11px] px-2 py-0.5 rounded capitalize ${
                        themeMode === m
                          ? "bg-[#FFC900] text-[#08090B] font-medium"
                          : "text-neutral-400 hover:text-[#F5F3EF]"
                      }`}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {PALETTE_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => setPalettePreset(preset.id)}
                    className={`flex items-center justify-between px-2.5 py-2 rounded-lg border text-left text-xs transition ${
                      palettePreset === preset.id
                        ? "border-[#FFC900] bg-[#FFC900]/10 text-[#F5F3EF]"
                        : "border-[#1B1E24] bg-[#0F1115] text-neutral-400 hover:border-neutral-700"
                    }`}
                  >
                    <span className="truncate">{preset.label}</span>
                    <span className="flex items-center gap-1 shrink-0">
                      {preset.swatches.map((hex, idx) => (
                        <span
                          key={idx}
                          className="w-2.5 h-2.5 rounded-full border border-white/15"
                          style={{ backgroundColor: hex }}
                        />
                      ))}
                    </span>
                  </button>
                ))}
              </div>

              {palettePreset === "custom" && (
                <div className="grid grid-cols-3 gap-2 pt-1">
                  <label className="text-[11px] text-neutral-400 space-y-1">
                    <span>Background</span>
                    <div className="flex items-center gap-1.5 rounded bg-[#0F1115] border border-[#1B1E24] px-2 py-1">
                      <input
                        type="color"
                        value={backgroundColor}
                        onChange={(e) => setBackgroundColor(e.target.value)}
                        className="w-5 h-5 bg-transparent cursor-pointer"
                      />
                      <span className="font-mono text-[11px]">{backgroundColor}</span>
                    </div>
                  </label>
                  <label className="text-[11px] text-neutral-400 space-y-1">
                    <span>Primary</span>
                    <div className="flex items-center gap-1.5 rounded bg-[#0F1115] border border-[#1B1E24] px-2 py-1">
                      <input
                        type="color"
                        value={primaryColor}
                        onChange={(e) => setPrimaryColor(e.target.value)}
                        className="w-5 h-5 bg-transparent cursor-pointer"
                      />
                      <span className="font-mono text-[11px]">{primaryColor}</span>
                    </div>
                  </label>
                  <label className="text-[11px] text-neutral-400 space-y-1">
                    <span>Accent</span>
                    <div className="flex items-center gap-1.5 rounded bg-[#0F1115] border border-[#1B1E24] px-2 py-1">
                      <input
                        type="color"
                        value={accentColor}
                        onChange={(e) => setAccentColor(e.target.value)}
                        className="w-5 h-5 bg-transparent cursor-pointer"
                      />
                      <span className="font-mono text-[11px]">{accentColor}</span>
                    </div>
                  </label>
                </div>
              )}

              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-[11px] text-neutral-500">Style mood</span>
                <select
                  value={styleMood}
                  onChange={(e) => setStyleMood(e.target.value as typeof styleMood)}
                  className="rounded bg-[#0F1115] border border-[#1B1E24] px-2.5 py-1 text-xs text-[#F5F3EF]"
                >
                  <option value="minimal">Minimal</option>
                  <option value="saas">SaaS Dashboard</option>
                  <option value="editorial">Editorial</option>
                  <option value="playful">Playful</option>
                  <option value="brutalist">Brutalist</option>
                </select>
              </div>
            </div>

            {/* Optional Brand Assets */}
            <div className="space-y-2 rounded-lg border border-[#1B1E24] bg-[#08090B] p-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-[#F5F3EF] flex items-center gap-1.5">
                  <ImagePlus className="w-3.5 h-3.5 text-[#FFC900]" /> Brand Assets (optional)
                </span>
                <label className="text-[11px] px-2.5 py-1 rounded border border-[#1B1E24] bg-[#0F1115] text-neutral-300 hover:border-neutral-600 cursor-pointer">
                  Upload Logo / Images
                  <input
                    type="file"
                    multiple
                    accept=".svg,.png,.jpg,.jpeg,.webp,.ico"
                    onChange={(e) => handleAssetFiles(e.target.files)}
                    className="hidden"
                  />
                </label>
              </div>
              {assets.length === 0 ? (
                <p className="text-[11px] text-neutral-500">
                  Uploaded files are copied into <code className="text-neutral-300">public/assets/</code> and pushed properly to GitHub.
                </p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {assets.map((a, idx) => (
                    <span
                      key={idx}
                      className="inline-flex items-center gap-1.5 text-[11px] px-2 py-1 rounded border border-[#1B1E24] bg-[#0F1115] text-neutral-300"
                    >
                      {a.filename}
                      <button
                        type="button"
                        onClick={() => setAssets((prev) => prev.filter((_, i) => i !== idx))}
                        className="text-neutral-500 hover:text-red-400"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Optional Secrets & Integrations */}
            <div className="space-y-2 rounded-lg border border-[#1B1E24] bg-[#08090B] p-3">
              <button
                type="button"
                onClick={() => setShowEnvSection((v) => !v)}
                className="w-full flex items-center justify-between text-xs font-medium text-[#F5F3EF]"
              >
                <span className="flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5 text-[#FFC900]" />
                  Optional Secrets &amp; Integrations (.env.local)
                  {envEntries.filter((e) => e.value.trim()).length > 0 && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-[#FFC900]/15 text-[#FFC900]">
                      {envEntries.filter((e) => e.value.trim()).length} set
                    </span>
                  )}
                </span>
                {showEnvSection ? (
                  <ChevronUp className="w-3.5 h-3.5 text-neutral-400" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5 text-neutral-400" />
                )}
              </button>

              {showEnvSection && (
                <div className="space-y-2.5 pt-2 border-t border-[#1B1E24]">
                  <p className="text-[11px] text-neutral-500">
                    Values stay strictly in sandbox <code className="text-neutral-300">.env.local</code> (never exposed to LLMs or GitHub). Only key names are shared so the agent wires exact env vars.
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        addEnvPreset([
                          "AWS_REGION",
                          "AWS_S3_BUCKET",
                          "AWS_ACCESS_KEY_ID",
                          "AWS_SECRET_ACCESS_KEY",
                        ])
                      }
                      className="text-[11px] px-2 py-1 rounded border border-[#1B1E24] bg-[#0F1115] text-neutral-300 hover:border-[#FFC900]/50"
                    >
                      + AWS S3 Config
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        addEnvPreset([
                          "STRIPE_SECRET_KEY",
                          "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY",
                          "STRIPE_WEBHOOK_SECRET",
                        ])
                      }
                      className="text-[11px] px-2 py-1 rounded border border-[#1B1E24] bg-[#0F1115] text-neutral-300 hover:border-[#FFC900]/50"
                    >
                      + Stripe
                    </button>
                    <button
                      type="button"
                      onClick={() => addEnvPreset(["RESEND_API_KEY"])}
                      className="text-[11px] px-2 py-1 rounded border border-[#1B1E24] bg-[#0F1115] text-neutral-300 hover:border-[#FFC900]/50"
                    >
                      + Resend
                    </button>
                    <button
                      type="button"
                      onClick={() => setEnvEntries((prev) => [...prev, { key: "", value: "" }])}
                      className="text-[11px] px-2 py-1 rounded border border-dashed border-neutral-700 text-neutral-400 hover:text-[#F5F3EF]"
                    >
                      + Custom Var
                    </button>
                  </div>

                  {envEntries.map((entry, idx) => (
                    <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                      <input
                        value={entry.key}
                        onChange={(e) =>
                          setEnvEntries((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, key: e.target.value.toUpperCase() } : row,
                            ),
                          )
                        }
                        placeholder="ENV_VAR_KEY"
                        className="col-span-5 rounded bg-[#0F1115] border border-[#1B1E24] px-2.5 py-1.5 text-xs font-mono text-[#F5F3EF]"
                      />
                      <input
                        type="password"
                        value={entry.value}
                        onChange={(e) =>
                          setEnvEntries((prev) =>
                            prev.map((row, i) => (i === idx ? { ...row, value: e.target.value } : row)),
                          )
                        }
                        placeholder="Secret value..."
                        className="col-span-6 rounded bg-[#0F1115] border border-[#1B1E24] px-2.5 py-1.5 text-xs font-mono text-[#F5F3EF]"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setEnvEntries((prev) => prev.filter((_, i) => i !== idx))
                        }
                        className="col-span-1 flex justify-center text-neutral-500 hover:text-red-400"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Supabase Manager */}
            <div className="space-y-2 rounded-lg border border-[#1B1E24] bg-[#08090B] p-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-[#F5F3EF] flex items-center gap-1.5">
                  <Database className="w-3.5 h-3.5" /> Supabase Database
                </span>
                {auth.supabaseConnected && (
                  <div className="flex gap-1.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setSupaMode("existing")}
                      className={`px-2 py-0.5 rounded ${
                        supaMode === "existing"
                          ? "bg-[#FFC900] text-[#08090B] font-medium"
                          : "text-neutral-400"
                      }`}
                    >
                      Existing
                    </button>
                    <button
                      type="button"
                      onClick={() => setSupaMode("new")}
                      className={`px-2 py-0.5 rounded ${
                        supaMode === "new"
                          ? "bg-[#FFC900] text-[#08090B] font-medium"
                          : "text-neutral-400"
                      }`}
                    >
                      Create New
                    </button>
                  </div>
                )}
              </div>

              {!auth.supabaseConnected ? (
                <p className="text-[11px] text-neutral-500">
                  Supabase not connected — app will boot without DB env vars.
                </p>
              ) : supaMode === "existing" ? (
                <div className="space-y-2">
                  <select
                    value={selectedSupaId}
                    onChange={(e) => setSelectedSupaId(e.target.value)}
                    className="w-full rounded bg-[#0F1115] border border-[#1B1E24] px-2.5 py-1.5 text-xs text-[#F5F3EF]"
                  >
                    {supaProjects.map((sp) => (
                      <option key={sp.id} value={sp.id}>
                        {sp.name} ({sp.region})
                      </option>
                    ))}
                  </select>

                  {!customDbUrlMode ? (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <label className="text-[11px] text-neutral-400">
                          Database Password (for Prisma Postgres connection)
                        </label>
                        <button
                          type="button"
                          onClick={() => setCustomDbUrlMode(true)}
                          className="text-[10px] text-[#FFC900] hover:underline"
                        >
                          Use custom URL instead
                        </button>
                      </div>
                      <input
                        type="password"
                        value={supabaseDbPassword}
                        onChange={(e) => setSupabaseDbPassword(e.target.value)}
                        placeholder="Enter Supabase project DB password..."
                        className="w-full rounded bg-[#0F1115] border border-[#1B1E24] px-2.5 py-1.5 text-xs font-mono text-[#F5F3EF]"
                      />
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label className="text-[11px] text-neutral-400">
                          Custom PostgreSQL URLs
                        </label>
                        <button
                          type="button"
                          onClick={() => setCustomDbUrlMode(false)}
                          className="text-[10px] text-[#FFC900] hover:underline"
                        >
                          Use DB password instead
                        </button>
                      </div>
                      <input
                        type="password"
                        value={customDatabaseUrl}
                        onChange={(e) => setCustomDatabaseUrl(e.target.value)}
                        placeholder="DATABASE_URL (postgresql://...?pgbouncer=true)"
                        className="w-full rounded bg-[#0F1115] border border-[#1B1E24] px-2.5 py-1.5 text-[11px] font-mono text-[#F5F3EF]"
                      />
                      <input
                        type="password"
                        value={customDirectUrl}
                        onChange={(e) => setCustomDirectUrl(e.target.value)}
                        placeholder="DIRECT_URL (optional, defaults to DATABASE_URL)"
                        className="w-full rounded bg-[#0F1115] border border-[#1B1E24] px-2.5 py-1.5 text-[11px] font-mono text-[#F5F3EF]"
                      />
                    </div>
                  )}
                  <p className="text-[10px] text-neutral-500">
                    Used strictly inside sandbox <code className="text-neutral-300">.env.local</code> for Prisma server queries; never stored in platform DB.
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      value={newSupaName}
                      onChange={(e) => setNewSupaName(e.target.value)}
                      placeholder="new-db-name"
                      className="rounded bg-[#0F1115] border border-[#1B1E24] px-2.5 py-1.5 text-xs text-[#F5F3EF]"
                    />
                    <select
                      value={selectedOrgId}
                      onChange={(e) => setSelectedOrgId(e.target.value)}
                      className="rounded bg-[#0F1115] border border-[#1B1E24] px-2.5 py-1.5 text-xs text-[#F5F3EF]"
                    >
                      {supaOrgs.map((org) => (
                        <option key={org.id} value={org.id}>
                          Org: {org.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      value={supabaseDbPassword}
                      onChange={(e) => setSupabaseDbPassword(e.target.value)}
                      placeholder="DB password (min 8 chars, or auto-generate)"
                      className="flex-1 rounded bg-[#0F1115] border border-[#1B1E24] px-2.5 py-1.5 text-xs font-mono text-[#F5F3EF]"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setSupabaseDbPassword(
                          `Nb${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}A1!`,
                        )
                      }
                      className="text-[11px] px-2.5 py-1 rounded border border-[#1B1E24] bg-[#0F1115] text-[#FFC900] hover:border-[#FFC900]/50"
                    >
                      Generate
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* GitHub Repo Target */}
            <div className="grid grid-cols-3 gap-2">
              <div className="col-span-2 space-y-1">
                <label className="text-xs text-neutral-400">GitHub Repo Name (optional)</label>
                <input
                  value={githubRepoName}
                  onChange={(e) => setGithubRepoName(e.target.value)}
                  placeholder="auto-from-project-name"
                  className="w-full rounded-lg bg-[#08090B] border border-[#1B1E24] px-3 py-1.5 text-xs text-[#F5F3EF]"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-neutral-400">Visibility</label>
                <select
                  value={githubVisibility}
                  onChange={(e) => setGithubVisibility(e.target.value as "public" | "private")}
                  className="w-full rounded-lg bg-[#08090B] border border-[#1B1E24] px-2.5 py-1.5 text-xs text-[#F5F3EF]"
                >
                  <option value="public">Public</option>
                  <option value="private">Private</option>
                </select>
              </div>
            </div>

            <label className="flex items-center justify-between gap-3 rounded-lg border border-[#1B1E24] bg-[#08090B] px-3 py-2.5 cursor-pointer">
              <div>
                <p className="text-xs font-medium text-[#F5F3EF]">
                  Plan Mode First (Review before building)
                </p>
                <p className="text-[11px] text-neutral-500">
                  Pause after planning routes, storage buckets &amp; Prisma schema so you can edit or approve first.
                </p>
              </div>
              <input
                type="checkbox"
                checked={requirePlanApproval}
                onChange={(e) => setRequirePlanApproval(e.target.checked)}
                className="accent-[#FFC900] w-4 h-4"
              />
            </label>

            <button
              type="submit"
              disabled={creating}
              className="w-full bg-[#FFC900] text-[#08090B] font-semibold text-sm py-2.5 rounded-lg hover:brightness-105 disabled:opacity-50 transition"
            >
              {creating ? "Starting Harness..." : "Create & Run Harness"}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
