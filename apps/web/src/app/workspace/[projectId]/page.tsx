"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  Activity,
  ArrowLeft,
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
  Send,
  Sparkles,
  Terminal,
  XCircle,
} from "lucide-react";
import {
  DbSetupDialog,
  ExportGithubDialog,
  RollbackConfirmDialog,
  type SupabaseOrgOption,
  type SupabaseProjectOption,
} from "@/components/WorkspaceDialogs";
import {
  ClarifyingQuestionsCard,
  DbSetupBannerCard,
  DestructiveConfirmCard,
  PlanApprovalCard,
  type HitlAppSpec,
  type HitlAssetUpload,
  type HitlClarifyingQuestion,
  type HitlDesignPreferences,
  type HitlPendingConfirmation,
} from "@/components/WorkspaceHitlCards";
import {
  ConversationMemoryCard,
  DiffAndCheckpointsPanel,
  LiveTokenStreamContainer,
  TokenStreamBus,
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

interface ProjectRecord {
  id: string;
  name: string;
  prompt: string;
  runId: string;
  design?: HitlDesignPreferences;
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

interface RunStateSnapshot {
  id: string;
  traceId?: string;
  phase: string;
  sandboxState?: string;
  envKeys?: string[];
  design?: HitlDesignPreferences;
  assets?: string[];
  requireDbSetup?: boolean;
  dbSetupCompleted?: boolean;
  pendingFollowUpPrompt?: string;
  pendingFollowUpMode?: boolean;
  migrationApplied?: boolean;
  migrationError?: string;
  appSpec?: HitlAppSpec;
  clarifyingQuestions?: HitlClarifyingQuestion[];
  pendingConfirmation?: HitlPendingConfirmation;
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

  const tokenBus = useMemo(() => new TokenStreamBus(), []);
  const [checkpoints, setCheckpoints] = useState<GitCheckpointItem[]>([]);
  const [currentCheckpointHash, setCurrentCheckpointHash] = useState<string | undefined>(undefined);
  const [diffFromHash, setDiffFromHash] = useState("");
  const [diffToHash, setDiffToHash] = useState("");
  const diffFromRef = useRef("");
  const diffToRef = useRef("");
  diffFromRef.current = diffFromHash;
  diffToRef.current = diffToHash;

  const [diffData, setDiffData] = useState<RunDiffResponse | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [rollbackCandidate, setRollbackCandidate] = useState<GitCheckpointItem | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [traceData, setTraceData] = useState<RunTracesResponse | null>(null);
  const [loadingTraces, setLoadingTraces] = useState(false);

  // DB Setup Popup state
  const [showDbModal, setShowDbModal] = useState(false);
  const [dbModalDismissed, setDbModalDismissed] = useState(false);
  const [supaProjects, setSupaProjects] = useState<SupabaseProjectOption[]>([]);
  const [supaOrgs, setSupaOrgs] = useState<SupabaseOrgOption[]>([]);
  const [dbMode, setDbMode] = useState<"existing" | "new" | "custom">("existing");
  const [selectedSupaId, setSelectedSupaId] = useState("");
  const [selectedOrgId, setSelectedOrgId] = useState("");
  const [newSupaName, setNewSupaName] = useState("");
  const [dbPassword, setDbPassword] = useState("");
  const [showDbPassword, setShowDbPassword] = useState(false);
  const [customDatabaseUrl, setCustomDatabaseUrl] = useState("");
  const [customDirectUrl, setCustomDirectUrl] = useState("");
  const [submittingDb, setSubmittingDb] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);

  // Clarifier HITL state
  const [confirmPhrase, setConfirmPhrase] = useState("");
  const [submittingConfirm, setSubmittingConfirm] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [clarifyEnvVars, setClarifyEnvVars] = useState<Record<string, string>>({});
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [clarifySiteName, setClarifySiteName] = useState("");
  const [clarifyDesign, setClarifyDesign] = useState<HitlDesignPreferences>({
    themeMode: "system",
    palettePreset: "modern-slate",
    styleMood: "minimal",
    primaryColor: "#0F172A",
    accentColor: "#2563EB",
    backgroundColor: "#FFFFFF",
  });
  const [clarifyAssets, setClarifyAssets] = useState<HitlAssetUpload[]>([]);
  const [logoMode, setLogoMode] = useState<"auto" | "upload">("auto");
  const [submittingClarify, setSubmittingClarify] = useState(false);

  // Plan Mode + Iterate + Export states
  const [editedPlan, setEditedPlan] = useState<HitlAppSpec | null>(null);
  const [planEnvVars, setPlanEnvVars] = useState<Record<string, string>>({});
  const [revealedPlanSecrets, setRevealedPlanSecrets] = useState<Record<string, boolean>>({});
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

  const tabRefs = useRef<Record<WorkspaceTabId, HTMLButtonElement | null>>({
    preview: null,
    code: null,
    diff: null,
    traces: null,
  });
  const sseRef = useRef<EventSource | null>(null);

  // Use refs for diffFrom/diffTo defaults so this callback stays identity-stable and never restarts SSE
  const loadCheckpointsAndDiff = useCallback(
    async (runId: string, fromOverride?: string, toOverride?: string) => {
      setLoadingDiff(true);
      try {
        const from = fromOverride !== undefined ? fromOverride : diffFromRef.current;
        const to = toOverride !== undefined ? toOverride : diffToRef.current;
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
    [],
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

  const syncRunState = useCallback(
    async (runId: string) => {
      const res = await fetch(`${API_URL}/api/runs/${runId}`, { credentials: "include" });
      if (!res.ok) return;
      const snap = (await res.json()) as RunStateSnapshot;
      setRunState(snap);
      setCurrentPhase(snap.phase);
      setPreviewUrl(snap.previewUrl ?? null);
      if (snap.appSpec) {
        setEditedPlan(snap.appSpec);
        const plannedSpecs = snap.appSpec.envSpecs ?? [];
        if (snap.phase === "AWAITING_PLAN_APPROVAL" && plannedSpecs.length > 0) {
          setPlanEnvVars((prev) => {
            const next: Record<string, string> = {};
            for (const spec of plannedSpecs) {
              next[spec.name] = prev[spec.name] ?? "";
            }
            return next;
          });
        }
      }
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
    },
    [loadCheckpointsAndDiff, loadTraces],
  );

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
          if (
            prevPhase !== parsed.phase &&
            ["PLAN", "GENERATE_CODE", "REPAIR"].includes(parsed.phase)
          ) {
            tokenBus.clear();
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
          if (chunk.delta) {
            tokenBus.pushChunk(chunk.role, chunk.delta);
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
    [syncRunState, tokenBus],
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
            .then((res: { projects?: SupabaseProjectOption[] }) => {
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
            .then((res: { orgs?: SupabaseOrgOption[] }) => {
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

  // Project + Run state + SSE subscription (runs once per projectId)
  useEffect(() => {
    let active = true;
    fetch(`${API_URL}/api/projects/${params.projectId}`, { credentials: "include" })
      .then((r) => {
        if (r.status === 401) {
          router.replace("/");
          return null;
        }
        return r.json();
      })
      .then((res: { project?: ProjectRecord } | null) => {
        if (!active || !res?.project) return;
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
      active = false;
      sseRef.current?.close();
    };
  }, [params.projectId, router, syncRunState, openRunEventStream]);

  useEffect(() => {
    if (currentPhase === "AWAITING_DB_SETUP" && !dbModalDismissed) {
      setShowDbModal(true);
    }
  }, [currentPhase, dbModalDismissed]);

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

  async function handleDbSetupSubmit(skipDb: boolean) {
    if (!project) return;
    setDbError(null);
    setSubmittingDb(true);

    try {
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
        const supaJson = (await supaRes.json()) as {
          project?: SupabaseProjectOption;
          error?: string;
        };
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
      if (confirmed) openRunEventStream(project.runId);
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

    let envPayload: Record<string, string> | undefined;
    if (approved && editedPlan?.envSpecs && editedPlan.envSpecs.length > 0) {
      const configuredSet = new Set([...(runState?.envKeys ?? []), ...(project.envKeys ?? [])]);
      const collected: Record<string, string> = {};
      for (const spec of editedPlan.envSpecs) {
        const raw = (planEnvVars[spec.name] ?? "").trim();
        if (raw.length > 0) {
          collected[spec.name] = raw;
        } else if (spec.required && !configuredSet.has(spec.name)) {
          setActionError(
            `Required environment variable "${spec.name}" (${spec.valueType}) must be provided before building.`,
          );
          document.getElementById(`plan-env-${spec.name}`)?.focus();
          return;
        }
      }
      if (Object.keys(collected).length > 0) {
        envPayload = collected;
      }
    }

    setSubmittingPlan(true);
    try {
      const res = await fetch(`${API_URL}/api/runs/${project.runId}/approve-plan`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          approved,
          appSpec: approved ? (editedPlan ?? undefined) : undefined,
          envVars: approved ? envPayload : undefined,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setActionError(data.error ?? "Failed to approve plan");
        return;
      }
      setPlanEnvVars({});
      setRevealedPlanSecrets({});
      if (approved) openRunEventStream(project.runId);
      await Promise.all([refreshProjectMeta(project.id), syncRunState(project.runId)]);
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
      tokenBus.clear();
      setPreviewUrl(null);
      setAnswers({});
      setClarifyEnvVars({});
      setPlanEnvVars({});
      setRevealedPlanSecrets({});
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

          {project?.runId && (
            <Link
              href={`/session/${project.runId}`}
              title="Inspect full prompts, model breakdown, latency, diffs & traces"
              className="text-xs px-2.5 py-1 rounded-md border border-[#1B1E24] bg-[#0F1115] text-neutral-300 hover:text-[#FFC900] hover:border-[#FFC900]/40 inline-flex items-center gap-1.5 transition"
            >
              <Activity className="w-3.5 h-3.5 text-[#FFC900]" />
              <span>Debug Session</span>
            </Link>
          )}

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
            {currentPhase === "AWAITING_DB_SETUP" && (
              <DbSetupBannerCard
                submittingDb={submittingDb}
                onOpenPopup={() => {
                  setDbModalDismissed(false);
                  setShowDbModal(true);
                }}
                onSkipDb={() => void handleDbSetupSubmit(true)}
              />
            )}

            {currentPhase === "AWAITING_CONFIRMATION" && runState?.pendingConfirmation && (
              <DestructiveConfirmCard
                confirmation={runState.pendingConfirmation}
                confirmPhrase={confirmPhrase}
                submittingConfirm={submittingConfirm}
                onChangePhrase={setConfirmPhrase}
                onConfirm={(confirmed) => void handleConfirm(confirmed)}
              />
            )}

            {currentPhase === "AWAITING_CLARIFICATION" && runState?.clarifyingQuestions && (
              <ClarifyingQuestionsCard
                pendingFollowUpMode={Boolean(runState.pendingFollowUpMode)}
                questions={runState.clarifyingQuestions}
                answers={answers}
                clarifySiteName={clarifySiteName}
                clarifyDesign={clarifyDesign}
                clarifyAssets={clarifyAssets}
                logoMode={logoMode}
                clarifyEnvVars={clarifyEnvVars}
                revealedSecrets={revealedSecrets}
                submittingClarify={submittingClarify}
                onSubmit={handleClarifySubmit}
                onChangeAnswer={(qId, val) => setAnswers((prev) => ({ ...prev, [qId]: val }))}
                onChangeSiteName={setClarifySiteName}
                onChangeDesign={setClarifyDesign}
                onChangeLogoMode={setLogoMode}
                onLogoUpload={handleLogoUpload}
                onClearAssets={() => {
                  setClarifyAssets([]);
                  setLogoMode("auto");
                }}
                onChangeEnvVar={(envKey, val) =>
                  setClarifyEnvVars((prev) => ({ ...prev, [envKey]: val }))
                }
                onToggleRevealSecret={(envKey) =>
                  setRevealedSecrets((prev) => ({ ...prev, [envKey]: !prev[envKey] }))
                }
              />
            )}

            {currentPhase === "AWAITING_PLAN_APPROVAL" && editedPlan && (
              <PlanApprovalCard
                pendingFollowUpMode={Boolean(runState?.pendingFollowUpMode)}
                pendingFollowUpPrompt={runState?.pendingFollowUpPrompt}
                editedPlan={editedPlan}
                configuredEnvKeys={runState?.envKeys ?? project?.envKeys ?? []}
                planEnvVars={planEnvVars}
                revealedPlanSecrets={revealedPlanSecrets}
                planFeedback={planFeedback}
                replanning={replanning}
                submittingPlan={submittingPlan}
                onChangePlan={setEditedPlan}
                onChangePlanEnvVar={(name, value) =>
                  setPlanEnvVars((prev) => ({ ...prev, [name]: value }))
                }
                onToggleRevealPlanSecret={(name) =>
                  setRevealedPlanSecrets((prev) => ({ ...prev, [name]: !prev[name] }))
                }
                onChangeFeedback={setPlanFeedback}
                onReplan={handleReplan}
                onApprove={(approved) => void handleApprovePlan(approved)}
              />
            )}

            <LiveTokenStreamContainer
              bus={tokenBus}
              activePhase={currentPhase}
              isBuilding={isActiveBuild}
            />

            {events.map((evt) => (
              <div key={eventKey(evt)} className="leading-relaxed">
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

      <DbSetupDialog
        open={showDbModal}
        apiUrl={API_URL}
        projectId={params.projectId}
        supabaseConnected={Boolean(auth?.supabaseConnected)}
        supaProjects={supaProjects}
        supaOrgs={supaOrgs}
        dbMode={dbMode}
        selectedSupaId={selectedSupaId}
        selectedOrgId={selectedOrgId}
        newSupaName={newSupaName}
        dbPassword={dbPassword}
        showDbPassword={showDbPassword}
        customDatabaseUrl={customDatabaseUrl}
        customDirectUrl={customDirectUrl}
        submittingDb={submittingDb}
        dbError={dbError}
        onMinimize={() => {
          setShowDbModal(false);
          setDbModalDismissed(true);
        }}
        onSetDbMode={(mode) => {
          setDbMode(mode);
          setDbError(null);
        }}
        onSetSelectedSupaId={setSelectedSupaId}
        onSetSelectedOrgId={setSelectedOrgId}
        onSetNewSupaName={setNewSupaName}
        onSetDbPassword={(val) => {
          setDbPassword(val);
          if (dbError) setDbError(null);
        }}
        onToggleShowDbPassword={() => setShowDbPassword((v) => !v)}
        onGeneratePassword={() => setDbPassword(generateStrongDbPassword())}
        onSetCustomDatabaseUrl={(val) => {
          setCustomDatabaseUrl(val);
          if (dbError) setDbError(null);
        }}
        onSetCustomDirectUrl={setCustomDirectUrl}
        onSubmit={(skipDb) => void handleDbSetupSubmit(skipDb)}
      />

      <ExportGithubDialog
        open={showExportModal}
        apiUrl={API_URL}
        projectId={params.projectId}
        githubConnected={Boolean(auth?.githubConnected)}
        githubUser={auth?.githubUser ?? null}
        exportRepoName={exportRepoName}
        publishing={publishing}
        exportError={exportError}
        onClose={() => setShowExportModal(false)}
        onChangeRepoName={setExportRepoName}
        onPublish={() => void handlePublishRepo()}
      />

      <RollbackConfirmDialog
        candidate={rollbackCandidate}
        rollingBack={rollingBack}
        onClose={() => {
          if (!rollingBack) setRollbackCandidate(null);
        }}
        onConfirm={() => void handleConfirmRollback()}
      />
    </div>
  );
}
