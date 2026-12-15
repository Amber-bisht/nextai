"use client";

import { memo, useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { useStableCallback } from "@/lib/hooks";
import {
  DbSetupDialog,
  type DbWizardStep,
  type SupabaseOrgOption,
  type SupabaseProjectOption,
} from "@/components/WorkspaceDialogs";

type SupabasePickMode = "existing" | "new";

function generateStrongDbPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*";
  const bytes = new Uint8Array(18);
  window.crypto.getRandomValues(bytes);
  return `Na_${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")}9!`;
}

/**
 * Owns the 3-step Supabase setup wizard:
 *  1. Connect Supabase (OAuth per project — required for Postgres, Auth & Storage)
 *  2. Choose an existing Supabase project or create a new one
 *  3. Enter (or generate) the database password and verify Postgres
 */
export const DbSetupController = memo(function DbSetupController({
  open,
  runId,
  projectId,
  supabaseConnected,
  authKnown,
  onMinimize,
  onConfigured,
}: {
  open: boolean;
  runId: string | null;
  projectId: string;
  supabaseConnected: boolean;
  /** Project metadata has loaded (so supabaseConnected is meaningful). */
  authKnown: boolean;
  onMinimize: () => void;
  onConfigured: () => void;
}) {
  const [step, setStep] = useState<DbWizardStep>("connect");
  const [dbMode, setDbMode] = useState<SupabasePickMode>("existing");
  const [loadingSupabase, setLoadingSupabase] = useState(false);
  const [supaProjects, setSupaProjects] = useState<SupabaseProjectOption[]>([]);
  const [supaOrgs, setSupaOrgs] = useState<SupabaseOrgOption[]>([]);
  const [selectedSupaId, setSelectedSupaId] = useState("");
  const [selectedOrgId, setSelectedOrgId] = useState("");
  const [newSupaName, setNewSupaName] = useState("");
  const [dbPassword, setDbPassword] = useState("");
  const [showDbPassword, setShowDbPassword] = useState(false);
  const [submittingDb, setSubmittingDb] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);
  // A Supabase project created by an earlier attempt whose db-config step failed (W6):
  // retries reuse it instead of creating another one.
  const [createdProject, setCreatedProject] = useState<SupabaseProjectOption | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!authKnown) return;
    if (!supabaseConnected) {
      setStep("connect");
      return;
    }

    setStep((prev) => (prev === "connect" ? "choose" : prev));
    const controller = new AbortController();
    const qs = `projectId=${encodeURIComponent(projectId)}`;
    setLoadingSupabase(true);

    void Promise.all([
      apiFetch<{ projects?: SupabaseProjectOption[] }>(`/api/supabase/projects?${qs}`, {
        signal: controller.signal,
      }),
      apiFetch<{ orgs?: SupabaseOrgOption[] }>(`/api/supabase/orgs?${qs}`, {
        signal: controller.signal,
      }),
    ]).then(([projRes, orgRes]) => {
      if (controller.signal.aborted || !mounted.current) return;
      setLoadingSupabase(false);
      if (projRes.ok) {
        const list = projRes.data?.projects ?? [];
        setSupaProjects(list);
        if (list[0]) {
          setSelectedSupaId((prev) => prev || list[0]!.id);
          setDbMode("existing");
        } else {
          setDbMode("new");
        }
      }
      if (orgRes.ok) {
        const list = orgRes.data?.orgs ?? [];
        setSupaOrgs(list);
        if (list[0]) setSelectedOrgId((prev) => prev || list[0]!.id);
      }
    });

    return () => controller.abort();
  }, [authKnown, projectId, supabaseConnected]);

  const handleNextToPassword = useStableCallback(() => {
    setDbError(null);
    if (dbMode === "existing") {
      if (!selectedSupaId) {
        setDbError("Select a Supabase project or switch to Create New Project.");
        return;
      }
    } else {
      if (!selectedOrgId) {
        setDbError("Select a Supabase organization.");
        return;
      }
      if (newSupaName.trim().length < 3) {
        setDbError("Enter a project name (at least 3 characters).");
        return;
      }
    }
    setStep("password");
  });

  const handleSubmit = useStableCallback(async () => {
    if (!runId || submittingDb) return;
    setDbError(null);
    setSubmittingDb(true);
    try {
      let finalSupaId: string | undefined;
      let finalSupaName: string | undefined;
      let effectivePassword = dbPassword.trim();
      const effectiveMode = dbMode;

      if (effectiveMode === "new") {
        if (createdProject) {
          finalSupaId = createdProject.id;
          finalSupaName = createdProject.name;
        } else {
          if (!supabaseConnected) {
            setDbError("Connect Supabase for this project first.");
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
          const supaRes = await apiFetch<{ project?: SupabaseProjectOption }>(
            "/api/supabase/projects",
            {
              json: {
                projectId,
                name: newSupaName.trim(),
                organization_id: selectedOrgId,
                db_pass: effectivePassword,
              },
              fallbackError: "Failed to create Supabase project.",
            },
          );
          if (!supaRes.ok || !supaRes.data?.project) {
            setDbError(supaRes.error ?? "Failed to create Supabase project.");
            return;
          }
          finalSupaId = supaRes.data.project.id;
          finalSupaName = supaRes.data.project.name;
          const created = supaRes.data.project;
          setCreatedProject(created);
          setSupaProjects((prev) => (prev.some((p) => p.id === created.id) ? prev : [...prev, created]));
        }
      } else if (effectiveMode === "existing") {
        if (!selectedSupaId) {
          setDbError("Select a Supabase project.");
          return;
        }
        if (!effectivePassword) {
          setDbError("Enter your Supabase database password to verify connection.");
          return;
        }
        finalSupaId = selectedSupaId;
        finalSupaName = supaProjects.find((p) => p.id === selectedSupaId)?.name;
      }

      const res = await apiFetch("/api/runs/" + runId + "/db-config", {
        json: {
          mode: effectiveMode,
          supabaseProjectId: finalSupaId,
          supabaseProjectName: finalSupaName,
          dbPassword: effectivePassword || undefined,
        },
        fallbackError: "Could not verify database configuration.",
      });
      if (!res.ok) {
        setDbError(res.error ?? "Could not verify database configuration.");
        return;
      }

      setDbPassword("");
      setShowDbPassword(false);
      setCreatedProject(null);
      onConfigured();
    } finally {
      if (mounted.current) setSubmittingDb(false);
    }
  });

  const selectedProjectObj = supaProjects.find((p) => p.id === selectedSupaId);

  return (
    <DbSetupDialog
      open={open}
      projectId={projectId}
      step={step}
      supabaseConnected={supabaseConnected}
      loadingSupabase={loadingSupabase}
      supaProjects={supaProjects}
      supaOrgs={supaOrgs}
      dbMode={dbMode}
      selectedSupaId={selectedSupaId}
      selectedSupaProject={selectedProjectObj ?? createdProject ?? null}
      selectedOrgId={selectedOrgId}
      newSupaName={newSupaName}
      dbPassword={dbPassword}
      showDbPassword={showDbPassword}
      submittingDb={submittingDb}
      dbError={dbError}
      createdProjectNote={
        createdProject
          ? `Supabase project "${createdProject.name}" was already created; continuing will reuse it.`
          : null
      }
      onMinimize={onMinimize}
      onSetStep={(next) => {
        setStep(next);
        setDbError(null);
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
      onNextToPassword={handleNextToPassword}
      onSubmit={() => void handleSubmit()}
    />
  );
});
