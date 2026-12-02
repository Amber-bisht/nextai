"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Code2,
  Database,
  ExternalLink,
  Eye,
  EyeOff,
  FileDiff,
  Github,
  HelpCircle,
  ImagePlus,
  KeyRound,
  Loader2,
  Palette,
  Plus,
  RefreshCw,
  Rocket,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Wand2,
  X,
  XCircle,
} from "lucide-react";
import {
  ConversationMemoryCard,
  DiffAndCheckpointsPanel,
  LiveTokenStreamCard,
  TracesAndTelemetryPanel,
  type ConversationTurnRecord,
  type GitCheckpointItem,
  type RunDiffResponse,
  type RunTracesResponse,
} from "@/components/WorkspacePhase4Panels";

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

interface DesignPreferences {
  themeMode?: "light" | "dark" | "system";
  palettePreset?:
    | "modern-slate"
    | "midnight-amber"
    | "ocean-blue"
    | "emerald-forest"
    | "rose-editorial"
    | "custom";
  styleMood?: "minimal" | "saas" | "editorial" | "playful" | "brutalist";
  primaryColor?: string;
  accentColor?: string;
  backgroundColor?: string;
}

interface AssetUpload {
  filename: string;
  base64: string;
  mimeType: string;
}

interface EnvEntry {
  key: string;
  value: string;
}

interface ProjectRecord {
  id: string;
  name: string;
  prompt: string;
  runId: string;
  design?: DesignPreferences;
  envKeys?: string[];
  assets?: string[];
  supabaseProjectId?: string;
  supabaseProjectName?: string;
  githubRepoName?: string;
  githubVisibility?: "public" | "private";
  repoUrl?: string;
  vercelDeployUrl?: string;
  creditsUsed?: number;
  status: string;
}

interface RunEvent {
  id?: string;
  timestamp: string;
  phase: string;
  message: string;
}

interface ClarifyingQuestion {
  id: string;
  question: string;
  why: string;
  type: "choice" | "text" | "secrets" | "design" | "asset";
  options?: string[];
  envKeys?: string[];
  defaultValue?: string;
}

interface PendingConfirmation {
  id: string;
  action: string;
  severity: "high" | "critical";
  reason: string;
  impactSummary: string;
  requiredPhrase: string;
  matchedSignals: string[];
}

interface AppSpec {
  appName: string;
  summary: string;
  routes: string[];
  apiRoutes: string[];
  dbTables: string[];
  prismaSchema: string;
  storageBuckets: string[];
  sqlMigration: string;
  packages: string[];
  implementationPlan: string[];
}

interface RunStateSnapshot {
  id: string;
  traceId?: string;
  phase: string;
  sandboxState?: string;
  envKeys?: string[];
  design?: DesignPreferences;
  assets?: string[];
  requireDbSetup?: boolean;
  dbSetupCompleted?: boolean;
  pendingFollowUpPrompt?: string;
  pendingFollowUpMode?: boolean;
  migrationApplied?: boolean;
  migrationError?: string;
  appSpec?: AppSpec;
  clarifyingQuestions?: ClarifyingQuestion[];
  pendingConfirmation?: PendingConfirmation;
  conversationTurns?: ConversationTurnRecord[];
  previewUrl?: string;
  error?: string;
  creditsUsed?: number;
  totalTokens?: number;
  events?: RunEvent[];
  snapshot?: {
    fileCount: number;
    pushedToGithub: boolean;
    githubRepoUrl?: string;
  };
}

type WorkspaceTabId = "preview" | "code" | "diff" | "traces";

const WORKSPACE_TABS: Array<{ id: WorkspaceTabId; label: string }> = [
  { id: "preview", label: "Live Preview" },
  { id: "code", label: "Generated Code" },
  { id: "diff", label: "Diff & Checkpoints" },
  { id: "traces", label: "Traces & Credits" },
];

const PALETTE_PRESETS = [
  { id: "modern-slate", label: "Modern Slate", swatches: ["#FFFFFF", "#0F172A", "#2563EB"] },
  { id: "midnight-amber", label: "Midnight Amber", swatches: ["#08090B", "#0F1115", "#FFC900"] },
  { id: "ocean-blue", label: "Ocean Blue", swatches: ["#F8FBFF", "#0284C7", "#0EA5E9"] },
  { id: "emerald-forest", label: "Emerald", swatches: ["#F9FCFA", "#059669", "#10B981"] },
  { id: "rose-editorial", label: "Rose Editorial", swatches: ["#FFF9FA", "#E11D48", "#FB7185"] },
  { id: "custom", label: "Custom Hex", swatches: ["#111827", "#6366F1", "#EC4899"] },
] as const;

const PHASES = [
  "PREFLIGHT",
  "PLAN",
  "PROVISION_DB",
  "BOOT_SANDBOX",
  "GENERATE_CODE",
  "GATE_CHECK",
  "REPAIR",
  "READY",
] as const;

const PAUSE_PHASES = new Set([
  "AWAITING_DB_SETUP",
  "AWAITING_CONFIRMATION",
  "AWAITING_CLARIFICATION",
  "AWAITING_PLAN_APPROVAL",
  "READY",
  "FAILED",
]);

function generateStrongDbPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*";
  const bytes = new Uint8Array(18);
  window.crypto.getRandomValues(bytes);
  return `Na_${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")}9!`;
}

function eventKey(evt: RunEvent): string {
  return evt.id || `${evt.timestamp}|${evt.phase}|${evt.message}`;
}

function mergeEventsDedup(prev: RunEvent[], incoming: RunEvent[]): RunEvent[] {
  const seen = new Set(prev.map(eventKey));
  const next = [...prev];
  for (const evt of incoming) {
    const k = eventKey(evt);
    if (!seen.has(k)) {
      seen.add(k);
      next.push(evt);
    }
  }
  return next;
}

export default function WorkspacePage() {
  const params = useParams<{ projectId: string }>();
  const router = useRouter();

  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [project, setProject] = useState<ProjectRecord | null>(null);
  const [runState, setRunState] = useState<RunStateSnapshot | null>(null);
  const [currentPhase, setCurrentPhase] = useState("QUEUED");
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [tab, setTab] = useState<WorkspaceTabId>("preview");
  const [files, setFiles] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<string>("");
  const [actionError, setActionError] = useState<string | null>(null);

  // Phase 4: Token streaming, Diff Viewer, Checkpoint Rollback, and Trace Telemetry
  const [streamBuffer, setStreamBuffer] = useState("");
  const [streamRole, setStreamRole] = useState("");
  const [checkpoints, setCheckpoints] = useState<GitCheckpointItem[]>([]);
  const [currentCheckpointHash, setCurrentCheckpointHash] = useState<string | undefined>(undefined);
  const [diffFromHash, setDiffFromHash] = useState("");
  const [diffToHash, setDiffToHash] = useState("");
  const [diffData, setDiffData] = useState<RunDiffResponse | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [rollbackCandidate, setRollbackCandidate] = useState<GitCheckpointItem | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [traceData, setTraceData] = useState<RunTracesResponse | null>(null);
  const [loadingTraces, setLoadingTraces] = useState(false);

  // DB Setup Popup state
  const [showDbModal, setShowDbModal] = useState(false);
  const [dbModalDismissed, setDbModalDismissed] = useState(false);
  const [supaProjects, setSupaProjects] = useState<SupabaseProject[]>([]);
  const [supaOrgs, setSupaOrgs] = useState<SupabaseOrg[]>([]);
  const [dbMode, setDbMode] = useState<"existing" | "new" | "custom">("existing");
  const [selectedSupaId, setSelectedSupaId] = useState("");
  const [selectedOrgId, setSelectedOrgId] = useState("");
  const [newSupaName, setNewSupaName] = useState("");
  const [dbPassword, setDbPassword] = useState("");
  const [showDbPassword, setShowDbPassword] = useState(false);
  const [customDatabaseUrl, setCustomDatabaseUrl] = useState("");
  const [customDirectUrl, setCustomDirectUrl] = useState("");
  const [dbExtraEnvs, setDbExtraEnvs] = useState<EnvEntry[]>([]);
  const [submittingDb, setSubmittingDb] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);

  // Clarifier HITL state (including brand studio controls)
  const [confirmPhrase, setConfirmPhrase] = useState("");
  const [submittingConfirm, setSubmittingConfirm] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [clarifyEnvVars, setClarifyEnvVars] = useState<Record<string, string>>({});
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [clarifySiteName, setClarifySiteName] = useState("");
  const [clarifyDesign, setClarifyDesign] = useState<DesignPreferences>({
    themeMode: "system",
    palettePreset: "modern-slate",
    styleMood: "minimal",
    primaryColor: "#0F172A",
    accentColor: "#2563EB",
    backgroundColor: "#FFFFFF",
  });
  const [clarifyAssets, setClarifyAssets] = useState<AssetUpload[]>([]);
  const [logoMode, setLogoMode] = useState<"auto" | "upload">("auto");
  const [submittingClarify, setSubmittingClarify] = useState(false);

  // Plan Mode + Iterate + Export states
  const [editedPlan, setEditedPlan] = useState<AppSpec | null>(null);
  const [planFeedback, setPlanFeedback] = useState("");
  const [submittingPlan, setSubmittingPlan] = useState(false);
  const [replanning, setReplanning] = useState(false);
  const [followUpPrompt, setFollowUpPrompt] = useState("");
  const [iterating, setIterating] = useState(false);
  const [migrating, setMigrating] = useState(false);

  // GitHub Export Modal
  const [showExportModal, setShowExportModal] = useState(false);
  const [exportRepoName, setExportRepoName] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const dbDialogRef = useRef<HTMLDialogElement>(null);
  const exportDialogRef = useRef<HTMLDialogElement>(null);
  const rollbackDialogRef = useRef<HTMLDialogElement>(null);
  const tabRefs = useRef<Record<WorkspaceTabId, HTMLButtonElement | null>>({
    preview: null,
    code: null,
    diff: null,
    traces: null,
  });
  const sseRef = useRef<EventSource | null>(null);

  const loadCheckpointsAndDiff = useCallback(
    async (runId: string, fromOverride?: string, toOverride?: string) => {
      setLoadingDiff(true);
      try {
        const from = fromOverride ?? diffFromHash;
        const to = toOverride ?? diffToHash;
        const q = new URLSearchParams();
        if (from) q.set("from", from);
        if (to) q.set("to", to);
        const querySuffix = q.toString() ? `?${q.toString()}` : "";

        const [cpRes, diffRes] = await Promise.all([
          fetch(`${API_URL}/api/runs/${runId}/checkpoints`, { credentials: "include" }),
          fetch(`${API_URL}/api/runs/${runId}/diff${querySuffix}`, { credentials: "include" }),
        ]);

        if (cpRes.ok) {
          const cpJson = (await cpRes.json()) as {
            checkpoints?: GitCheckpointItem[];
            currentHash?: string;
          };
          setCheckpoints(cpJson.checkpoints ?? []);
          setCurrentCheckpointHash(cpJson.currentHash);
        }
        if (diffRes.ok) {
          const dJson = (await diffRes.json()) as RunDiffResponse;
          setDiffData(dJson);
        }
      } catch {
        // Non-blocking inspector fetch
      } finally {
        setLoadingDiff(false);
      }
    },
    [diffFromHash, diffToHash],
  );

  const loadTraces = useCallback(async (runId: string) => {
    setLoadingTraces(true);
    try {
      const res = await fetch(`${API_URL}/api/runs/${runId}/traces`, { credentials: "include" });
      if (res.ok) {
        const data = (await res.json()) as RunTracesResponse;
        setTraceData(data);
      }
    } catch {
      // Non-blocking telemetry fetch
    } finally {
      setLoadingTraces(false);
    }
  }, []);

  const refreshProjectMeta = useCallback(async (projectId: string) => {
    const res = await fetch(`${API_URL}/api/projects/${projectId}`, { credentials: "include" });
    if (res.ok) {
      const data = (await res.json()) as { project?: ProjectRecord };
      if (data.project) {
        setProject(data.project);
        if (data.project.design) {
          setClarifyDesign((prev) => ({ ...prev, ...data.project!.design }));
        }
      }
    }
  }, []);

  const syncRunState = useCallback(async (runId: string) => {
    const res = await fetch(`${API_URL}/api/runs/${runId}`, { credentials: "include" });
    if (!res.ok) return;
    const snap = (await res.json()) as RunStateSnapshot;
    setRunState(snap);
    setCurrentPhase(snap.phase);
    setPreviewUrl(snap.previewUrl ?? null);
    if (snap.appSpec) setEditedPlan(snap.appSpec);
    if (snap.design) {
      setClarifyDesign((prev) => ({ ...prev, ...snap.design }));
    }
    if (snap.events && snap.events.length > 0) {
      setEvents((prev) => mergeEventsDedup(prev, snap.events!));
    }

    if (snap.phase === "AWAITING_DB_SETUP") {
      setDbModalDismissed(false);
    } else {
      setShowDbModal(false);
    }

    if (snap.clarifyingQuestions) {
      setAnswers((prev) => {
        const next = { ...prev };
        for (const q of snap.clarifyingQuestions!) {
          if (!next[q.id] && (q.defaultValue || q.options?.[0])) {
            next[q.id] = q.defaultValue ?? q.options?.[0] ?? "";
          }
          if (q.id === "site_name" && q.defaultValue) {
            setClarifySiteName((cur) => cur || q.defaultValue || "");
          }
        }
        return next;
      });
    }

    if (snap.phase === "READY" || snap.snapshot) {
      fetch(`${API_URL}/api/runs/${runId}/files`, { credentials: "include" })
        .then((r) => (r.ok ? r.json() : { files: [] }))
        .then((fRes: { files?: string[] }) => setFiles(fRes.files ?? []))
        .catch(() => {});
      void loadCheckpointsAndDiff(runId);
    }
    if (snap.phase === "READY" || snap.phase === "FAILED") {
      void loadTraces(runId);
    }
  }, [loadCheckpointsAndDiff, loadTraces]);

  const openRunEventStream = useCallback(
    (runId: string) => {
      sseRef.current?.close();
      const es = new EventSource(`${API_URL}/api/runs/${runId}/stream`, {
        withCredentials: true,
      });
      sseRef.current = es;

      const onEvt = (e: MessageEvent) => {
        const parsed = JSON.parse(e.data) as RunEvent;
        setCurrentPhase((prevPhase) => {
          if (prevPhase !== parsed.phase && ["PLAN", "GENERATE_CODE", "REPAIR"].includes(parsed.phase)) {
            setStreamBuffer("");
          }
          return parsed.phase;
        });
        setEvents((prev) => mergeEventsDedup(prev, [parsed]));
        if (PAUSE_PHASES.has(parsed.phase)) {
          void syncRunState(runId);
        }
      };

      es.addEventListener("TOKEN", (e) => {
        try {
          const chunk = JSON.parse((e as MessageEvent).data) as {
            role?: string;
            delta?: string;
          };
          if (chunk.role) setStreamRole(chunk.role);
          if (chunk.delta) {
            setStreamBuffer((prev) => {
              const combined = prev + chunk.delta;
              return combined.length > 8000 ? combined.slice(-8000) : combined;
            });
          }
        } catch {
          // Ignore malformed token chunk
        }
      });

      for (const p of [
        ...PHASES,
        "QUEUED",
        "AWAITING_DB_SETUP",
        "AWAITING_CONFIRMATION",
        "AWAITING_CLARIFICATION",
        "AWAITING_PLAN_APPROVAL",
        "FAILED",
      ]) {
        es.addEventListener(p, onEvt as EventListener);
      }

      es.addEventListener("DONE", (e) => {
        const done = JSON.parse((e as MessageEvent).data) as {
          phase: string;
          previewUrl?: string;
        };
        setCurrentPhase(done.phase);
        if (done.previewUrl) setPreviewUrl(done.previewUrl);
        void syncRunState(runId);
        es.close();
      });

      es.onerror = () => {
        es.close();
      };
    },
    [syncRunState],
  );

  // Auth + Supabase projects load
  useEffect(() => {
    fetch(`${API_URL}/api/auth/status`, { credentials: "include" })
      .then((r) => r.json())
      .then((data: AuthStatus) => {
        if (!data.authenticated) {
          router.replace("/");
          return;
        }
        setAuth(data);
        if (data.supabaseConnected) {
          fetch(`${API_URL}/api/supabase/projects`, { credentials: "include" })
            .then((r) => r.json())
            .then((res: { projects?: SupabaseProject[] }) => {
              const list = res.projects ?? [];
              setSupaProjects(list);
              if (list[0]) {
                setSelectedSupaId((prev) => prev || list[0]!.id);
                setDbMode("existing");
              } else {
                setDbMode("new");
              }
            })
            .catch(() => {});

          fetch(`${API_URL}/api/supabase/orgs`, { credentials: "include" })
            .then((r) => r.json())
            .then((res: { orgs?: SupabaseOrg[] }) => {
              const list = res.orgs ?? [];
              setSupaOrgs(list);
              if (list[0]) setSelectedOrgId((prev) => prev || list[0]!.id);
            })
            .catch(() => {});
        } else {
          setDbMode("custom");
        }
      })
      .catch(() => router.replace("/"));
  }, [router]);

  // Project + Run state + SSE subscription
  useEffect(() => {
    fetch(`${API_URL}/api/projects/${params.projectId}`, { credentials: "include" })
      .then((r) => {
        if (r.status === 401) {
          router.replace("/");
          return null;
        }
        return r.json();
      })
      .then((res: { project?: ProjectRecord } | null) => {
        if (!res?.project) return;
        const proj = res.project;
        setProject(proj);
        setExportRepoName(
          proj.githubRepoName ||
            proj.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "") ||
            "next-amber-app",
        );
        if (proj.design) setClarifyDesign((prev) => ({ ...prev, ...proj.design }));
        void syncRunState(proj.runId);
        openRunEventStream(proj.runId);
      })
      .catch(() => {});

    return () => {
      sseRef.current?.close();
    };
  }, [params.projectId, router, syncRunState, openRunEventStream]);

  // Auto-open DB modal when entering AWAITING_DB_SETUP unless minimized
  useEffect(() => {
    if (currentPhase === "AWAITING_DB_SETUP" && !dbModalDismissed) {
      setShowDbModal(true);
    }
  }, [currentPhase, dbModalDismissed]);

  // Sync native <dialog> elements cleanly
  useEffect(() => {
    const dialog = dbDialogRef.current;
    if (!dialog) return;
    if (showDbModal && !dialog.open) dialog.showModal();
    if (!showDbModal && dialog.open) dialog.close();
  }, [showDbModal]);

  useEffect(() => {
    const dialog = exportDialogRef.current;
    if (!dialog) return;
    if (showExportModal && !dialog.open) dialog.showModal();
    if (!showExportModal && dialog.open) dialog.close();
  }, [showExportModal]);

  useEffect(() => {
    const dialog = rollbackDialogRef.current;
    if (!dialog) return;
    if (rollbackCandidate && !dialog.open) dialog.showModal();
    if (!rollbackCandidate && dialog.open) dialog.close();
  }, [rollbackCandidate]);

  async function handleConfirmRollback() {
    if (!project || !rollbackCandidate) return;
    setActionError(null);
    setRollingBack(true);
    try {
      const res = await fetch(`${API_URL}/api/runs/${project.runId}/rollback`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commitHash: rollbackCandidate.hash }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        previewUrl?: string;
        rebuilt?: boolean;
      };
      if (!res.ok) {
        setActionError(data.error ?? "Checkpoint rollback failed");
        return;
      }
      if (data.previewUrl) setPreviewUrl(data.previewUrl);
      setRollbackCandidate(null);
      setDiffFromHash("");
      setDiffToHash("");
      await Promise.all([
        syncRunState(project.runId),
        loadCheckpointsAndDiff(project.runId, "", ""),
        loadTraces(project.runId),
      ]);
    } catch {
      setActionError("Network error while rolling back workspace.");
    } finally {
      setRollingBack(false);
    }
  }

  async function openFile(path: string) {
    if (!project) return;
    setSelectedFile(path);
    const res = await fetch(
      `${API_URL}/api/runs/${project.runId}/file?path=${encodeURIComponent(path)}`,
      { credentials: "include" },
    );
    const data = (await res.json()) as { content?: string; error?: string };
    setFileContent(data.content ?? data.error ?? "");
  }

  function addDbEnvPreset(keys: string[]) {
    setDbExtraEnvs((prev) => {
      const seen = new Set(prev.map((e) => e.key));
      return [...prev, ...keys.filter((k) => !seen.has(k)).map((k) => ({ key: k, value: "" }))];
    });
  }

  async function handleDbSetupSubmit(skipDb: boolean) {
    if (!project) return;
    setDbError(null);
    setSubmittingDb(true);

    try {
      const envVars: Record<string, string> = {};
      for (const item of dbExtraEnvs) {
        const k = item.key.trim();
        const v = item.value.trim();
        if (k && v) envVars[k] = v;
      }

      let finalSupaId: string | undefined;
      let finalSupaName: string | undefined;
      let effectivePassword = dbPassword.trim();
      const effectiveMode: "existing" | "new" | "custom" | "none" = skipDb ? "none" : dbMode;

      if (!skipDb && dbMode === "new") {
        if (!auth?.supabaseConnected) {
          setDbError("Connect Supabase first or switch to Custom Postgres URL / Skip DB.");
          return;
        }
        if (!newSupaName.trim() || !selectedOrgId) {
          setDbError("Enter a project name and choose a Supabase organization.");
          return;
        }
        if (!effectivePassword) {
          effectivePassword = generateStrongDbPassword();
          setDbPassword(effectivePassword);
        }
        const supaRes = await fetch(`${API_URL}/api/supabase/projects`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: newSupaName.trim(),
            organization_id: selectedOrgId,
            db_pass: effectivePassword,
          }),
        });
        const supaJson = (await supaRes.json()) as { project?: SupabaseProject; error?: string };
        if (!supaRes.ok || !supaJson.project) {
          setDbError(supaJson.error ?? "Failed to create Supabase project.");
          return;
        }
        finalSupaId = supaJson.project.id;
        finalSupaName = supaJson.project.name;
      } else if (!skipDb && dbMode === "existing") {
        if (!selectedSupaId) {
          setDbError("Select a Supabase project or switch to Custom URL / Create New.");
          return;
        }
        finalSupaId = selectedSupaId;
        finalSupaName = supaProjects.find((p) => p.id === selectedSupaId)?.name;
      }

      const res = await fetch(`${API_URL}/api/runs/${project.runId}/db-config`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: effectiveMode,
          supabaseProjectId: finalSupaId,
          supabaseProjectName: finalSupaName,
          dbPassword: effectivePassword || undefined,
          customDatabaseUrl: !skipDb && dbMode === "custom" ? customDatabaseUrl.trim() : undefined,
          customDirectUrl: !skipDb && dbMode === "custom" ? customDirectUrl.trim() : undefined,
          envVars: Object.keys(envVars).length > 0 ? envVars : undefined,
        }),
      });

      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setDbError(data.error ?? "Could not verify database configuration.");
        return;
      }

      setShowDbModal(false);
      setDbModalDismissed(false);
      setCurrentPhase("QUEUED");
      openRunEventStream(project.runId);
      await syncRunState(project.runId);
    } catch {
      setDbError("Network error while verifying database setup.");
    } finally {
      setSubmittingDb(false);
    }
  }

  async function handleConfirm(confirmed: boolean) {
    if (!project) return;
    setActionError(null);
    setSubmittingConfirm(true);
    try {
      const res = await fetch(`${API_URL}/api/runs/${project.runId}/confirm`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmed,
          confirmationPhrase: confirmPhrase.trim(),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setActionError(data.error ?? "Confirmation failed");
        return;
      }
      setConfirmPhrase("");
      openRunEventStream(project.runId);
      await syncRunState(project.runId);
    } catch {
      setActionError("Network error while confirming operation.");
    } finally {
      setSubmittingConfirm(false);
    }
  }

  async function handleCancelRun() {
    if (!project) return;
    setActionError(null);
    try {
      const res = await fetch(`${API_URL}/api/runs/${project.runId}/cancel`, {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setActionError(data.error ?? "Could not cancel run.");
        return;
      }
      await syncRunState(project.runId);
    } catch {
      setActionError("Network error while cancelling run.");
    }
  }

  function handleLogoUpload(filesList: FileList | null) {
    if (!filesList || filesList.length === 0) return;
    const file = filesList[0];
    if (!file) return;
    if (file.size > 1_500_000) {
      setActionError(`Logo "${file.name}" exceeds 1.5MB limit.`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const base64 = result.includes(",") ? (result.split(",")[1] ?? "") : result;
      if (base64) {
        const cleanExt = file.name.split(".").pop()?.toLowerCase() || "png";
        const filename = `logo.${cleanExt}`;
        setClarifyAssets([{ filename, base64, mimeType: file.type || "image/png" }]);
        setLogoMode("upload");
        setAnswers((prev) => ({ ...prev, site_logo: `Uploaded custom logo (${filename})` }));
      }
    };
    reader.readAsDataURL(file);
  }

  async function handleClarifySubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!project) return;
    setActionError(null);
    setSubmittingClarify(true);

    try {
      const cleanedEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(clarifyEnvVars)) {
        if (v.trim()) cleanedEnv[k] = v.trim();
      }

      const finalAnswers = { ...answers };
      const hasDesignQuestion = runState?.clarifyingQuestions?.some((q) => q.type === "design");
      const hasAssetQuestion = runState?.clarifyingQuestions?.some((q) => q.type === "asset");
      const hasSiteNameQuestion = runState?.clarifyingQuestions?.some((q) => q.id === "site_name");

      if (hasSiteNameQuestion && clarifySiteName.trim()) {
        finalAnswers.site_name = clarifySiteName.trim();
      }
      if (hasDesignQuestion) {
        finalAnswers.site_design = `${clarifyDesign.themeMode ?? "system"} theme, ${
          clarifyDesign.palettePreset ?? "modern-slate"
        } palette, ${clarifyDesign.styleMood ?? "minimal"} style`;
      }
      if (hasAssetQuestion && logoMode === "auto") {
        finalAnswers.site_logo = "auto-generate-svg";
      }

      const res = await fetch(`${API_URL}/api/runs/${project.runId}/resume`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          answers: finalAnswers,
          siteName: clarifySiteName.trim().length >= 2 ? clarifySiteName.trim() : undefined,
          design: hasDesignQuestion ? clarifyDesign : undefined,
          assets: logoMode === "upload" && clarifyAssets.length > 0 ? clarifyAssets : undefined,
          envVars: Object.keys(cleanedEnv).length > 0 ? cleanedEnv : undefined,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setActionError(data.error ?? "Failed to resume build with answers");
        return;
      }

      openRunEventStream(project.runId);
      await Promise.all([refreshProjectMeta(project.id), syncRunState(project.runId)]);
    } catch {
      setActionError("Network error submitting answers.");
    } finally {
      setSubmittingClarify(false);
    }
  }

  async function handleApprovePlan(approved: boolean) {
    if (!project) return;
    setActionError(null);
    setSubmittingPlan(true);
    try {
      const res = await fetch(`${API_URL}/api/runs/${project.runId}/approve-plan`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          approved,
          appSpec: approved ? (editedPlan ?? undefined) : undefined,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setActionError(data.error ?? "Failed to approve plan");
        return;
      }
      openRunEventStream(project.runId);
      await syncRunState(project.runId);
    } catch {
      setActionError("Network error while approving plan.");
    } finally {
      setSubmittingPlan(false);
    }
  }

  async function handleReplan(e: React.FormEvent) {
    e.preventDefault();
    if (!project || !planFeedback.trim()) return;
    setActionError(null);
    setReplanning(true);
    try {
      const res = await fetch(`${API_URL}/api/runs/${project.runId}/replan`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ feedback: planFeedback.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setActionError(data.error ?? "Failed to revise plan");
        return;
      }
      setPlanFeedback("");
      openRunEventStream(project.runId);
    } catch {
      setActionError("Network error while revising plan.");
    } finally {
      setReplanning(false);
    }
  }

  async function submitFollowUpPrompt() {
    if (!project || !followUpPrompt.trim()) return;
    setActionError(null);
    setIterating(true);
    try {
      const res = await fetch(`${API_URL}/api/runs/${project.runId}/iterate`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: followUpPrompt.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setActionError(data.error ?? "Follow-up request failed");
        return;
      }
      setFollowUpPrompt("");
      setStreamBuffer("");
      setStreamRole("");
      setPreviewUrl(null);
      setAnswers({});
      setClarifyEnvVars({});
      setClarifyAssets([]);
      setCurrentPhase("PREFLIGHT");
      openRunEventStream(project.runId);
    } catch {
      setActionError("Network error submitting follow-up change.");
    } finally {
      setIterating(false);
    }
  }

  async function handleMigrate() {
    if (!project) return;
    setActionError(null);
    setMigrating(true);
    try {
      const res = await fetch(`${API_URL}/api/runs/${project.runId}/migrate`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allowDestructive: false }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setActionError(data.error ?? "Migration failed");
      }
      await syncRunState(project.runId);
    } catch {
      setActionError("Network error running Prisma schema push.");
    } finally {
      setMigrating(false);
    }
  }

  async function handlePublishRepo() {
    if (!project) return;
    setExportError(null);
    setPublishing(true);
    try {
      const res = await fetch(`${API_URL}/api/runs/${project.runId}/publish`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: exportRepoName.trim() || project.githubRepoName,
          visibility: project.githubVisibility,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        repoUrl?: string;
        vercelDeployUrl?: string;
        error?: string;
      };
      if (!res.ok || !data.repoUrl || !data.vercelDeployUrl) {
        setExportError(data.error ?? "GitHub export failed");
        return;
      }
      setProject((prev) =>
        prev
          ? {
              ...prev,
              repoUrl: data.repoUrl,
              vercelDeployUrl: data.vercelDeployUrl,
              status: "DEPLOYED",
            }
          : prev,
      );
      setPreviewUrl(null);
      setShowExportModal(false);
    } catch {
      setExportError("Network error while exporting to GitHub.");
    } finally {
      setPublishing(false);
    }
  }

  const phaseIdx = PHASES.indexOf(currentPhase as (typeof PHASES)[number]);
  const isWaitingHuman =
    currentPhase === "AWAITING_DB_SETUP" ||
    currentPhase === "AWAITING_CONFIRMATION" ||
    currentPhase === "AWAITING_CLARIFICATION" ||
    currentPhase === "AWAITING_PLAN_APPROVAL";

  const isActiveBuild =
    currentPhase === "QUEUED" ||
    currentPhase === "PREFLIGHT" ||
    currentPhase === "PLAN" ||
    currentPhase === "PROVISION_DB" ||
    currentPhase === "BOOT_SANDBOX" ||
    currentPhase === "GENERATE_CODE" ||
    currentPhase === "GATE_CHECK" ||
    currentPhase === "REPAIR";

  const hasWorkspaceSource = Boolean(
    previewUrl || runState?.sandboxState === "RUNNING" || runState?.snapshot,
  );
  const canFollowUp = (currentPhase === "READY" || currentPhase === "FAILED") && hasWorkspaceSource;
  const canExportGithub = Boolean(project?.runId && !project?.repoUrl && currentPhase === "READY");
  const displayCredits = runState?.creditsUsed ?? project?.creditsUsed ?? 0;

  return (
    <div className="min-h-screen bg-[#08090B] text-[#F5F3EF] flex flex-col">
      {/* Top Bar */}
      <header className="border-b border-[#1B1E24] px-5 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            href="/dashboard"
            className="p-1.5 rounded-lg border border-[#1B1E24] bg-[#0F1115] text-neutral-400 hover:text-[#F5F3EF] transition shrink-0"
            aria-label="Back to dashboard"
          >
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <Terminal className="w-4 h-4 text-[#FFC900] shrink-0" />
          <div className="min-w-0">
            <h1 className="text-sm font-semibold text-[#F5F3EF] truncate">
              {project?.name ?? "Loading project..."}
            </h1>
            <p className="text-xs text-neutral-500 truncate max-w-md">{project?.prompt}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            title="Usage credits consumed on this run (informational only)"
            className="text-xs px-2.5 py-1 rounded-md border border-[#1B1E24] bg-[#0F1115] text-neutral-300 flex items-center gap-1"
          >
            <Sparkles className="w-3 h-3 text-[#FFC900]" />
            {displayCredits.toFixed(2)} cr
          </span>

          {isActiveBuild && (
            <button
              type="button"
              onClick={() => void handleCancelRun()}
              className="text-xs px-2.5 py-1 rounded-md border border-rose-500/40 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20 transition"
            >
              Cancel
            </button>
          )}

          <span
            className={`text-xs px-2.5 py-1 rounded-md border ${
              currentPhase === "READY"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                : currentPhase === "FAILED"
                  ? "border-rose-500/40 bg-rose-500/10 text-rose-300"
                  : isWaitingHuman
                    ? "border-[#FFC900]/50 bg-[#FFC900]/15 text-[#FFC900]"
                    : "border-[#FFC900]/40 bg-[#FFC900]/10 text-[#FFC900]"
            }`}
          >
            {currentPhase.replaceAll("_", " ")}
          </span>

          {currentPhase === "AWAITING_DB_SETUP" && (
            <button
              type="button"
              onClick={() => {
                setDbModalDismissed(false);
                setShowDbModal(true);
              }}
              className="text-xs px-3 py-1.5 rounded-lg bg-[#FFC900] text-[#08090B] font-semibold flex items-center gap-1.5"
            >
              <Database className="w-3.5 h-3.5" />
              Configure DB &amp; Password
            </button>
          )}

          {currentPhase === "READY" &&
            runState?.migrationApplied === false &&
            (project?.supabaseProjectId || runState?.envKeys?.includes("DATABASE_URL")) && (
              <button
                type="button"
                onClick={handleMigrate}
                disabled={migrating}
                className="text-xs px-3 py-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20 flex items-center gap-1.5"
              >
                <Database className="w-3.5 h-3.5" />
                {migrating ? "Pushing Schema..." : "Push Prisma Schema"}
              </button>
            )}

          {project?.repoUrl ? (
            <div className="flex items-center gap-2">
              <a
                href={project.repoUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs px-3 py-1.5 rounded-lg border border-[#1B1E24] bg-[#0F1115] text-[#F5F3EF] hover:border-neutral-600 flex items-center gap-1.5"
              >
                <Github className="w-3.5 h-3.5" />
                GitHub Repo
                <ExternalLink className="w-3 h-3" />
              </a>
              {project.vercelDeployUrl && (
                <a
                  href={project.vercelDeployUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs px-3.5 py-1.5 rounded-lg bg-[#FFC900] text-[#08090B] font-semibold hover:brightness-110 flex items-center gap-1.5"
                >
                  <Rocket className="w-3.5 h-3.5" />
                  Deploy on Vercel
                </a>
              )}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setExportError(null);
                setShowExportModal(true);
              }}
              disabled={!canExportGithub}
              title={
                canExportGithub
                  ? "Export verified app cleanly to your GitHub repository"
                  : "Available once the app is Ready"
              }
              className="text-xs px-3.5 py-1.5 rounded-lg bg-[#FFC900] text-[#08090B] font-semibold hover:brightness-110 disabled:opacity-40 flex items-center gap-1.5 transition"
            >
              <Github className="w-3.5 h-3.5" />
              Export to GitHub
            </button>
          )}
        </div>
      </header>

      {/* Main Split Body */}
      <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 min-h-0">
        {/* Left: Progress, Human-in-the-Loop Cards, Log Stream, Follow-Up Chat */}
        <aside className="lg:col-span-4 border-r border-[#1B1E24] flex flex-col min-h-0 bg-[#08090B]">
          {/* Phase Stepper */}
          <div className="p-4 border-b border-[#1B1E24] space-y-2">
            <p className="text-[11px] uppercase tracking-wider text-neutral-500 font-medium">
              Harness Pipeline
            </p>
            <div className="grid grid-cols-4 gap-1.5">
              {PHASES.map((phase, idx) => {
                const done = phaseIdx > idx || currentPhase === "READY";
                const active = currentPhase === phase;
                return (
                  <div
                    key={phase}
                    className={`px-2 py-1 rounded text-[10px] font-medium truncate border ${
                      done
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                        : active
                          ? "border-[#FFC900]/50 bg-[#FFC900]/15 text-[#FFC900]"
                          : "border-[#1B1E24] bg-[#0F1115] text-neutral-500"
                    }`}
                  >
                    {phase.replace("_", " ")}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Conversation Turn Memory */}
          <ConversationMemoryCard turns={runState?.conversationTurns ?? []} />

          {actionError && (
            <div
              role="alert"
              className="mx-4 mt-3 p-2.5 rounded-lg border border-rose-500/40 bg-rose-500/10 text-xs text-rose-300"
            >
              {actionError}
            </div>
          )}

          {/* Scrollable HITL Panel + Live Logs */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3 font-mono text-xs">
            {/* Inline DB Setup Banner if popup minimized */}
            {currentPhase === "AWAITING_DB_SETUP" && (
              <div className="rounded-xl border border-[#FFC900]/45 bg-[#0F1115] p-4 space-y-3 font-sans">
                <div className="flex items-start gap-2.5">
                  <Database className="w-4 h-4 text-[#FFC900] shrink-0 mt-0.5" />
                  <div>
                    <p className="text-xs font-semibold text-[#F5F3EF]">
                      Step 1: Connect Database &amp; Secrets
                    </p>
                    <p className="text-xs text-neutral-400 mt-1">
                      Select a Supabase project + enter your DB password (encrypted at rest via
                      AES-256-GCM), paste custom Postgres credentials, or skip DB.
                    </p>
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setDbModalDismissed(false);
                      setShowDbModal(true);
                    }}
                    className="flex-1 py-2 px-3 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 transition"
                  >
                    Open Database Popup
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDbSetupSubmit(true)}
                    disabled={submittingDb}
                    className="py-2 px-3 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-neutral-300 hover:text-white transition"
                  >
                    Skip DB
                  </button>
                </div>
              </div>
            )}

            {/* Safety Confirmation Card */}
            {currentPhase === "AWAITING_CONFIRMATION" && runState?.pendingConfirmation && (
              <div className="rounded-xl border border-rose-500/50 bg-[#0F1115] p-4 space-y-3 font-sans">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <div>
                    <p className="text-xs font-semibold text-rose-300">
                      Destructive Action Requires Explicit Confirmation
                    </p>
                    <p className="text-xs text-neutral-300 mt-1">
                      {runState.pendingConfirmation.impactSummary}
                    </p>
                  </div>
                </div>
                <div className="text-[11px] text-neutral-400">
                  Type{" "}
                  <code className="text-[#FFC900]">
                    {runState.pendingConfirmation.requiredPhrase}
                  </code>{" "}
                  to proceed:
                </div>
                <input
                  type="text"
                  value={confirmPhrase}
                  onChange={(e) => setConfirmPhrase(e.target.value)}
                  placeholder={runState.pendingConfirmation.requiredPhrase}
                  className="w-full px-3 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-[#F5F3EF] focus:outline-none focus:border-rose-400"
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={submittingConfirm}
                    onClick={() => handleConfirm(true)}
                    className="flex-1 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white disabled:opacity-50"
                  >
                    Confirm &amp; Execute
                  </button>
                  <button
                    type="button"
                    disabled={submittingConfirm}
                    onClick={() => handleConfirm(false)}
                    className="px-3 py-2 rounded-lg border border-[#1B1E24] text-xs text-neutral-300 hover:text-white"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {/* Dynamic Brand & Domain Clarifying Questions Card */}
            {currentPhase === "AWAITING_CLARIFICATION" && runState?.clarifyingQuestions && (
              <form
                onSubmit={handleClarifySubmit}
                className="rounded-xl border border-[#FFC900]/45 bg-[#0F1115] p-4 space-y-4 font-sans"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-[#FFC900]">
                    <HelpCircle className="w-4 h-4 shrink-0" />
                    <span>
                      {runState.pendingFollowUpMode
                        ? "Follow-Up Clarifications"
                        : "Brand & Feature Questions"}
                    </span>
                  </div>
                  <span className="text-[11px] text-neutral-400">
                    {runState.clarifyingQuestions.length} question(s)
                  </span>
                </div>

                {runState.clarifyingQuestions.map((q) => (
                  <div key={q.id} className="space-y-2 border-t border-[#1B1E24] pt-3 first:border-t-0 first:pt-0">
                    <label className="block text-xs font-semibold text-[#F5F3EF]">
                      {q.question}
                    </label>
                    <p className="text-[11px] text-neutral-400 leading-relaxed">{q.why}</p>

                    {/* Site Name input */}
                    {q.id === "site_name" && (
                      <input
                        type="text"
                        value={clarifySiteName}
                        onChange={(e) => {
                          setClarifySiteName(e.target.value);
                          setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }));
                        }}
                        placeholder={q.defaultValue || "e.g. Acme Studio"}
                        className="w-full px-3 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                      />
                    )}

                    {/* Interactive Design / Colors / Theme Studio */}
                    {q.type === "design" && (
                      <div className="space-y-3 rounded-lg border border-[#1B1E24] bg-[#08090B] p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] text-neutral-400 flex items-center gap-1">
                            <Palette className="w-3.5 h-3.5 text-[#FFC900]" />
                            Theme Mode
                          </span>
                          <div className="flex gap-1">
                            {(["system", "light", "dark"] as const).map((m) => (
                              <button
                                key={m}
                                type="button"
                                onClick={() =>
                                  setClarifyDesign((prev) => ({ ...prev, themeMode: m }))
                                }
                                className={`px-2 py-1 rounded text-[11px] capitalize border ${
                                  clarifyDesign.themeMode === m
                                    ? "border-[#FFC900] bg-[#FFC900]/15 text-[#FFC900]"
                                    : "border-[#1B1E24] text-neutral-400 hover:text-white"
                                }`}
                              >
                                {m}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          <span className="text-[11px] text-neutral-400 block">Color Palette</span>
                          <div className="grid grid-cols-2 gap-1.5">
                            {PALETTE_PRESETS.map((preset) => (
                              <button
                                key={preset.id}
                                type="button"
                                onClick={() =>
                                  setClarifyDesign((prev) => ({
                                    ...prev,
                                    palettePreset: preset.id,
                                  }))
                                }
                                className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-left text-[11px] ${
                                  clarifyDesign.palettePreset === preset.id
                                    ? "border-[#FFC900] bg-[#FFC900]/10 text-[#F5F3EF]"
                                    : "border-[#1B1E24] bg-[#0F1115] text-neutral-300 hover:border-neutral-700"
                                }`}
                              >
                                <span className="flex -space-x-1 shrink-0">
                                  {preset.swatches.map((hex) => (
                                    <span
                                      key={hex}
                                      className="w-3 h-3 rounded-full border border-black/40"
                                      style={{ backgroundColor: hex }}
                                    />
                                  ))}
                                </span>
                                <span className="truncate">{preset.label}</span>
                              </button>
                            ))}
                          </div>
                        </div>

                        {clarifyDesign.palettePreset === "custom" && (
                          <div className="grid grid-cols-3 gap-2 pt-1">
                            {(
                              [
                                { label: "Primary", key: "primaryColor" },
                                { label: "Accent", key: "accentColor" },
                                { label: "Background", key: "backgroundColor" },
                              ] as const
                            ).map((c) => (
                              <label
                                key={c.key}
                                className="flex items-center gap-1.5 text-[10px] text-neutral-300 bg-[#0F1115] border border-[#1B1E24] rounded px-2 py-1"
                              >
                                <input
                                  type="color"
                                  value={clarifyDesign[c.key] ?? "#2563EB"}
                                  onChange={(e) =>
                                    setClarifyDesign((prev) => ({
                                      ...prev,
                                      [c.key]: e.target.value,
                                    }))
                                  }
                                  className="w-4 h-4 bg-transparent border-0 cursor-pointer"
                                />
                                <span>{c.label}</span>
                              </label>
                            ))}
                          </div>
                        )}

                        <div className="space-y-1.5">
                          <span className="text-[11px] text-neutral-400 block">Visual Style</span>
                          <div className="flex flex-wrap gap-1.5">
                            {(
                              ["minimal", "saas", "editorial", "playful", "brutalist"] as const
                            ).map((mood) => (
                              <button
                                key={mood}
                                type="button"
                                onClick={() =>
                                  setClarifyDesign((prev) => ({ ...prev, styleMood: mood }))
                                }
                                className={`px-2.5 py-1 rounded text-[11px] capitalize border ${
                                  clarifyDesign.styleMood === mood
                                    ? "border-[#FFC900] bg-[#FFC900]/15 text-[#FFC900]"
                                    : "border-[#1B1E24] text-neutral-400 hover:text-white"
                                }`}
                              >
                                {mood}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Brand Logo Upload or Auto-Generate SVG */}
                    {q.type === "asset" && (
                      <div className="space-y-2 rounded-lg border border-[#1B1E24] bg-[#08090B] p-3">
                        <div className="grid grid-cols-2 gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setLogoMode("auto");
                              setAnswers((prev) => ({
                                ...prev,
                                [q.id]: "auto-generate-svg",
                              }));
                            }}
                            className={`px-2.5 py-2 rounded-lg border text-[11px] flex items-center justify-center gap-1.5 ${
                              logoMode === "auto"
                                ? "border-[#FFC900] bg-[#FFC900]/15 text-[#FFC900]"
                                : "border-[#1B1E24] text-neutral-300"
                            }`}
                          >
                            <Sparkles className="w-3.5 h-3.5" />
                            Auto-create SVG
                          </button>

                          <label
                            className={`px-2.5 py-2 rounded-lg border text-[11px] flex items-center justify-center gap-1.5 cursor-pointer ${
                              logoMode === "upload"
                                ? "border-[#FFC900] bg-[#FFC900]/15 text-[#FFC900]"
                                : "border-[#1B1E24] text-neutral-300 hover:border-neutral-600"
                            }`}
                          >
                            <ImagePlus className="w-3.5 h-3.5" />
                            Upload Logo
                            <input
                              type="file"
                              accept="image/*,.svg"
                              className="sr-only"
                              onChange={(e) => handleLogoUpload(e.target.files)}
                            />
                          </label>
                        </div>

                        {logoMode === "upload" && clarifyAssets[0] && (
                          <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-300 bg-[#0F1115] px-2.5 py-1.5 rounded border border-[#1B1E24]">
                            <span className="truncate">{clarifyAssets[0].filename} ready</span>
                            <button
                              type="button"
                              onClick={() => {
                                setClarifyAssets([]);
                                setLogoMode("auto");
                              }}
                              className="text-neutral-400 hover:text-white"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Domain Choice Buttons (e.g. RBAC vs Normal Auth) */}
                    {q.type === "choice" && q.options && (
                      <div className="space-y-1.5">
                        {q.options.map((opt) => (
                          <button
                            key={opt}
                            type="button"
                            onClick={() => setAnswers((prev) => ({ ...prev, [q.id]: opt }))}
                            className={`w-full text-left px-3 py-2 rounded-lg border text-xs flex items-center justify-between gap-2 transition ${
                              answers[q.id] === opt
                                ? "border-[#FFC900] bg-[#FFC900]/15 text-[#FFC900]"
                                : "border-[#1B1E24] bg-[#08090B] text-neutral-300 hover:border-neutral-600"
                            }`}
                          >
                            <span>{opt}</span>
                            {answers[q.id] === opt && <Check className="w-3.5 h-3.5 shrink-0" />}
                          </button>
                        ))}
                      </div>
                    )}

                    {/* Generic Free Text */}
                    {q.type === "text" && q.id !== "site_name" && (
                      <input
                        type="text"
                        value={answers[q.id] ?? ""}
                        onChange={(e) =>
                          setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))
                        }
                        placeholder={q.defaultValue ?? "Your answer..."}
                        className="w-full px-3 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                      />
                    )}

                    {/* Secret Keys */}
                    {q.type === "secrets" &&
                      (q.envKeys ?? []).map((envKey) => {
                        const revealed = Boolean(revealedSecrets[envKey]);
                        return (
                          <div key={envKey} className="space-y-1">
                            <span className="text-[11px] font-mono text-neutral-300 flex items-center gap-1">
                              <KeyRound className="w-3 h-3 text-[#FFC900]" />
                              {envKey}
                            </span>
                            <div className="relative flex items-center">
                              <input
                                type={revealed ? "text" : "password"}
                                autoComplete="new-password"
                                value={clarifyEnvVars[envKey] ?? ""}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setClarifyEnvVars((prev) => ({ ...prev, [envKey]: val }));
                                  setAnswers((prev) => ({ ...prev, [q.id]: "provided" }));
                                }}
                                placeholder={`Enter ${envKey}`}
                                className="w-full pl-3 pr-9 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                              />
                              <button
                                type="button"
                                aria-pressed={revealed}
                                aria-label={revealed ? `Hide ${envKey}` : `Show ${envKey}`}
                                onClick={() =>
                                  setRevealedSecrets((prev) => ({
                                    ...prev,
                                    [envKey]: !prev[envKey],
                                  }))
                                }
                                className="absolute right-2.5 text-neutral-400 hover:text-white"
                              >
                                {revealed ? (
                                  <EyeOff className="w-3.5 h-3.5" />
                                ) : (
                                  <Eye className="w-3.5 h-3.5" />
                                )}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                ))}

                <button
                  type="submit"
                  disabled={submittingClarify}
                  className="w-full py-2.5 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 disabled:opacity-50 transition"
                >
                  {submittingClarify ? "Planning Architecture..." : "Continue to Plan →"}
                </button>
              </form>
            )}

            {/* Plan Mode Review & Approval Card */}
            {currentPhase === "AWAITING_PLAN_APPROVAL" && editedPlan && (
              <div className="rounded-xl border border-[#FFC900]/50 bg-[#0F1115] p-4 space-y-3 font-sans">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-xs font-semibold text-[#FFC900]">
                      {runState?.pendingFollowUpMode
                        ? "Plan Mode: Review Change Plan"
                        : "Plan Mode: Review Architecture Plan"}
                    </p>
                    <p className="text-[11px] text-neutral-400 mt-0.5">
                      {runState?.pendingFollowUpPrompt
                        ? `Request: "${runState.pendingFollowUpPrompt}"`
                        : "Inspect routes, Prisma models, and steps before code generation."}
                    </p>
                  </div>
                  <span className="text-[10px] px-2 py-0.5 rounded bg-[#FFC900]/15 text-[#FFC900] border border-[#FFC900]/30 shrink-0">
                    {editedPlan.appName}
                  </span>
                </div>

                <p className="text-xs text-neutral-200 leading-relaxed">{editedPlan.summary}</p>

                {editedPlan.implementationPlan.length > 0 && (
                  <div className="space-y-1">
                    <span className="text-[11px] font-medium text-neutral-400">
                      Implementation Steps (one per line)
                    </span>
                    <textarea
                      rows={Math.min(7, Math.max(3, editedPlan.implementationPlan.length))}
                      value={editedPlan.implementationPlan.join("\n")}
                      onChange={(e) =>
                        setEditedPlan((prev) =>
                          prev
                            ? {
                                ...prev,
                                implementationPlan: e.target.value
                                  .split("\n")
                                  .map((s) => s.trim())
                                  .filter(Boolean),
                              }
                            : prev,
                        )
                      }
                      className="w-full px-2.5 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-[11px] text-[#F5F3EF] leading-relaxed focus:outline-none focus:border-[#FFC900]"
                    />
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2 text-[11px]">
                  <div className="space-y-1">
                    <span className="text-neutral-400">Pages / Routes</span>
                    <input
                      type="text"
                      value={editedPlan.routes.join(", ")}
                      onChange={(e) =>
                        setEditedPlan((prev) =>
                          prev
                            ? {
                                ...prev,
                                routes: e.target.value
                                  .split(",")
                                  .map((s) => s.trim())
                                  .filter(Boolean),
                              }
                            : prev,
                        )
                      }
                      className="w-full px-2 py-1.5 rounded border border-[#1B1E24] bg-[#08090B] text-[11px] font-mono text-[#F5F3EF]"
                    />
                  </div>
                  <div className="space-y-1">
                    <span className="text-neutral-400">DB Models</span>
                    <input
                      type="text"
                      value={editedPlan.dbTables.join(", ")}
                      onChange={(e) =>
                        setEditedPlan((prev) =>
                          prev
                            ? {
                                ...prev,
                                dbTables: e.target.value
                                  .split(",")
                                  .map((s) => s.trim())
                                  .filter(Boolean),
                              }
                            : prev,
                        )
                      }
                      className="w-full px-2 py-1.5 rounded border border-[#1B1E24] bg-[#08090B] text-[11px] font-mono text-[#F5F3EF]"
                    />
                  </div>
                </div>

                {editedPlan.prismaSchema.trim() && (
                  <details className="rounded-lg border border-[#1B1E24] bg-[#08090B] p-2">
                    <summary className="text-[11px] text-neutral-300 cursor-pointer select-none">
                      Edit Prisma 7 Schema
                    </summary>
                    <textarea
                      rows={8}
                      value={editedPlan.prismaSchema}
                      onChange={(e) =>
                        setEditedPlan((prev) =>
                          prev ? { ...prev, prismaSchema: e.target.value } : prev,
                        )
                      }
                      className="mt-2 w-full px-2 py-1.5 rounded border border-[#1B1E24] bg-[#0F1115] text-[11px] font-mono text-[#F5F3EF]"
                    />
                  </details>
                )}

                <form onSubmit={handleReplan} className="flex gap-1.5 pt-1">
                  <input
                    type="text"
                    value={planFeedback}
                    onChange={(e) => setPlanFeedback(e.target.value)}
                    placeholder="Request change to plan (e.g. add admin role)"
                    className="flex-1 px-2.5 py-1.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-[11px] text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                  />
                  <button
                    type="submit"
                    disabled={replanning || !planFeedback.trim()}
                    className="px-2.5 py-1.5 rounded-lg border border-[#1B1E24] bg-[#08090B] hover:border-[#FFC900] text-[11px] text-neutral-200 disabled:opacity-40"
                  >
                    {replanning ? "Revising..." : "Revise"}
                  </button>
                </form>

                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    disabled={submittingPlan || replanning}
                    onClick={() => handleApprovePlan(true)}
                    className="flex-1 py-2.5 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 disabled:opacity-50 transition"
                  >
                    {submittingPlan
                      ? "Starting..."
                      : runState?.pendingFollowUpMode
                        ? "Approve & Apply Changes →"
                        : "Approve & Build App →"}
                  </button>
                  <button
                    type="button"
                    disabled={submittingPlan}
                    onClick={() => handleApprovePlan(false)}
                    className="px-3 py-2 rounded-lg border border-[#1B1E24] text-xs text-neutral-400 hover:text-white"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {/* Live Token / Diff Output Stream */}
            <LiveTokenStreamCard
              streamText={streamBuffer}
              streamRole={streamRole}
              activePhase={currentPhase}
              isBuilding={isActiveBuild}
              onClear={() => setStreamBuffer("")}
            />

            {/* Live Stream Logs */}
            {events.map((evt, idx) => (
              <div key={idx} className="leading-relaxed">
                <span className="text-neutral-600 mr-1.5">
                  [{new Date(evt.timestamp).toLocaleTimeString()}]
                </span>
                <span className="text-[#FFC900] mr-1.5">{evt.phase}</span>
                <span className="text-neutral-300">{evt.message}</span>
              </div>
            ))}

            {runState?.error && currentPhase === "FAILED" && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-rose-300 flex items-start gap-2 font-sans">
                <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{runState.error}</span>
              </div>
            )}
          </div>

          {/* Follow-up Change Request Input */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitFollowUpPrompt();
            }}
            className="p-3 border-t border-[#1B1E24] space-y-1.5"
          >
            <div className="flex items-center justify-between text-[11px] text-neutral-500">
              <span>Add feature or change (Clarify + Plan Mode runs again)</span>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                disabled={!canFollowUp || iterating}
                value={followUpPrompt}
                onChange={(e) => setFollowUpPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void submitFollowUpPrompt();
                  }
                }}
                placeholder={
                  canFollowUp
                    ? "e.g. Add RBAC admin portal or Stripe checkout..."
                    : "Wait for current phase to finish..."
                }
                className="flex-1 px-3 py-2 rounded-lg border border-[#1B1E24] bg-[#0F1115] text-xs text-[#F5F3EF] placeholder:text-neutral-500 focus:outline-none focus:border-[#FFC900] disabled:opacity-50"
              />
              <button
                type="submit"
                disabled={!canFollowUp || iterating || !followUpPrompt.trim()}
                aria-label="Send follow-up change request"
                className="p-2 rounded-lg bg-[#FFC900] text-[#08090B] hover:brightness-110 disabled:opacity-40"
              >
                {iterating ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Send className="w-4 h-4" />
                )}
              </button>
            </div>
          </form>
        </aside>

        {/* Right: Live Preview / Code Explorer / Diff Viewer / Traces */}
        <section className="lg:col-span-8 flex flex-col min-h-0">
          <div className="border-b border-[#1B1E24] px-4 py-1.5 flex items-center justify-between gap-3 bg-[#0F1115]/50">
            <div
              role="tablist"
              aria-label="Workspace Output Views"
              className="flex items-center gap-1 overflow-x-auto flex-nowrap"
            >
              {WORKSPACE_TABS.map((t, idx) => {
                const selected = tab === t.id;
                const activateTab = (nextId: WorkspaceTabId) => {
                  setTab(nextId);
                  if (project?.runId && nextId === "diff") {
                    void loadCheckpointsAndDiff(project.runId);
                  } else if (project?.runId && nextId === "traces") {
                    void loadTraces(project.runId);
                  }
                };
                return (
                  <button
                    key={t.id}
                    ref={(el) => {
                      tabRefs.current[t.id] = el;
                    }}
                    id={`ws-tab-${t.id}`}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => activateTab(t.id)}
                    onKeyDown={(e) => {
                      let nextIdx = -1;
                      if (e.key === "ArrowRight") nextIdx = (idx + 1) % WORKSPACE_TABS.length;
                      else if (e.key === "ArrowLeft")
                        nextIdx = (idx - 1 + WORKSPACE_TABS.length) % WORKSPACE_TABS.length;
                      else if (e.key === "Home") nextIdx = 0;
                      else if (e.key === "End") nextIdx = WORKSPACE_TABS.length - 1;
                      if (nextIdx >= 0) {
                        e.preventDefault();
                        const nextTab = WORKSPACE_TABS[nextIdx]!;
                        activateTab(nextTab.id);
                        tabRefs.current[nextTab.id]?.focus();
                      }
                    }}
                    className={`relative shrink-0 text-xs px-3 py-2 rounded-md flex items-center gap-1.5 transition whitespace-nowrap ${
                      selected
                        ? "bg-[#1B1E24] text-[#F5F3EF] after:content-[''] after:absolute after:inset-x-1 after:bottom-0 after:border-b-2 after:border-[#FFC900]"
                        : "text-neutral-400 hover:text-[#F5F3EF]"
                    }`}
                  >
                    {t.id === "preview" && <Eye className="w-3.5 h-3.5" />}
                    {t.id === "code" && <Code2 className="w-3.5 h-3.5" />}
                    {t.id === "diff" && <FileDiff className="w-3.5 h-3.5" />}
                    {t.id === "traces" && <Activity className="w-3.5 h-3.5" />}
                    <span>
                      {t.label}
                      {t.id === "code" ? ` (${files.length})` : ""}
                      {t.id === "diff" && diffData ? ` (${diffData.files.length})` : ""}
                      {t.id === "traces" && traceData ? ` (${traceData.summary.spanCount})` : ""}
                    </span>
                  </button>
                );
              })}
            </div>

            {previewUrl && (
              <a
                href={previewUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs text-neutral-400 hover:text-[#FFC900] flex items-center gap-1 shrink-0"
              >
                Open Tab
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>

          {project?.repoUrl && (
            <div className="m-6 rounded-xl border border-[#FFC900]/40 bg-[#0F1115] p-6 space-y-3">
              <div className="flex items-center gap-2 text-emerald-400 text-sm font-semibold">
                <CheckCircle2 className="w-4 h-4" />
                Exported to Your GitHub! Idle VM Snapshot Saved.
              </div>
              <p className="text-xs text-neutral-400">
                Your generated Next.js 16 + Prisma + Supabase code is safely pushed to your own
                repository. Click Deploy on Vercel whenever you want to ship live, or switch to the
                Generated Code tab to inspect files.
              </p>
              <div className="flex flex-wrap gap-3 pt-1">
                <a
                  href={project.repoUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs font-medium text-[#F5F3EF] hover:border-neutral-600 flex items-center gap-1.5"
                >
                  <Github className="w-3.5 h-3.5" />
                  Open Repository
                </a>
                {project.vercelDeployUrl && (
                  <a
                    href={project.vercelDeployUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-4 py-2 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 flex items-center gap-1.5"
                  >
                    <Rocket className="w-3.5 h-3.5" />
                    Deploy to Vercel (with Env Keys)
                  </a>
                )}
              </div>
            </div>
          )}

          <div
            role="tabpanel"
            aria-labelledby="ws-tab-preview"
            hidden={tab !== "preview" || Boolean(project?.repoUrl)}
            className={tab === "preview" && !project?.repoUrl ? "flex-1 flex flex-col min-h-0" : ""}
          >
            <div className="flex-1 bg-black relative min-h-[540px]">
              {previewUrl ? (
                <iframe
                  src={previewUrl}
                  title="Live Next.js Preview"
                  sandbox="allow-scripts allow-forms allow-popups allow-same-origin"
                  className="w-full h-full border-0 bg-white"
                />
              ) : (
                <div className="h-full flex flex-col items-center justify-center text-center p-8 space-y-3">
                  {currentPhase === "FAILED" ? (
                    <XCircle className="w-8 h-8 text-rose-400" />
                  ) : isWaitingHuman ? (
                    <HelpCircle className="w-8 h-8 text-[#FFC900]" />
                  ) : runState?.sandboxState === "DESTROYED" ? (
                    <CheckCircle2 className="w-8 h-8 text-emerald-400" />
                  ) : (
                    <Loader2 className="w-8 h-8 text-[#FFC900] animate-spin" />
                  )}
                  <p className="text-sm font-medium text-[#F5F3EF]">
                    {currentPhase === "AWAITING_DB_SETUP"
                      ? "Waiting for Database & Secrets setup in popup..."
                      : currentPhase === "AWAITING_PLAN_APPROVAL"
                        ? "Review and approve your architecture plan on the left..."
                        : currentPhase === "AWAITING_CLARIFICATION"
                          ? "Answer brand and domain questions on the left..."
                          : currentPhase === "AWAITING_CONFIRMATION"
                            ? "Confirm destructive operation on the left..."
                            : runState?.sandboxState === "DESTROYED" && runState?.snapshot
                              ? "Idle sandbox destroyed after saving snapshot & pushing backup."
                              : currentPhase === "FAILED"
                                ? "Run failed — check harness logs on the left"
                                : "Building and verifying your Next.js 16 + Prisma + Supabase app..."}
                  </p>
                  <p className="text-xs text-neutral-500 max-w-md">
                    {runState?.sandboxState === "DESTROYED" && runState?.snapshot
                      ? "Inspect files in the Code tab, export to GitHub, or send a follow-up prompt below to rehydrate a fresh 2 GB microVM."
                      : "Every app uses server-side Prisma + Postgres queries plus TypeScript, Next.js build, and Gate 2 runtime verification."}
                  </p>
                </div>
              )}
            </div>
          </div>

          <div
            role="tabpanel"
            aria-labelledby="ws-tab-code"
            hidden={tab !== "code"}
            className={tab === "code" ? "flex-1 flex flex-col min-h-0" : ""}
          >
            <div className="flex-1 grid grid-cols-12 min-h-[540px]">
              <div className="col-span-4 border-r border-[#1B1E24] overflow-y-auto p-2 space-y-0.5 bg-[#08090B]">
                {files.map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => openFile(f)}
                    className={`w-full text-left px-2.5 py-1.5 rounded text-xs font-mono truncate ${
                      selectedFile === f
                        ? "bg-[#FFC900]/15 text-[#FFC900]"
                        : "text-neutral-400 hover:text-[#F5F3EF] hover:bg-[#0F1115]"
                    }`}
                  >
                    {f}
                  </button>
                ))}
              </div>
              <pre className="col-span-8 p-4 overflow-auto text-xs font-mono text-neutral-200 bg-[#0F1115]/40">
                {fileContent || "// Select a file from the left tree to inspect generated code"}
              </pre>
            </div>
          </div>

          <div
            role="tabpanel"
            aria-labelledby="ws-tab-diff"
            hidden={tab !== "diff"}
            className={tab === "diff" ? "flex-1 flex flex-col min-h-0" : ""}
          >
            <DiffAndCheckpointsPanel
              checkpoints={checkpoints}
              currentHash={currentCheckpointHash}
              diff={diffData}
              fromHash={diffFromHash}
              toHash={diffToHash}
              loading={loadingDiff}
              rollingBack={rollingBack}
              sandboxLive={runState?.sandboxState === "RUNNING"}
              onChangeFrom={(val) => {
                setDiffFromHash(val);
                if (project?.runId) void loadCheckpointsAndDiff(project.runId, val, diffToHash);
              }}
              onChangeTo={(val) => {
                setDiffToHash(val);
                if (project?.runId) void loadCheckpointsAndDiff(project.runId, diffFromHash, val);
              }}
              onRefresh={() => {
                if (project?.runId) void loadCheckpointsAndDiff(project.runId);
              }}
              onSelectCompare={(from, to) => {
                setDiffFromHash(from);
                setDiffToHash(to);
                if (project?.runId) void loadCheckpointsAndDiff(project.runId, from, to);
              }}
              onRequestRollback={(cp) => setRollbackCandidate(cp)}
            />
          </div>

          <div
            role="tabpanel"
            aria-labelledby="ws-tab-traces"
            hidden={tab !== "traces"}
            className={tab === "traces" ? "flex-1 flex flex-col min-h-0" : ""}
          >
            <TracesAndTelemetryPanel
              data={traceData}
              loading={loadingTraces}
              onRefresh={() => {
                if (project?.runId) void loadTraces(project.runId);
              }}
            />
          </div>
        </section>
      </div>

      {/* Native Database & Secrets Setup Popup (<dialog>) */}
      <dialog
        ref={dbDialogRef}
        aria-labelledby="db-setup-modal-title"
        onCancel={() => {
          setShowDbModal(false);
          setDbModalDismissed(true);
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
              onClick={() => {
                setShowDbModal(false);
                setDbModalDismissed(true);
              }}
              aria-label="Minimize database setup popup"
              className="text-neutral-500 hover:text-[#F5F3EF] p-1"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Supabase OAuth Connect Banner if not yet connected */}
          {!auth?.supabaseConnected && (
            <div className="rounded-xl border border-[#FFC900]/35 bg-[#08090B] p-3.5 flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs space-y-0.5">
                <p className="font-medium text-[#F5F3EF]">Connect Supabase for 1-click DB setup</p>
                <p className="text-neutral-400">
                  Authorizes Auth, Storage buckets, and returns right back to this workspace.
                </p>
              </div>
              <a
                href={`${API_URL}/api/auth/supabase?returnTo=/workspace/${params.projectId}`}
                className="px-3 py-2 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 inline-flex items-center gap-1.5"
              >
                <Database className="w-3.5 h-3.5" />
                Connect Supabase
              </a>
            </div>
          )}

          {/* Mode Tabs */}
          <div className="grid grid-cols-3 gap-2 text-xs">
            <button
              type="button"
              onClick={() => {
                setDbMode("existing");
                setDbError(null);
              }}
              className={`px-3 py-2 rounded-lg border font-medium transition ${
                dbMode === "existing"
                  ? "border-[#FFC900] bg-[#FFC900]/10 text-[#FFC900]"
                  : "border-[#1B1E24] bg-[#08090B] text-neutral-400 hover:text-neutral-200"
              }`}
            >
              Existing Supabase
            </button>
            <button
              type="button"
              onClick={() => {
                setDbMode("new");
                setDbError(null);
              }}
              className={`px-3 py-2 rounded-lg border font-medium transition ${
                dbMode === "new"
                  ? "border-[#FFC900] bg-[#FFC900]/10 text-[#FFC900]"
                  : "border-[#1B1E24] bg-[#08090B] text-neutral-400 hover:text-neutral-200"
              }`}
            >
              Create New Project
            </button>
            <button
              type="button"
              onClick={() => {
                setDbMode("custom");
                setDbError(null);
              }}
              className={`px-3 py-2 rounded-lg border font-medium transition ${
                dbMode === "custom"
                  ? "border-[#FFC900] bg-[#FFC900]/10 text-[#FFC900]"
                  : "border-[#1B1E24] bg-[#08090B] text-neutral-400 hover:text-neutral-200"
              }`}
            >
              Custom Postgres URL
            </button>
          </div>

          {/* Mode Fields */}
          {dbMode === "existing" && (
            <div className="space-y-3 text-xs">
              {supaProjects.length === 0 ? (
                <div className="rounded-lg border border-[#1B1E24] bg-[#08090B] p-3 text-neutral-400">
                  {auth?.supabaseConnected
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
                    onChange={(e) => setSelectedSupaId(e.target.value)}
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
                    onChange={(e) => {
                      setDbPassword(e.target.value);
                      if (dbError) setDbError(null);
                    }}
                    placeholder="Paste your Supabase database password"
                    className="w-full pl-3 pr-10 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-sm font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                  />
                  <button
                    type="button"
                    aria-pressed={showDbPassword}
                    aria-label={showDbPassword ? "Hide password" : "Show password"}
                    onClick={() => setShowDbPassword((v) => !v)}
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
                    onChange={(e) => setSelectedOrgId(e.target.value)}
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
                    onChange={(e) => setNewSupaName(e.target.value)}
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
                    onClick={() => setDbPassword(generateStrongDbPassword())}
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
                    onChange={(e) => setDbPassword(e.target.value)}
                    placeholder="Enter password (or auto-generate)"
                    className="w-full pl-3 pr-10 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-sm font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                  />
                  <button
                    type="button"
                    aria-pressed={showDbPassword}
                    aria-label={showDbPassword ? "Hide password" : "Show password"}
                    onClick={() => setShowDbPassword((v) => !v)}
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
                  onChange={(e) => {
                    setCustomDatabaseUrl(e.target.value);
                    if (dbError) setDbError(null);
                  }}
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
                  onChange={(e) => setCustomDirectUrl(e.target.value)}
                  placeholder="postgresql://postgres.ref:[PASSWORD]@...pooler.supabase.com:5432/postgres"
                  className="w-full px-3 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                />
              </div>
            </div>
          )}

          {/* Optional Integrations */}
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
                    addDbEnvPreset(["STRIPE_SECRET_KEY", "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY"])
                  }
                  className="px-2 py-1 rounded bg-[#1B1E24] hover:bg-neutral-700 text-neutral-200"
                >
                  + Stripe
                </button>
                <button
                  type="button"
                  onClick={() =>
                    addDbEnvPreset([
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
                  onClick={() => addDbEnvPreset(["RESEND_API_KEY"])}
                  className="px-2 py-1 rounded bg-[#1B1E24] hover:bg-neutral-700 text-neutral-200"
                >
                  + Resend
                </button>
                <button
                  type="button"
                  onClick={() => setDbExtraEnvs((prev) => [...prev, { key: "", value: "" }])}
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
                      setDbExtraEnvs((prev) =>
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
                      setDbExtraEnvs((prev) =>
                        prev.map((r, i) => (i === idx ? { ...r, value: val } : r)),
                      );
                    }}
                    placeholder="Secret value"
                    className="flex-1 px-2.5 py-1.5 rounded border border-[#1B1E24] bg-[#0F1115] font-mono text-[#F5F3EF]"
                  />
                  <button
                    type="button"
                    aria-label="Remove secret"
                    onClick={() => setDbExtraEnvs((prev) => prev.filter((_, i) => i !== idx))}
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
              onClick={() => void handleDbSetupSubmit(true)}
              className="px-3.5 py-2.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-neutral-300 hover:text-white hover:border-neutral-600 transition"
            >
              Skip DB (No Database)
            </button>

            <button
              type="button"
              disabled={submittingDb}
              onClick={() => void handleDbSetupSubmit(false)}
              className="px-5 py-2.5 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 disabled:opacity-50 flex items-center gap-2 transition"
            >
              {submittingDb && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
              {submittingDb ? "Verifying Postgres..." : "Save Encrypted & Continue →"}
            </button>
          </div>
        </div>
      </dialog>

      {/* Native Export to GitHub Modal (<dialog>) */}
      <dialog
        ref={exportDialogRef}
        aria-labelledby="export-github-title"
        onCancel={() => setShowExportModal(false)}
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
              onClick={() => setShowExportModal(false)}
              aria-label="Close export modal"
              className="text-neutral-500 hover:text-[#F5F3EF] p-1"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {!auth?.githubConnected ? (
            <div className="space-y-4 text-xs">
              <p className="text-neutral-300 leading-relaxed">
                Connect your GitHub account so next-amber can create the repository in{" "}
                <strong className="text-white">your</strong> GitHub and push clean code without
                secrets (only <code className="text-[#FFC900]">.env.example</code>).
              </p>
              <a
                href={`${API_URL}/api/auth/github?returnTo=/workspace/${params.projectId}`}
                className="w-full py-2.5 px-4 rounded-lg bg-[#FFC900] text-[#08090B] font-semibold flex items-center justify-center gap-2 hover:brightness-110 transition"
              >
                <Github className="w-4 h-4" />
                Connect GitHub &amp; Return Here
              </a>
            </div>
          ) : (
            <div className="space-y-4 text-xs">
              <p className="text-neutral-400 leading-relaxed">
                Connected as <strong className="text-[#F5F3EF]">@{auth.githubUser}</strong>.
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
                  onChange={(e) => setExportRepoName(e.target.value)}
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
                  onClick={() => setShowExportModal(false)}
                  className="px-3.5 py-2 rounded-lg border border-[#1B1E24] text-xs text-neutral-300 hover:text-white"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={publishing}
                  onClick={() => void handlePublishRepo()}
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
      {/* Native Checkpoint Rollback Confirmation Modal (<dialog>) */}
      <dialog
        ref={rollbackDialogRef}
        aria-labelledby="rollback-modal-title"
        onCancel={() => {
          if (!rollingBack) setRollbackCandidate(null);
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
              onClick={() => setRollbackCandidate(null)}
              aria-label="Close rollback confirmation"
              className="text-neutral-500 hover:text-[#F5F3EF] p-1"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <p className="text-xs text-neutral-300 leading-relaxed">
            This resets workspace files back to commit{" "}
            <code className="text-[#FFC900]">{rollbackCandidate?.shortHash}</code> (
            <span className="text-neutral-200">{rollbackCandidate?.message}</span>) and rebuilds the
            preview server. Uncommitted edits after that checkpoint will be discarded.
          </p>

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              autoFocus
              disabled={rollingBack}
              onClick={() => setRollbackCandidate(null)}
              className="px-3.5 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-neutral-200 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={rollingBack}
              onClick={() => void handleConfirmRollback()}
              className="px-4 py-2 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 disabled:opacity-50 flex items-center gap-1.5 transition"
            >
              {rollingBack && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {rollingBack ? "Rebuilding & Restarting..." : "Confirm Rollback"}
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}
