"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Code2,
  Database,
  ExternalLink,
  Eye,
  HelpCircle,
  KeyRound,
  Loader2,
  Rocket,
  Send,
  Terminal,
  XCircle,
} from "lucide-react";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

interface ProjectRecord {
  id: string;
  name: string;
  prompt: string;
  runId: string;
  supabaseProjectId?: string;
  supabaseProjectName?: string;
  githubRepoName?: string;
  repoUrl?: string;
  vercelDeployUrl?: string;
  status: string;
}

interface RunEvent {
  timestamp: string;
  phase: string;
  message: string;
}

interface ClarifyingQuestion {
  id: string;
  question: string;
  why: string;
  type: "choice" | "text" | "secrets";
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
  phase: string;
  envKeys?: string[];
  migrationApplied?: boolean;
  migrationError?: string;
  appSpec?: AppSpec;
  clarifyingQuestions?: ClarifyingQuestion[];
  pendingConfirmation?: PendingConfirmation;
  previewUrl?: string;
  error?: string;
}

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

export default function WorkspacePage() {
  const params = useParams<{ projectId: string }>();
  const router = useRouter();
  const [project, setProject] = useState<ProjectRecord | null>(null);
  const [runState, setRunState] = useState<RunStateSnapshot | null>(null);
  const [currentPhase, setCurrentPhase] = useState("QUEUED");
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [tab, setTab] = useState<"preview" | "code">("preview");
  const [files, setFiles] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<string>("");
  const [publishing, setPublishing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Interactive HITL states
  const [confirmPhrase, setConfirmPhrase] = useState("");
  const [submittingConfirm, setSubmittingConfirm] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [clarifyEnvVars, setClarifyEnvVars] = useState<Record<string, string>>({});
  const [submittingClarify, setSubmittingClarify] = useState(false);
  const [editedPlan, setEditedPlan] = useState<AppSpec | null>(null);
  const [planFeedback, setPlanFeedback] = useState("");
  const [submittingPlan, setSubmittingPlan] = useState(false);
  const [replanning, setReplanning] = useState(false);
  const [followUpPrompt, setFollowUpPrompt] = useState("");
  const [iterating, setIterating] = useState(false);
  const [migrating, setMigrating] = useState(false);

  const syncRunState = useCallback(async (runId: string) => {
    const res = await fetch(`${API_URL}/api/runs/${runId}`, { credentials: "include" });
    if (!res.ok) return;
    const snap = (await res.json()) as RunStateSnapshot;
    setRunState(snap);
    setCurrentPhase(snap.phase);
    if (snap.previewUrl) setPreviewUrl(snap.previewUrl);
    if (snap.appSpec) setEditedPlan(snap.appSpec);

    if (snap.clarifyingQuestions) {
      setAnswers((prev) => {
        const next = { ...prev };
        for (const q of snap.clarifyingQuestions!) {
          if (!next[q.id] && (q.defaultValue || q.options?.[0])) {
            next[q.id] = q.defaultValue ?? q.options?.[0] ?? "";
          }
        }
        return next;
      });
    }

    if (snap.phase === "READY") {
      fetch(`${API_URL}/api/runs/${runId}/files`, { credentials: "include" })
        .then((r) => (r.ok ? r.json() : { files: [] }))
        .then((fRes: { files?: string[] }) => setFiles(fRes.files ?? []))
        .catch(() => {});
    }
  }, []);

  useEffect(() => {
    let es: EventSource | undefined;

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
        void syncRunState(proj.runId);

        es = new EventSource(`${API_URL}/api/runs/${proj.runId}/stream`, {
          withCredentials: true,
        });

        const onEvt = (e: MessageEvent) => {
          const parsed = JSON.parse(e.data) as RunEvent;
          setCurrentPhase(parsed.phase);
          setEvents((prev) => [...prev, parsed]);
          if (
            parsed.phase === "AWAITING_CONFIRMATION" ||
            parsed.phase === "AWAITING_CLARIFICATION" ||
            parsed.phase === "AWAITING_PLAN_APPROVAL" ||
            parsed.phase === "READY" ||
            parsed.phase === "FAILED"
          ) {
            void syncRunState(proj.runId);
          }
        };

        for (const p of [
          ...PHASES,
          "QUEUED",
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
          void syncRunState(proj.runId);
          es?.close();
        });

        es.onerror = () => es?.close();
      })
      .catch(() => {});

    return () => {
      es?.close();
    };
  }, [params.projectId, router, syncRunState]);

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
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setActionError(data.error ?? "Confirmation failed");
        return;
      }
      setConfirmPhrase("");
      await syncRunState(project.runId);
    } finally {
      setSubmittingConfirm(false);
    }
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
      const res = await fetch(`${API_URL}/api/runs/${project.runId}/resume`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          answers,
          envVars: Object.keys(cleanedEnv).length > 0 ? cleanedEnv : undefined,
        }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setActionError(data.error ?? "Failed to resume run");
        return;
      }
      await syncRunState(project.runId);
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
          appSpec: approved ? editedPlan ?? undefined : undefined,
        }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setActionError(data.error ?? "Failed to approve plan");
        return;
      }
      await syncRunState(project.runId);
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
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setActionError(data.error ?? "Failed to revise plan");
        return;
      }
      setPlanFeedback("");
    } finally {
      setReplanning(false);
    }
  }

  async function handleIterate(e: React.FormEvent) {
    e.preventDefault();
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
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setActionError(data.error ?? "Follow-up request failed");
        return;
      }
      setFollowUpPrompt("");
      setPreviewUrl(null);
      setCurrentPhase("PREFLIGHT");

      // Reopen SSE stream if previous one closed at DONE
      const es = new EventSource(`${API_URL}/api/runs/${project.runId}/stream`, {
        withCredentials: true,
      });
      const onEvt = (evt: MessageEvent) => {
        const parsed = JSON.parse(evt.data) as RunEvent;
        setCurrentPhase(parsed.phase);
        setEvents((prev) => [...prev, parsed]);
        if (parsed.phase === "AWAITING_CONFIRMATION" || parsed.phase === "READY" || parsed.phase === "FAILED") {
          void syncRunState(project.runId);
        }
      };
      for (const p of [...PHASES, "AWAITING_CONFIRMATION", "FAILED"]) {
        es.addEventListener(p, onEvt as EventListener);
      }
      es.addEventListener("DONE", (evt) => {
        const done = JSON.parse((evt as MessageEvent).data) as {
          phase: string;
          previewUrl?: string;
        };
        setCurrentPhase(done.phase);
        if (done.previewUrl) setPreviewUrl(done.previewUrl);
        void syncRunState(project.runId);
        es.close();
      });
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
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setActionError(data.error ?? "Migration failed");
      }
      await syncRunState(project.runId);
    } finally {
      setMigrating(false);
    }
  }

  async function handlePublish() {
    if (!project) return;
    setActionError(null);
    setPublishing(true);
    try {
      const res = await fetch(`${API_URL}/api/runs/${project.runId}/publish`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: project.githubRepoName }),
      });
      const data = (await res.json()) as {
        repoUrl?: string;
        vercelDeployUrl?: string;
        error?: string;
      };
      if (data.repoUrl && data.vercelDeployUrl) {
        setProject((prev) =>
          prev
            ? { ...prev, repoUrl: data.repoUrl, vercelDeployUrl: data.vercelDeployUrl }
            : prev,
        );
        setPreviewUrl(null);
      } else {
        setActionError(data.error ?? "Publish failed");
      }
    } finally {
      setPublishing(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#08090B] text-[#F5F3EF] flex flex-col">
      {/* Header */}
      <header className="border-b border-[#1B1E24] px-6 py-3 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Link
            href="/dashboard"
            className="text-neutral-400 hover:text-[#F5F3EF] p-1.5 rounded border border-[#1B1E24]"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
          </Link>
          <Terminal className="w-4 h-4 text-[#FFC900]" />
          <span className="font-semibold text-sm text-[#F5F3EF]">
            {project?.name ?? "Workspace"}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {currentPhase === "READY" && !project?.repoUrl && (
            <button
              onClick={handlePublish}
              disabled={publishing}
              className="text-xs flex items-center gap-1.5 bg-[#FFC900] text-[#08090B] font-semibold px-3.5 py-1.5 rounded-lg hover:brightness-105 disabled:opacity-50 transition"
            >
              <Rocket className="w-3.5 h-3.5" />
              {publishing ? "Pushing..." : "Push to GitHub & Deploy"}
            </button>
          )}
        </div>
      </header>

      {/* Split Workspace */}
      <main className="flex-1 grid grid-cols-1 lg:grid-cols-12">
        {/* Left: Prompt + Stepper + HITL + Logs + Iterate */}
        <section className="lg:col-span-5 border-r border-[#1B1E24] p-5 flex flex-col gap-4">
          <div className="rounded-lg border border-[#1B1E24] bg-[#0F1115] p-3.5 space-y-2">
            <span className="text-[10px] uppercase tracking-wider text-neutral-500">
              Prompt
            </span>
            <p className="text-xs text-[#F5F3EF] leading-relaxed">
              {project?.prompt ?? "Loading..."}
            </p>
            {runState?.envKeys && runState.envKeys.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[#1B1E24]">
                <KeyRound className="w-3 h-3 text-[#FFC900]" />
                {runState.envKeys.map((k) => (
                  <span
                    key={k}
                    className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#08090B] border border-[#1B1E24] text-neutral-400"
                  >
                    {k}
                  </span>
                ))}
              </div>
            )}
          </div>

          {actionError && (
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              {actionError}
            </div>
          )}

          {/* Phase Stepper */}
          <div className="flex flex-wrap gap-1.5">
            {PHASES.map((phase) => {
              const active = currentPhase === phase;
              return (
                <span
                  key={phase}
                  className={`text-[11px] px-2.5 py-1 rounded border ${
                    active
                      ? "border-[#FFC900] bg-[#FFC900]/10 text-[#FFC900] font-medium"
                      : "border-[#1B1E24] bg-[#0F1115] text-neutral-500"
                  }`}
                >
                  {phase}
                </span>
              );
            })}
            {currentPhase === "AWAITING_CONFIRMATION" && (
              <span className="text-[11px] px-2.5 py-1 rounded border border-red-500/50 bg-red-500/10 text-red-300 flex items-center gap-1">
                <AlertTriangle className="w-3 h-3" /> AWAITING_CONFIRMATION
              </span>
            )}
            {currentPhase === "AWAITING_CLARIFICATION" && (
              <span className="text-[11px] px-2.5 py-1 rounded border border-[#FFC900]/60 bg-[#FFC900]/10 text-[#FFC900] flex items-center gap-1">
                <HelpCircle className="w-3 h-3" /> AWAITING_CLARIFICATION
              </span>
            )}
            {currentPhase === "AWAITING_PLAN_APPROVAL" && (
              <span className="text-[11px] px-2.5 py-1 rounded border border-[#FFC900]/60 bg-[#FFC900]/10 text-[#FFC900] flex items-center gap-1">
                <CheckCircle2 className="w-3 h-3" /> AWAITING_PLAN_APPROVAL
              </span>
            )}
            {currentPhase === "FAILED" && (
              <span className="text-[11px] px-2.5 py-1 rounded border border-red-500/50 bg-red-500/10 text-red-400 flex items-center gap-1">
                <XCircle className="w-3 h-3" /> FAILED
              </span>
            )}
          </div>

          {/* Destructive Confirmation Card */}
          {currentPhase === "AWAITING_CONFIRMATION" && runState?.pendingConfirmation && (
            <div className="rounded-lg border border-red-500/50 bg-red-950/20 p-4 space-y-3">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="text-xs font-semibold text-red-300">
                    Confirmation Required: {runState.pendingConfirmation.action}
                  </p>
                  <p className="text-xs text-neutral-300">{runState.pendingConfirmation.reason}</p>
                  <p className="text-[11px] text-neutral-400">
                    {runState.pendingConfirmation.impactSummary}
                  </p>
                </div>
              </div>
              <div className="space-y-1.5">
                <label className="text-[11px] text-neutral-400">
                  Type <code className="text-red-300">{runState.pendingConfirmation.requiredPhrase}</code> to proceed:
                </label>
                <input
                  value={confirmPhrase}
                  onChange={(e) => setConfirmPhrase(e.target.value)}
                  placeholder={runState.pendingConfirmation.requiredPhrase}
                  className="w-full rounded bg-[#08090B] border border-red-500/40 px-2.5 py-1.5 text-xs font-mono text-[#F5F3EF]"
                />
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={submittingConfirm}
                  onClick={() => handleConfirm(true)}
                  className="text-xs px-3 py-1.5 rounded bg-red-600 text-white font-medium hover:bg-red-500 disabled:opacity-50"
                >
                  Confirm &amp; Execute
                </button>
                <button
                  type="button"
                  disabled={submittingConfirm}
                  onClick={() => handleConfirm(false)}
                  className="text-xs px-3 py-1.5 rounded border border-[#1B1E24] bg-[#0F1115] text-neutral-300 hover:text-white"
                >
                  Cancel Safe
                </button>
              </div>
            </div>
          )}

          {/* Clarifying Questions Card */}
          {currentPhase === "AWAITING_CLARIFICATION" && runState?.clarifyingQuestions && (
            <form
              onSubmit={handleClarifySubmit}
              className="rounded-lg border border-[#FFC900]/50 bg-[#0F1115] p-4 space-y-4"
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-[#FFC900]">
                <HelpCircle className="w-4 h-4" /> Clarifying Questions Before Building
              </div>

              {runState.clarifyingQuestions.map((q) => (
                <div key={q.id} className="space-y-2 border-t border-[#1B1E24] pt-3 first:border-t-0 first:pt-0">
                  <p className="text-xs font-medium text-[#F5F3EF]">{q.question}</p>
                  <p className="text-[11px] text-neutral-500">{q.why}</p>

                  {q.options && q.options.length > 0 ? (
                    <div className="space-y-1.5">
                      {q.options.map((opt) => (
                        <label key={opt} className="flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
                          <input
                            type="radio"
                            name={q.id}
                            checked={(answers[q.id] ?? "") === opt}
                            onChange={() => setAnswers((prev) => ({ ...prev, [q.id]: opt }))}
                          />
                          <span>{opt}</span>
                        </label>
                      ))}
                    </div>
                  ) : (
                    <input
                      value={answers[q.id] ?? ""}
                      onChange={(e) => setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))}
                      placeholder="Your answer..."
                      className="w-full rounded bg-[#08090B] border border-[#1B1E24] px-2.5 py-1.5 text-xs text-[#F5F3EF]"
                    />
                  )}

                  {q.type === "secrets" && q.envKeys && q.envKeys.length > 0 && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1">
                      {q.envKeys.map((envKey) => (
                        <input
                          key={envKey}
                          type="password"
                          required={envKey === "SUPABASE_DB_PASSWORD"}
                          value={clarifyEnvVars[envKey] ?? ""}
                          onChange={(e) =>
                            setClarifyEnvVars((prev) => ({ ...prev, [envKey]: e.target.value }))
                          }
                          placeholder={
                            envKey === "SUPABASE_DB_PASSWORD"
                              ? "Enter Supabase DB password (required)"
                              : `${envKey} (optional)`
                          }
                          className={`rounded bg-[#08090B] border border-[#1B1E24] px-2 py-1 text-[11px] font-mono text-[#F5F3EF] ${
                            q.envKeys!.length === 1 ? "sm:col-span-2" : ""
                          }`}
                        />
                      ))}
                    </div>
                  )}
                </div>
              ))}

              <button
                type="submit"
                disabled={submittingClarify}
                className="w-full bg-[#FFC900] text-[#08090B] font-semibold text-xs py-2 rounded-lg hover:brightness-105 disabled:opacity-50"
              >
                {submittingClarify ? "Resuming Harness..." : "Submit Answers & Build"}
              </button>
            </form>
          )}

          {/* Plan Mode Approval Card */}
          {currentPhase === "AWAITING_PLAN_APPROVAL" && editedPlan && (
            <div className="rounded-lg border border-[#FFC900]/60 bg-[#0F1115] p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[#FFC900]">
                  Plan Review: {editedPlan.appName}
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded bg-[#FFC900]/10 text-[#FFC900] border border-[#FFC900]/30">
                  Plan Mode
                </span>
              </div>

              <p className="text-xs text-neutral-300 leading-relaxed">{editedPlan.summary}</p>

              {editedPlan.implementationPlan && editedPlan.implementationPlan.length > 0 && (
                <div className="space-y-1">
                  <span className="text-[10px] uppercase tracking-wider text-neutral-500">
                    Implementation Steps
                  </span>
                  <ol className="list-decimal list-inside space-y-1 text-[11px] text-neutral-300">
                    {editedPlan.implementationPlan.map((step, i) => (
                      <li key={i}>{step}</li>
                    ))}
                  </ol>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[10px] uppercase tracking-wider text-neutral-500">
                    Routes (comma-separated)
                  </span>
                  <input
                    value={editedPlan.routes.join(", ")}
                    onChange={(e) =>
                      setEditedPlan({
                        ...editedPlan,
                        routes: e.target.value
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                    className="w-full rounded bg-[#08090B] border border-[#1B1E24] px-2 py-1 text-[11px] font-mono text-[#F5F3EF]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-[10px] uppercase tracking-wider text-neutral-500">
                    API Routes
                  </span>
                  <input
                    value={editedPlan.apiRoutes.join(", ")}
                    onChange={(e) =>
                      setEditedPlan({
                        ...editedPlan,
                        apiRoutes: e.target.value
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                    className="w-full rounded bg-[#08090B] border border-[#1B1E24] px-2 py-1 text-[11px] font-mono text-[#F5F3EF]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-[10px] uppercase tracking-wider text-neutral-500">
                    Storage Buckets
                  </span>
                  <input
                    value={editedPlan.storageBuckets.join(", ")}
                    onChange={(e) =>
                      setEditedPlan({
                        ...editedPlan,
                        storageBuckets: e.target.value
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                    placeholder="none"
                    className="w-full rounded bg-[#08090B] border border-[#1B1E24] px-2 py-1 text-[11px] font-mono text-[#F5F3EF]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-[10px] uppercase tracking-wider text-neutral-500">
                    Extra Packages
                  </span>
                  <input
                    value={editedPlan.packages.join(", ")}
                    onChange={(e) =>
                      setEditedPlan({
                        ...editedPlan,
                        packages: e.target.value
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                    placeholder="none"
                    className="w-full rounded bg-[#08090B] border border-[#1B1E24] px-2 py-1 text-[11px] font-mono text-[#F5F3EF]"
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-[10px] uppercase tracking-wider text-neutral-500">
                  Prisma Schema (prisma/schema.prisma)
                </span>
                <textarea
                  rows={5}
                  value={editedPlan.prismaSchema}
                  onChange={(e) =>
                    setEditedPlan({ ...editedPlan, prismaSchema: e.target.value })
                  }
                  placeholder="No database models planned"
                  className="w-full rounded bg-[#08090B] border border-[#1B1E24] px-2.5 py-1.5 text-[11px] font-mono text-[#F5F3EF]"
                />
              </label>

              <form onSubmit={handleReplan} className="flex gap-2">
                <input
                  value={planFeedback}
                  onChange={(e) => setPlanFeedback(e.target.value)}
                  placeholder="Request plan changes (e.g. add /settings page or Tag model)..."
                  className="flex-1 rounded bg-[#08090B] border border-[#1B1E24] px-2.5 py-1.5 text-xs text-[#F5F3EF]"
                />
                <button
                  type="submit"
                  disabled={replanning || !planFeedback.trim()}
                  className="px-2.5 py-1.5 rounded border border-[#1B1E24] bg-[#08090B] text-xs text-neutral-300 hover:border-[#FFC900]/50 disabled:opacity-50"
                >
                  {replanning ? "Revising..." : "Revise Plan"}
                </button>
              </form>

              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  disabled={submittingPlan || replanning}
                  onClick={() => handleApprovePlan(true)}
                  className="flex-1 bg-[#FFC900] text-[#08090B] font-semibold text-xs py-2 rounded-lg hover:brightness-105 disabled:opacity-50"
                >
                  {submittingPlan ? "Starting Build..." : "Approve & Build"}
                </button>
                <button
                  type="button"
                  disabled={submittingPlan || replanning}
                  onClick={() => handleApprovePlan(false)}
                  className="px-3 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-neutral-400 hover:text-white"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Event Stream Log */}
          <div className="flex-1 min-h-[260px] rounded-lg bg-[#0F1115] border border-[#1B1E24] p-3.5 overflow-y-auto font-mono text-xs space-y-1.5">
            {events.length === 0 ? (
              <p className="text-neutral-600">Connecting to harness stream...</p>
            ) : (
              events.map((evt, i) => (
                <div key={i} className="leading-relaxed">
                  <span className="text-[#FFC900]">[{evt.phase}]</span>{" "}
                  <span className="text-neutral-300">{evt.message}</span>
                </div>
              ))
            )}
          </div>

          {/* Follow-up Iteration Input (when READY) */}
          {currentPhase === "READY" && !project?.repoUrl && (
            <form onSubmit={handleIterate} className="flex gap-2">
              <input
                value={followUpPrompt}
                onChange={(e) => setFollowUpPrompt(e.target.value)}
                placeholder="Ask for a follow-up change (or test safety gates)..."
                className="flex-1 rounded-lg bg-[#0F1115] border border-[#1B1E24] px-3 py-2 text-xs text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
              />
              <button
                type="submit"
                disabled={iterating || !followUpPrompt.trim()}
                className="px-3 py-2 rounded-lg bg-[#FFC900] text-[#08090B] font-semibold text-xs flex items-center gap-1 disabled:opacity-50"
              >
                <Send className="w-3.5 h-3.5" /> Edit
              </button>
            </form>
          )}
        </section>

        {/* Right: Preview / Code Tabs */}
        <section className="lg:col-span-7 p-5 flex flex-col gap-4">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-1 bg-[#0F1115] border border-[#1B1E24] rounded-lg p-1">
              <button
                onClick={() => setTab("preview")}
                className={`text-xs flex items-center gap-1.5 px-3 py-1 rounded ${
                  tab === "preview"
                    ? "bg-[#FFC900] text-[#08090B] font-medium"
                    : "text-neutral-400 hover:text-[#F5F3EF]"
                }`}
              >
                <Eye className="w-3.5 h-3.5" /> Preview
              </button>
              <button
                onClick={() => setTab("code")}
                className={`text-xs flex items-center gap-1.5 px-3 py-1 rounded ${
                  tab === "code"
                    ? "bg-[#FFC900] text-[#08090B] font-medium"
                    : "text-neutral-400 hover:text-[#F5F3EF]"
                }`}
              >
                <Code2 className="w-3.5 h-3.5" /> Code ({files.length})
              </button>
            </div>

            <div className="text-xs text-neutral-400 flex items-center gap-3">
              {project?.supabaseProjectId && currentPhase === "READY" && (
                <button
                  onClick={handleMigrate}
                  disabled={migrating}
                  className="text-[11px] flex items-center gap-1.5 px-2.5 py-1 rounded border border-[#1B1E24] bg-[#0F1115] hover:border-[#FFC900]/50 text-neutral-300"
                >
                  <Database className="w-3 h-3 text-[#FFC900]" />
                  {migrating
                    ? "Pushing Schema..."
                    : runState?.migrationApplied
                      ? "Re-push DB Schema"
                      : "Push Prisma Schema"}
                </button>
              )}

              <div className="flex items-center gap-1.5">
                {currentPhase === "READY" ? (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-[#FFC900]" />
                    <span>Verified</span>
                  </>
                ) : currentPhase !== "FAILED" ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#FFC900]" />
                    <span>{currentPhase}</span>
                  </>
                ) : null}
              </div>
            </div>
          </div>

          {runState?.migrationError && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              Supabase migration notice: {runState.migrationError}
            </div>
          )}

          {project?.repoUrl && project?.vercelDeployUrl && (
            <div className="rounded-lg border border-[#FFC900]/40 bg-[#0F1115] p-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-sm font-medium text-[#F5F3EF]">
                  Pushed to GitHub &amp; Sandbox cleaned up
                </p>
                <a
                  href={project.repoUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs text-neutral-400 underline flex items-center gap-1 mt-1"
                >
                  {project.repoUrl} <ExternalLink className="w-3 h-3" />
                </a>
              </div>
              <a
                href={project.vercelDeployUrl}
                target="_blank"
                rel="noreferrer"
                className="bg-[#FFC900] text-[#08090B] font-semibold text-xs px-4 py-2 rounded-lg flex items-center gap-1.5"
              >
                Deploy on Vercel <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          )}

          {tab === "preview" ? (
            <div className="flex-1 min-h-[440px] rounded-lg border border-[#1B1E24] bg-[#0F1115] overflow-hidden flex items-center justify-center">
              {previewUrl ? (
                <iframe
                  src={previewUrl}
                  className="w-full h-full min-h-[440px] bg-white"
                  title="Sandbox Preview"
                />
              ) : (
                <p className="text-xs text-neutral-500 px-6 text-center">
                  {project?.repoUrl
                    ? "Temporary sandbox torn down. Use Deploy on Vercel above."
                    : currentPhase === "AWAITING_CONFIRMATION" ||
                        currentPhase === "AWAITING_CLARIFICATION" ||
                        currentPhase === "AWAITING_PLAN_APPROVAL"
                      ? "Waiting for your review, confirmation, or answers on the left panel."
                      : "Live preview will appear once Gate 1 & Gate 2 pass."}
                </p>
              )}
            </div>
          ) : (
            <div className="flex-1 min-h-[440px] grid grid-cols-12 rounded-lg border border-[#1B1E24] bg-[#0F1115] overflow-hidden">
              <div className="col-span-4 border-r border-[#1B1E24] p-2 overflow-y-auto space-y-0.5">
                {files.map((f) => (
                  <button
                    key={f}
                    onClick={() => openFile(f)}
                    className={`w-full text-left text-[11px] px-2 py-1 rounded truncate ${
                      selectedFile === f
                        ? "bg-[#FFC900]/15 text-[#FFC900]"
                        : "text-neutral-400 hover:text-[#F5F3EF]"
                    }`}
                  >
                    {f}
                  </button>
                ))}
              </div>
              <pre className="col-span-8 p-4 text-xs font-mono text-neutral-300 overflow-auto">
                {selectedFile ? fileContent : "Select a file to inspect"}
              </pre>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
