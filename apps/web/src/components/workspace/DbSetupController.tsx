"use client";

import { memo, useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { useStableCallback } from "@/lib/hooks";
import {
  DbSetupDialog,
  type SupabaseOrgOption,
  type SupabaseProjectOption,
} from "@/components/WorkspaceDialogs";

type DbMode = "existing" | "new" | "custom";

function generateStrongDbPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*";
  const bytes = new Uint8Array(18);
  window.crypto.getRandomValues(bytes);
  return `Na_${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")}9!`;
}

/**
 * Owns the database-setup form so typing in it does not re-render the whole workspace.
 * Secrets (password, connection URLs) are cleared as soon as the API accepted them.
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
  /** Auth status has loaded (so supabaseConnected is meaningful). */
  authKnown: boolean;
  onMinimize: () => void;
  onConfigured: () => void;
}) {
  const [supaProjects, setSupaProjects] = useState<SupabaseProjectOption[]>([]);
  const [supaOrgs, setSupaOrgs] = useState<SupabaseOrgOption[]>([]);
  const [dbMode, setDbMode] = useState<DbMode>("existing");
  const [selectedSupaId, setSelectedSupaId] = useState("");
  const [selectedOrgId, setSelectedOrgId] = useState("");
  const [newSupaName, setNewSupaName] = useState("");
  const [dbPassword, setDbPassword] = useState("");
  const [showDbPassword, setShowDbPassword] = useState(false);
  const [customDatabaseUrl, setCustomDatabaseUrl] = useState("");
  const [customDirectUrl, setCustomDirectUrl] = useState("");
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
      setDbMode("custom");
      return;
    }
    const controller = new AbortController();
    const qs = `projectId=${encodeURIComponent(projectId)}`;
    void apiFetch<{ projects?: SupabaseProjectOption[] }>(`/api/supabase/projects?${qs}`, {
      signal: controller.signal,
    }).then((res) => {
      if (!res.ok) return;
      const list = res.data?.projects ?? [];
      setSupaProjects(list);
      if (list[0]) {
        setSelectedSupaId((prev) => prev || list[0]!.id);
        setDbMode("existing");
      } else {
        setDbMode("new");
      }
    });
    void apiFetch<{ orgs?: SupabaseOrgOption[] }>(`/api/supabase/orgs?${qs}`, {
      signal: controller.signal,
    }).then((res) => {
      if (!res.ok) return;
      const list = res.data?.orgs ?? [];
      setSupaOrgs(list);
      if (list[0]) setSelectedOrgId((prev) => prev || list[0]!.id);
    });
    return () => controller.abort();
  }, [authKnown, projectId, supabaseConnected]);

  const handleSubmit = useStableCallback(async () => {
    if (!runId || submittingDb) return;
    setDbError(null);
    setSubmittingDb(true);
    try {
      let finalSupaId: string | undefined;
      let finalSupaName: string | undefined;
      let effectivePassword = dbPassword.trim();
      const effectiveMode: DbMode = dbMode;

      if (effectiveMode === "new") {
        if (createdProject) {
          finalSupaId = createdProject.id;
          finalSupaName = createdProject.name;
        } else {
          if (!supabaseConnected) {
            setDbError("Connect Supabase for this project first or switch to Custom Postgres URL.");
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
          setDbError("Select a Supabase project or switch to Custom URL / Create New.");
          return;
        }
        finalSupaId = selectedSupaId;
        finalSupaName = supaProjects.find((p) => p.id === selectedSupaId)?.name;
      }

      // Only send what the chosen mode needs (W7).
      const usesPassword = effectiveMode === "existing" || effectiveMode === "new";
      const res = await apiFetch("/api/runs/" + runId + "/db-config", {
        json: {
          mode: effectiveMode,
          supabaseProjectId: finalSupaId,
          supabaseProjectName: finalSupaName,
          dbPassword: usesPassword && effectivePassword ? effectivePassword : undefined,
          customDatabaseUrl: effectiveMode === "custom" ? customDatabaseUrl.trim() : undefined,
          customDirectUrl: effectiveMode === "custom" ? customDirectUrl.trim() || undefined : undefined,
        },
        fallbackError: "Could not verify database configuration.",
      });
      if (!res.ok) {
        setDbError(res.error ?? "Could not verify database configuration.");
        return;
      }

      setDbPassword("");
      setCustomDatabaseUrl("");
      setCustomDirectUrl("");
      setShowDbPassword(false);
      setCreatedProject(null);
      onConfigured();
    } finally {
      if (mounted.current) setSubmittingDb(false);
    }
  });

  return (
    <DbSetupDialog
      open={open}
      projectId={projectId}
      supabaseConnected={supabaseConnected}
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
      createdProjectNote={
        createdProject
          ? `Supabase project "${createdProject.name}" was already created; continuing will reuse it.`
          : null
      }
      onMinimize={onMinimize}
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
      onSubmit={() => void handleSubmit()}
    />
  );
});
