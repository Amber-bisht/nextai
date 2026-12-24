"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ThemeStyleDialog } from "@/components/ThemeStyleDialog";
import { ExportGithubDialog, RollbackConfirmDialog } from "@/components/WorkspaceDialogs";
import {
  ClarifyingQuestionsCard,
  DbSetupBannerCard,
  DestructiveConfirmCard,
  PlanApprovalCard,
  type HitlAppSpec,
  type HitlAssetUpload,
  type HitlDesignPreferences,
} from "@/components/WorkspaceHitlCards";
import {
  DiffAndCheckpointsPanel,
  TracesAndTelemetryPanel,
  type ConversationTurnRecord,
  type GitCheckpointItem,
} from "@/components/WorkspacePhase4Panels";
import { DbSetupController } from "@/components/workspace/DbSetupController";
import { FollowUpComposer } from "@/components/workspace/FollowUpComposer";
import { WorkspaceChatFeed } from "@/components/workspace/WorkspaceChatFeed";
import { useRunConnection } from "@/components/workspace/useRunConnection";
import { useWorkspaceInspector } from "@/components/workspace/useWorkspaceInspector";
import { WorkspaceHeader } from "@/components/workspace/WorkspaceHeader";
import {
  CodePanel,
  ExportedRepoBanner,
  PreviewPanel,
  WorkspaceTabBar,
  type WorkspaceTabId,
} from "@/components/workspace/WorkspaceOutputPanels";
import { apiFetch, apiUrl, fetchAuthStatus, toErrorMessage, type AuthStatus } from "@/lib/api";
import { readFileAsBase64, useStableCallback } from "@/lib/hooks";
import {
  ACTIVE_RUN_PHASES,
  MIN_REPLAN_FEEDBACK_CHARS,
  type ProjectRecord,
  type RunStateSnapshot,
} from "@/lib/types";

const NO_TURNS: ConversationTurnRecord[] = [];

const WAITING_PHASES = new Set([
  "AWAITING_DB_SETUP",
  "AWAITING_CONFIRMATION",
  "AWAITING_CLARIFICATION",
  "AWAITING_PLAN_APPROVAL",
]);

const DEFAULT_DESIGN: HitlDesignPreferences = {
  multiTheme: false,
  themeMode: "dark",
  palettePreset: "midnight-amber",
  styleMood: "minimal",
  lightTheme: { palettePreset: "modern-slate" },
  darkTheme: { palettePreset: "midnight-amber" },
};

export default function WorkspacePage() {
  const params = useParams<{ projectId: string }>();
  const router = useRouter();

  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [project, setProject] = useState<ProjectRecord | null>(null);
  const [projectLoadError, setProjectLoadError] = useState<string | null>(null);
  const [projectReloadKey, setProjectReloadKey] = useState(0);
  const [tab, setTab] = useState<WorkspaceTabId>("preview");
  const [actionError, setActionError] = useState<string | null>(null);
  const [previewReloadKey, setPreviewReloadKey] = useState(0);

  // DB & Design setup popups
  const [showDbModal, setShowDbModal] = useState(false);
  const [dbModalDismissed, setDbModalDismissed] = useState(false);
  const [showDesignModal, setShowDesignModal] = useState(false);

  // Destructive confirmation + clarifier HITL state
  const [confirmPhrase, setConfirmPhrase] = useState("");
  const [submittingConfirm, setSubmittingConfirm] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [clarifyEnvVars, setClarifyEnvVars] = useState<Record<string, string>>({});
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [clarifySiteName, setClarifySiteName] = useState("");
  const [clarifyDesign, setClarifyDesign] = useState<HitlDesignPreferences>(DEFAULT_DESIGN);
  const [clarifyAssets, setClarifyAssets] = useState<HitlAssetUpload[]>([]);
  const [logoMode, setLogoMode] = useState<"auto" | "upload">("auto");
  const [submittingClarify, setSubmittingClarify] = useState(false);

  // Plan mode, follow-ups, migrations
  const [editedPlan, setEditedPlan] = useState<HitlAppSpec | null>(null);
  const [planVersion, setPlanVersion] = useState(0);
  const [planEnvVars, setPlanEnvVars] = useState<Record<string, string>>({});
  const [revealedPlanSecrets, setRevealedPlanSecrets] = useState<Record<string, boolean>>({});
  const [planFeedback, setPlanFeedback] = useState("");
  const [submittingPlan, setSubmittingPlan] = useState(false);
  const [replanning, setReplanning] = useState(false);
  const [iterating, setIterating] = useState(false);
  const [draftSuggestion, setDraftSuggestion] = useState<{ id: number; prompt: string } | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [migrating, setMigrating] = useState(false);

  // GitHub export + rollback
  const [showExportModal, setShowExportModal] = useState(false);
  const [exportRepoName, setExportRepoName] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [exportingEnv, setExportingEnv] = useState(false);
  const [wakingPreview, setWakingPreview] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [rollbackCandidate, setRollbackCandidate] = useState<GitCheckpointItem | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackError, setRollbackError] = useState<string | null>(null);

  const runId = project?.runId ?? null;
  const inspector = useWorkspaceInspector(runId);
  const lastServerSpec = useRef<string | null>(null);
  const inspectorSignature = useRef<string | null>(null);

  const handleSnapshot = useCallback(
    (snap: RunStateSnapshot) => {
      if (snap.appSpec) {
        // Only replace the editable plan when the server sends a different one, so syncs
        // do not overwrite what the user is editing.
        const specJson = JSON.stringify(snap.appSpec);
        if (specJson !== lastServerSpec.current) {
          lastServerSpec.current = specJson;
          setEditedPlan(snap.appSpec);
          setPlanVersion((v) => v + 1);
        }
        const plannedSpecs = snap.appSpec.envSpecs ?? [];
        if (snap.phase === "AWAITING_PLAN_APPROVAL" && plannedSpecs.length > 0) {
          setPlanEnvVars((prev) => {
            const next: Record<string, string> = {};
            for (const spec of plannedSpecs) next[spec.name] = prev[spec.name] ?? "";
            return next;
          });
        }
      }
      if (snap.design) setClarifyDesign((prev) => ({ ...prev, ...snap.design }));

      if (snap.phase !== "AWAITING_DB_SETUP") {
        setShowDbModal(false);
        setDbModalDismissed(false);
      }

      if (snap.clarifyingQuestions) {
        const questions = snap.clarifyingQuestions;
        setAnswers((prev) => {
          const next = { ...prev };
          for (const q of questions) {
            if (!next[q.id] && (q.defaultValue || q.options?.[0])) {
              next[q.id] = q.defaultValue ?? q.options?.[0] ?? "";
            }
          }
          return next;
        });
        const siteName = questions.find((q) => q.id === "site_name" && q.defaultValue);
        if (siteName?.defaultValue) setClarifySiteName((cur) => cur || siteName.defaultValue || "");
      }

      // Files / checkpoints / diff / traces only reload when something they depend on changed,
      // not on every sync (W4).
      const hasCode =
        snap.phase === "READY" ||
        Boolean(snap.snapshot) ||
        (snap.sandboxState === "RUNNING" &&
          (snap.phase === "GENERATE_CODE" || snap.phase === "GATE_CHECK" || snap.phase === "REPAIR"));
      const terminal = snap.phase === "READY" || snap.phase === "FAILED";
      const signature = [
        snap.phase,
        snap.sandboxState ?? "",
        snap.conversationTurns?.length ?? 0,
        snap.checkpoints?.[snap.checkpoints.length - 1] ?? "",
        snap.snapshot?.fileCount ?? "",
      ].join("|");
      if ((hasCode || terminal) && signature !== inspectorSignature.current) {
        inspectorSignature.current = signature;
        if (hasCode) {
          void inspector.loadFiles();
          void inspector.loadCheckpointsAndDiff();
        }
        if (terminal) void inspector.loadTraces();
      }
    },
    [inspector],
  );

  const goHome = useCallback(() => router.replace("/"), [router]);

  const conn = useRunConnection(runId, { onSnapshot: handleSnapshot, onUnauthorized: goHome });
  const {
    runState,
    currentPhase,
    setCurrentPhase,
    events,
    previewUrl,
    setPreviewUrl,
    streamStatus,
    tokenBus,
    syncNow,
    openStream,
  } = conn;

  // Live refresh of Generated Code file list as write/patch/delete tool events arrive during active builds.
  const loadLiveFiles = inspector.loadFiles;
  const lastWriteRefreshCount = useRef(0);
  useEffect(() => {
    if (!runId || (currentPhase !== "GENERATE_CODE" && currentPhase !== "REPAIR")) return;
    let writeCount = 0;
    for (const evt of events) {
      if (/^(?:Repair tool|Tool):\s*(?:writeFile|applyPatch|deleteFile|generateImage)\b/i.test(evt.message)) {
        writeCount += 1;
      }
    }
    if (writeCount <= lastWriteRefreshCount.current) return;
    lastWriteRefreshCount.current = writeCount;
    const timer = setTimeout(() => {
      void loadLiveFiles();
    }, 700);
    return () => clearTimeout(timer);
  }, [runId, currentPhase, events, loadLiveFiles]);

  // Auth
  useEffect(() => {
    const controller = new AbortController();
    void fetchAuthStatus(controller.signal).then((status) => {
      if (controller.signal.aborted) return;
      if (!status?.authenticated) {
        router.replace("/");
        return;
      }
      setAuth(status);
    });
    return () => controller.abort();
  }, [router]);

  // Project record
  useEffect(() => {
    const controller = new AbortController();
    setProjectLoadError(null);
    void apiFetch<{ project?: ProjectRecord }>(
      `/api/projects/${encodeURIComponent(params.projectId)}`,
      { signal: controller.signal, fallbackError: "Could not load this project." },
    ).then((res) => {
      if (res.aborted || controller.signal.aborted) return;
      if (res.status === 401) {
        router.replace("/");
        return;
      }
      if (!res.ok || !res.data?.project) {
        setProjectLoadError(
          res.status === 404
            ? "This project was not found, or it belongs to another account."
            : (res.error ?? "Could not load this project."),
        );
        return;
      }
      const proj = res.data.project;
      setProject(proj);
      setExportRepoName(
        proj.githubRepoName ||
          proj.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "") ||
          "nextai-app",
      );
      if (proj.design) setClarifyDesign((prev) => ({ ...prev, ...proj.design }));
    });
    return () => controller.abort();
  }, [params.projectId, router, projectReloadKey]);

  // Run state + live stream, once per run
  useEffect(() => {
    if (!runId) return;
    void syncNow();
    openStream();
  }, [runId, syncNow, openStream]);

  useEffect(() => {
    if (currentPhase === "AWAITING_DB_SETUP" && !dbModalDismissed) setShowDbModal(true);
  }, [currentPhase, dbModalDismissed]);

  const refreshProjectMeta = useCallback(async () => {
    const res = await apiFetch<{ project?: ProjectRecord }>(
      `/api/projects/${encodeURIComponent(params.projectId)}`,
    );
    const proj = res.data?.project;
    if (res.ok && proj) {
      setProject(proj);
      if (proj.design) setClarifyDesign((prev) => ({ ...prev, ...proj.design }));
    }
  }, [params.projectId]);

  // ---- Run actions -------------------------------------------------------------------------

  const handleConfirmRollback = useStableCallback(async () => {
    if (!runId || !rollbackCandidate) return;
    setRollbackError(null);
    setRollingBack(true);
    try {
      const res = await apiFetch<{ previewUrl?: string }>(`/api/runs/${runId}/rollback`, {
        json: { commitHash: rollbackCandidate.hash },
        fallbackError: "Checkpoint rollback failed.",
      });
      if (!res.ok) {
        setRollbackError(res.error);
        return;
      }
      if (res.data?.previewUrl) setPreviewUrl(res.data.previewUrl);
      setPreviewReloadKey((k) => k + 1);
      setRollbackCandidate(null);
      await Promise.all([
        syncNow(),
        inspector.loadFiles(),
        inspector.setDiffRange("", ""),
        inspector.loadTraces(),
      ]);
    } finally {
      setRollingBack(false);
    }
  });

  const handleDbConfigured = useStableCallback(() => {
    setShowDbModal(false);
    setDbModalDismissed(false);
    setCurrentPhase("QUEUED");
    openStream();
    void syncNow();
  });

  const handleConfirm = useStableCallback(async (confirmed: boolean) => {
    if (!runId) return;
    const required = runState?.pendingConfirmation?.requiredPhrase;
    if (confirmed && required && confirmPhrase.trim() !== required) {
      setActionError(`Type ${required} exactly to confirm.`);
      return;
    }
    setActionError(null);
    setSubmittingConfirm(true);
    try {
      const res = await apiFetch(`/api/runs/${runId}/confirm`, {
        json: { confirmed, confirmationPhrase: confirmPhrase.trim() },
        fallbackError: "Confirmation failed.",
      });
      if (!res.ok) {
        setActionError(res.error);
        return;
      }
      setConfirmPhrase("");
      if (confirmed) openStream();
      await syncNow();
    } finally {
      setSubmittingConfirm(false);
    }
  });

  const handleCancelRun = useStableCallback(async () => {
    if (!runId) return;
    setActionError(null);
    const res = await apiFetch(`/api/runs/${runId}/cancel`, {
      method: "POST",
      fallbackError: "Could not cancel run.",
    });
    if (!res.ok) {
      setActionError(res.error);
      return;
    }
    await syncNow();
  });

  const handleLogoUpload = useStableCallback(async (filesList: FileList | null) => {
    const file = filesList?.[0];
    if (!file) return;
    if (file.size > 1_500_000) {
      setActionError(`Logo "${file.name}" exceeds 1.5MB limit.`);
      return;
    }
    const base64 = await readFileAsBase64(file);
    if (!base64) return;
    const cleanExt = file.name.split(".").pop()?.toLowerCase() || "png";
    const filename = `logo.${cleanExt}`;
    setClarifyAssets([{ filename, base64, mimeType: file.type || "image/png" }]);
    setLogoMode("upload");
    setAnswers((prev) => ({ ...prev, site_logo: `Uploaded custom logo (${filename})` }));
  });

  const handleClarifySubmit = useStableCallback(async (e: FormEvent) => {
    e.preventDefault();
    if (!runId || !project) return;
    setActionError(null);
    setSubmittingClarify(true);
    try {
      const cleanedEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(clarifyEnvVars)) {
        if (v.trim()) cleanedEnv[k] = v.trim();
      }

      const questions = runState?.clarifyingQuestions ?? [];
      const finalAnswers = { ...answers };
      const hasDesignQuestion = questions.some((q) => q.type === "design");
      const hasAssetQuestion = questions.some((q) => q.type === "asset");
      const hasSiteNameQuestion = questions.some((q) => q.id === "site_name");

      if (hasSiteNameQuestion && clarifySiteName.trim()) {
        finalAnswers.site_name = clarifySiteName.trim();
      }
      if (hasDesignQuestion) {
        finalAnswers.site_design = clarifyDesign.multiTheme
          ? `multi-theme (light: ${clarifyDesign.lightTheme?.palettePreset ?? "modern-slate"}, dark: ${
              clarifyDesign.darkTheme?.palettePreset ?? "midnight-amber"
            }), ${clarifyDesign.styleMood ?? "minimal"} style`
          : `${clarifyDesign.themeMode ?? "dark"} theme, ${
              clarifyDesign.palettePreset ?? "midnight-amber"
            } palette, ${clarifyDesign.styleMood ?? "minimal"} style`;
      }
      if (hasAssetQuestion && logoMode === "auto") finalAnswers.site_logo = "auto-generate-logo";

      const res = await apiFetch(`/api/runs/${runId}/resume`, {
        json: {
          answers: finalAnswers,
          siteName: clarifySiteName.trim().length >= 2 ? clarifySiteName.trim() : undefined,
          design: hasDesignQuestion ? clarifyDesign : undefined,
          assets: logoMode === "upload" && clarifyAssets.length > 0 ? clarifyAssets : undefined,
          envVars: Object.keys(cleanedEnv).length > 0 ? cleanedEnv : undefined,
        },
        fallbackError: "Failed to resume build with answers.",
      });
      if (!res.ok) {
        setActionError(res.error);
        return;
      }
      // Secrets were handed to the API; do not keep them in browser memory (W7).
      setClarifyEnvVars({});
      setRevealedSecrets({});
      openStream();
      await Promise.all([refreshProjectMeta(), syncNow()]);
    } finally {
      setSubmittingClarify(false);
    }
  });

  const handleApprovePlan = useStableCallback(async (approved: boolean) => {
    if (!runId || !project) return;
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
      if (Object.keys(collected).length > 0) envPayload = collected;
    }

    setSubmittingPlan(true);
    try {
      const res = await apiFetch(`/api/runs/${runId}/approve-plan`, {
        json: {
          approved,
          appSpec: approved ? (editedPlan ?? undefined) : undefined,
          envVars: approved ? envPayload : undefined,
        },
        fallbackError: "Failed to approve plan.",
      });
      if (!res.ok) {
        setActionError(res.error);
        return;
      }
      setPlanEnvVars({});
      setRevealedPlanSecrets({});
      if (approved) openStream();
      await Promise.all([refreshProjectMeta(), syncNow()]);
    } finally {
      setSubmittingPlan(false);
    }
  });

  const handleReplan = useStableCallback(async (e: FormEvent) => {
    e.preventDefault();
    const feedback = planFeedback.trim();
    if (!runId || feedback.length < MIN_REPLAN_FEEDBACK_CHARS) return;
    setActionError(null);
    setReplanning(true);
    try {
      const res = await apiFetch(`/api/runs/${runId}/replan`, {
        json: { feedback },
        fallbackError: "Failed to revise plan.",
      });
      if (!res.ok) {
        setActionError(res.error);
        return;
      }
      setPlanFeedback("");
      openStream();
    } finally {
      setReplanning(false);
    }
  });

  const submitFollowUp = useStableCallback(
    async (prompt: string, requirePlanApproval: boolean): Promise<boolean> => {
      if (!runId) return false;
      setActionError(null);
      setIterating(true);
      try {
        // `mode` is omitted: the server's triage decides between ask / edit / feature.
        const res = await apiFetch(`/api/runs/${runId}/iterate`, {
          json: { prompt, requirePlanApproval },
          fallbackError: "Follow-up request failed.",
        });
        if (!res.ok) {
          setActionError(res.error);
          return false;
        }
        tokenBus.clear();
        setPreviewUrl(null);
        setAnswers({});
        setClarifyEnvVars({});
        setPlanEnvVars({});
        setRevealedPlanSecrets({});
        setClarifyAssets([]);
        setCurrentPhase("PREFLIGHT");
        openStream();
        return true;
      } finally {
        setIterating(false);
      }
    },
  );

  const handleRetryBuild = useStableCallback(async () => {
    if (!runId || retrying) return;
    setActionError(null);
    setRetrying(true);
    try {
      const res = await apiFetch(`/api/runs/${runId}/retry`, {
        method: "POST",
        fallbackError: "Could not resume build.",
      });
      if (!res.ok) {
        setActionError(res.error);
        return;
      }
      tokenBus.clear();
      setPreviewUrl(null);
      setCurrentPhase("GENERATE_CODE");
      openStream();
      await syncNow();
    } finally {
      setRetrying(false);
    }
  });

  const handleMigrate = useStableCallback(async () => {
    if (!runId) return;
    setActionError(null);
    setMigrating(true);
    try {
      const res = await apiFetch(`/api/runs/${runId}/migrate`, {
        json: { allowDestructive: false },
        fallbackError: "Migration failed.",
      });
      if (!res.ok) setActionError(res.error);
      await syncNow();
    } finally {
      setMigrating(false);
    }
  });

  const publish = useStableCallback(async (fromDialog: boolean) => {
    if (!runId || !project) return;
    setExportError(null);
    setActionError(null);
    setPublishing(true);
    try {
      const res = await apiFetch<{ repoUrl?: string; vercelDeployUrl?: string }>(
        `/api/runs/${runId}/publish`,
        {
          json: {
            repoName: exportRepoName.trim() || project.githubRepoName,
            visibility: "private",
          },
          fallbackError: "GitHub export failed.",
        },
      );
      if (!res.ok || !res.data?.repoUrl || !res.data.vercelDeployUrl) {
        const message = res.error ?? "GitHub export failed.";
        if (fromDialog) setExportError(message);
        else setActionError(message);
        return;
      }
      const { repoUrl, vercelDeployUrl } = res.data;
      setProject((prev) => (prev ? { ...prev, repoUrl, vercelDeployUrl, status: "DEPLOYED" } : prev));
      setPreviewUrl(null);
      setShowExportModal(false);
      void syncNow();
    } finally {
      setPublishing(false);
    }
  });

  // ---- Stable callbacks for memoized children ----------------------------------------------

  const openDbPopup = useStableCallback(() => {
    setDbModalDismissed(false);
    setShowDbModal(true);
  });
  const minimizeDbPopup = useStableCallback(() => {
    setShowDbModal(false);
    setDbModalDismissed(true);
  });
  const selectTab = useStableCallback((nextId: WorkspaceTabId) => {
    setTab(nextId);
    if (nextId === "diff") void inspector.loadCheckpointsAndDiff();
    else if (nextId === "traces") void inspector.loadTraces();
  });
  const openFile = useStableCallback((path: string) => void inspector.openFile(path));
  const changeAnswer = useStableCallback((qId: string, val: string) =>
    setAnswers((prev) => ({ ...prev, [qId]: val })),
  );
  const clearAssets = useStableCallback(() => {
    setClarifyAssets([]);
    setLogoMode("auto");
  });
  const changeEnvVar = useStableCallback((envKey: string, val: string) =>
    setClarifyEnvVars((prev) => ({ ...prev, [envKey]: val })),
  );
  const toggleRevealSecret = useStableCallback((envKey: string) =>
    setRevealedSecrets((prev) => ({ ...prev, [envKey]: !prev[envKey] })),
  );
  const changePlanEnvVar = useStableCallback((name: string, value: string) =>
    setPlanEnvVars((prev) => ({ ...prev, [name]: value })),
  );
  const toggleRevealPlanSecret = useStableCallback((name: string) =>
    setRevealedPlanSecrets((prev) => ({ ...prev, [name]: !prev[name] })),
  );
  const onConfirmCard = useStableCallback((confirmed: boolean) => void handleConfirm(confirmed));
  const onApprovePlan = useStableCallback((approved: boolean) => void handleApprovePlan(approved));
  const onLogoUpload = useStableCallback((files: FileList | null) => void handleLogoUpload(files));
  const onClarifySubmit = useStableCallback((e: FormEvent) => void handleClarifySubmit(e));
  const onReplan = useStableCallback((e: FormEvent) => void handleReplan(e));
  const onCancel = useStableCallback(() => void handleCancelRun());
  const onSelectSuggestion = useStableCallback((text: string) =>
    setDraftSuggestion((prev) => ({ id: (prev?.id ?? 0) + 1, prompt: text })),
  );
  const onMigrate = useStableCallback(() => void handleMigrate());
  const onOpenExport = useStableCallback(() => {
    setExportError(null);
    setShowExportModal(true);
  });
  const handleExportEnv = useStableCallback(async () => {
    if (!runId || exportingEnv) return;
    setActionError(null);
    setExportingEnv(true);
    try {
      const res = await fetch(apiUrl(`/api/runs/${encodeURIComponent(runId)}/env-export`), {
        credentials: "include",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        setActionError(toErrorMessage(body, "Could not export .env.local."));
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = ".env.local";
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      setActionError(toErrorMessage(err, "Could not export .env.local."));
    } finally {
      setExportingEnv(false);
    }
  });
  const handleWakePreview = useStableCallback(async () => {
    if (!runId || wakingPreview) return;
    setActionError(null);
    setWakingPreview(true);
    try {
      const res = await apiFetch<{ ok?: boolean; previewUrl?: string }>(
        `/api/runs/${encodeURIComponent(runId)}/wake`,
        { method: "POST", fallbackError: "Could not wake live preview." },
      );
      if (!res.ok) {
        setActionError(res.error ?? "Could not wake live preview.");
        return;
      }
      if (res.data?.previewUrl) {
        setPreviewUrl(res.data.previewUrl);
        setPreviewReloadKey((k) => k + 1);
      } else {
        setPreviewUrl(null);
        setCurrentPhase("BOOT_SANDBOX");
      }
      openStream();
      void syncNow();
    } finally {
      setWakingPreview(false);
    }
  });
  const onPushUpdate = useStableCallback(() => void publish(false));
  const onPublishFromDialog = useStableCallback(() => void publish(true));
  const onCloseExport = useStableCallback(() => setShowExportModal(false));
  const onChangeFrom = useStableCallback((val: string) =>
    inspector.setDiffRange(val, inspector.diffToHash),
  );
  const onChangeTo = useStableCallback((val: string) =>
    inspector.setDiffRange(inspector.diffFromHash, val),
  );
  const onRefreshDiff = useStableCallback(() => void inspector.loadCheckpointsAndDiff());
  const onSelectCompare = useStableCallback((from: string, to: string) =>
    inspector.setDiffRange(from, to),
  );
  const onRequestRollback = useStableCallback((cp: GitCheckpointItem) => {
    setRollbackError(null);
    setRollbackCandidate(cp);
  });
  const onRefreshTraces = useStableCallback(() => void inspector.loadTraces());
  const onCloseRollback = useStableCallback(() => {
    if (!rollingBack) setRollbackCandidate(null);
  });
  const onConfirmRollback = useStableCallback(() => void handleConfirmRollback());

  // ---- Derived view state -------------------------------------------------------------------

  const isWaitingHuman = WAITING_PHASES.has(currentPhase);
  const isActiveBuild = ACTIVE_RUN_PHASES.has(currentPhase);
  const turns = runState?.conversationTurns ?? NO_TURNS;

  const hasWorkspaceSource = Boolean(
    previewUrl || runState?.sandboxState === "RUNNING" || runState?.snapshot,
  );
  const canFollowUp = (currentPhase === "READY" || currentPhase === "FAILED") && hasWorkspaceSource;
  const canExportGithub = Boolean(runId && !project?.repoUrl && currentPhase === "READY");
  const canExportEnv = Boolean(
    runId &&
      ((runState?.envKeys?.length ?? 0) > 0 ||
        (project?.envKeys?.length ?? 0) > 0 ||
        project?.supabaseProjectId),
  );
  const canPushUpdate = Boolean(
    project?.repoUrl && currentPhase === "READY" && runState?.sandboxState === "RUNNING",
  );
  const displayCredits = runState?.creditsUsed ?? project?.creditsUsed ?? 0;
  const showMigrate =
    currentPhase === "READY" &&
    runState?.migrationApplied === false &&
    Boolean(project?.supabaseProjectId || runState?.envKeys?.includes("DATABASE_URL"));

  if (projectLoadError && !project) {
    return (
      <div className="min-h-screen bg-background text-foreground flex flex-col items-center justify-center gap-4 p-6 text-center">
        <XCircle className="w-6 h-6 text-rose-400" />
        <p className="text-sm text-rose-300 max-w-md">{projectLoadError}</p>
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={() => setProjectReloadKey((k) => k + 1)}>
            Try again
          </Button>
          <Button asChild>
            <Link href="/dashboard">Back to dashboard</Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen lg:h-screen overflow-x-hidden lg:overflow-hidden bg-[#090B0F] text-[#F5F3EF] flex flex-col">
      <WorkspaceHeader
        project={project}
        title={project?.name ?? "Loading project..."}
        displayCredits={displayCredits}
        isAdmin={Boolean(auth?.isAdmin)}
        currentPhase={currentPhase}
        isActiveBuild={isActiveBuild}
        isWaitingHuman={isWaitingHuman}
        showMigrate={showMigrate}
        migrating={migrating}
        canExportGithub={canExportGithub}
        canExportEnv={canExportEnv}
        exportingEnv={exportingEnv}
        canPushUpdate={canPushUpdate}
        publishing={publishing}
        onCancel={onCancel}
        onOpenDbSetup={openDbPopup}
        onMigrate={onMigrate}
        onOpenExport={onOpenExport}
        onExportEnv={handleExportEnv}
        onPushUpdate={onPushUpdate}
      />

      {/* Main Split Body */}
      <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 lg:grid-rows-[minmax(0,1fr)] min-w-0 min-h-0 lg:overflow-hidden">
        <aside className="lg:col-span-4 min-w-0 border-b lg:border-b-0 lg:border-r border-white/[0.08] flex flex-col min-h-0 lg:h-full lg:overflow-hidden bg-[#0B0D12]">
          <WorkspaceChatFeed
            project={project}
            runState={runState}
            currentPhase={currentPhase}
            isActiveBuild={isActiveBuild}
            turns={turns}
            events={events}
            tokenBus={tokenBus}
            streamStatus={streamStatus}
            actionError={actionError}
            retrying={retrying}
            onRetry={() => void handleRetryBuild()}
            onSelectSuggestion={canFollowUp && !isActiveBuild ? onSelectSuggestion : undefined}
            hitlContent={
              <>
                {currentPhase === "AWAITING_DB_SETUP" && (
                  <DbSetupBannerCard onOpenPopup={openDbPopup} />
                )}

                {currentPhase === "AWAITING_CONFIRMATION" && runState?.pendingConfirmation && (
                  <DestructiveConfirmCard
                    confirmation={runState.pendingConfirmation}
                    confirmPhrase={confirmPhrase}
                    submittingConfirm={submittingConfirm}
                    onChangePhrase={setConfirmPhrase}
                    onConfirm={onConfirmCard}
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
                    onSubmit={onClarifySubmit}
                    onChangeAnswer={changeAnswer}
                    onChangeSiteName={setClarifySiteName}
                    onOpenDesignModal={() => setShowDesignModal(true)}
                    onChangeLogoMode={setLogoMode}
                    onLogoUpload={onLogoUpload}
                    onClearAssets={clearAssets}
                    onChangeEnvVar={changeEnvVar}
                    onToggleRevealSecret={toggleRevealSecret}
                  />
                )}

                {currentPhase === "AWAITING_PLAN_APPROVAL" && editedPlan && (
                  <PlanApprovalCard
                    key={planVersion}
                    pendingFollowUpMode={Boolean(runState?.pendingFollowUpMode)}
                    pendingFollowUpPrompt={runState?.pendingFollowUpPrompt}
                    editedPlan={editedPlan}
                    configuredEnvKeys={runState?.envKeys ?? project?.envKeys ?? []}
                    planEnvVars={planEnvVars}
                    revealedPlanSecrets={revealedPlanSecrets}
                    planFeedback={planFeedback}
                    replanning={replanning}
                    submittingPlan={submittingPlan}
                    onChangePlanEnvVar={changePlanEnvVar}
                    onToggleRevealPlanSecret={toggleRevealPlanSecret}
                    onChangeFeedback={setPlanFeedback}
                    onReplan={onReplan}
                    onApprove={onApprovePlan}
                  />
                )}
              </>
            }
          />

          <FollowUpComposer
            canFollowUp={canFollowUp}
            isActiveBuild={isActiveBuild}
            iterating={iterating}
            defaultReviewPlan={Boolean(runState?.requirePlanApproval)}
            draftRequest={draftSuggestion}
            onSubmit={submitFollowUp}
            onCancel={onCancel}
          />
        </aside>

        {/* Right: Live Preview / Code Explorer / Diff Viewer / Traces */}
        <section className="lg:col-span-8 min-w-0 flex flex-col min-h-0 lg:h-full lg:overflow-hidden bg-[#111318]">
          <WorkspaceTabBar
            tab={tab}
            fileCount={inspector.files.length}
            diffFileCount={inspector.diffData ? inspector.diffData.files.length : null}
            spanCount={inspector.traceData ? inspector.traceData.summary.spanCount : null}
            previewUrl={previewUrl}
            onSelectTab={selectTab}
          />

          {project?.repoUrl && (
            <ExportedRepoBanner
              repoUrl={project.repoUrl}
              vercelDeployUrl={project.vercelDeployUrl}
            />
          )}

          <div
            role="tabpanel"
            aria-labelledby="ws-tab-preview"
            hidden={tab !== "preview"}
            className={tab === "preview" ? "flex-1 flex flex-col min-h-0 overflow-hidden" : ""}
          >
            <PreviewPanel
              previewUrl={previewUrl}
              reloadKey={previewReloadKey}
              currentPhase={currentPhase}
              isWaitingHuman={isWaitingHuman}
              sandboxState={runState?.sandboxState}
              hasSnapshot={Boolean(runState?.snapshot)}
              wakingPreview={wakingPreview}
              onWakePreview={handleWakePreview}
            />
          </div>

          <div
            role="tabpanel"
            aria-labelledby="ws-tab-code"
            hidden={tab !== "code"}
            className={tab === "code" ? "flex-1 flex flex-col min-h-0 overflow-hidden" : ""}
          >
            <CodePanel
              files={inspector.files}
              selectedFile={inspector.selectedFile}
              fileContent={inspector.fileContent}
              onOpenFile={openFile}
            />
          </div>

          <div
            role="tabpanel"
            aria-labelledby="ws-tab-diff"
            hidden={tab !== "diff"}
            className={tab === "diff" ? "flex-1 flex flex-col min-h-0 overflow-hidden" : ""}
          >
            <DiffAndCheckpointsPanel
              checkpoints={inspector.checkpoints}
              currentHash={inspector.currentCheckpointHash}
              diff={inspector.diffData}
              fromHash={inspector.diffFromHash}
              toHash={inspector.diffToHash}
              loading={inspector.loadingDiff}
              rollingBack={rollingBack}
              sandboxLive={runState?.sandboxState === "RUNNING"}
              onChangeFrom={onChangeFrom}
              onChangeTo={onChangeTo}
              onRefresh={onRefreshDiff}
              onSelectCompare={onSelectCompare}
              onRequestRollback={onRequestRollback}
            />
          </div>

          <div
            role="tabpanel"
            aria-labelledby="ws-tab-traces"
            hidden={tab !== "traces"}
            className={tab === "traces" ? "flex-1 flex flex-col min-h-0 overflow-hidden" : ""}
          >
            <TracesAndTelemetryPanel
              data={inspector.traceData}
              loading={inspector.loadingTraces}
              onRefresh={onRefreshTraces}
            />
          </div>
        </section>
      </div>

      <DbSetupController
        open={showDbModal}
        runId={runId}
        projectId={params.projectId}
        supabaseConnected={Boolean(project?.supabaseConnected)}
        authKnown={project !== null}
        onMinimize={minimizeDbPopup}
        onConfigured={handleDbConfigured}
      />

      <ThemeStyleDialog
        open={showDesignModal}
        value={clarifyDesign}
        onClose={() => setShowDesignModal(false)}
        onSave={(next) => {
          setClarifyDesign(next);
          setShowDesignModal(false);
        }}
      />

      <ExportGithubDialog
        open={showExportModal}
        projectId={params.projectId}
        githubConnected={Boolean(auth?.githubConnected)}
        githubUser={auth?.githubUser ?? null}
        exportRepoName={exportRepoName}
        publishing={publishing}
        exportError={exportError}
        onClose={onCloseExport}
        onChangeRepoName={setExportRepoName}
        onPublish={onPublishFromDialog}
      />

      <RollbackConfirmDialog
        candidate={rollbackCandidate}
        rollingBack={rollingBack}
        error={rollbackError}
        onClose={onCloseRollback}
        onConfirm={onConfirmRollback}
      />
    </div>
  );
}
