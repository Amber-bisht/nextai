"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import type {
  GitCheckpointItem,
  RunDiffResponse,
  RunTracesResponse,
} from "@/components/WorkspacePhase4Panels";

type RequestKind = "files" | "file" | "diff" | "traces";

/**
 * Files, checkpoints/diff and traces for the workspace tabs. Every loader aborts its previous
 * in-flight request of the same kind (so a slow old response can never overwrite a newer one)
 * and everything is aborted on unmount.
 */
export function useWorkspaceInspector(runId: string | null) {
  const [files, setFiles] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState("");
  const [checkpoints, setCheckpoints] = useState<GitCheckpointItem[]>([]);
  const [currentCheckpointHash, setCurrentCheckpointHash] = useState<string | undefined>();
  const [diffFromHash, setDiffFromHash] = useState("");
  const [diffToHash, setDiffToHash] = useState("");
  const [diffData, setDiffData] = useState<RunDiffResponse | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [traceData, setTraceData] = useState<RunTracesResponse | null>(null);
  const [loadingTraces, setLoadingTraces] = useState(false);

  const controllers = useRef<Partial<Record<RequestKind, AbortController>>>({});
  const diffRange = useRef({ from: "", to: "" });

  const begin = useCallback((kind: RequestKind): AbortSignal => {
    controllers.current[kind]?.abort();
    const c = new AbortController();
    controllers.current[kind] = c;
    return c.signal;
  }, []);

  useEffect(() => {
    const all = controllers.current;
    return () => {
      for (const c of Object.values(all)) c?.abort();
    };
  }, [runId]);

  const loadFiles = useCallback(async () => {
    if (!runId) return;
    const signal = begin("files");
    const res = await apiFetch<{ files?: string[] }>(`/api/runs/${runId}/files`, { signal });
    if (res.aborted || signal.aborted) return;
    setFiles(res.ok ? (res.data?.files ?? []) : []);
  }, [runId, begin]);

  const loadCheckpointsAndDiff = useCallback(
    async (fromOverride?: string, toOverride?: string) => {
      if (!runId) return;
      const from = fromOverride ?? diffRange.current.from;
      const to = toOverride ?? diffRange.current.to;
      const signal = begin("diff");
      setLoadingDiff(true);
      const q = new URLSearchParams();
      if (from) q.set("from", from);
      if (to) q.set("to", to);
      const suffix = q.toString() ? `?${q.toString()}` : "";
      const [cpRes, diffRes] = await Promise.all([
        apiFetch<{ checkpoints?: GitCheckpointItem[]; currentHash?: string }>(
          `/api/runs/${runId}/checkpoints`,
          { signal },
        ),
        apiFetch<RunDiffResponse>(`/api/runs/${runId}/diff${suffix}`, { signal }),
      ]);
      if (signal.aborted) return;
      if (cpRes.ok && cpRes.data) {
        setCheckpoints(cpRes.data.checkpoints ?? []);
        setCurrentCheckpointHash(cpRes.data.currentHash);
      }
      if (diffRes.ok && diffRes.data) setDiffData(diffRes.data);
      setLoadingDiff(false);
    },
    [runId, begin],
  );

  const loadTraces = useCallback(async () => {
    if (!runId) return;
    const signal = begin("traces");
    setLoadingTraces(true);
    const res = await apiFetch<RunTracesResponse>(`/api/runs/${runId}/traces`, { signal });
    if (signal.aborted) return;
    if (res.ok && res.data) setTraceData(res.data);
    setLoadingTraces(false);
  }, [runId, begin]);

  const openFile = useCallback(
    async (path: string) => {
      if (!runId) return;
      setSelectedFile(path);
      const signal = begin("file");
      const res = await apiFetch<{ content?: string }>(
        `/api/runs/${runId}/file?path=${encodeURIComponent(path)}`,
        { signal, fallbackError: "Could not read file." },
      );
      if (res.aborted || signal.aborted) return;
      setFileContent(res.ok ? (res.data?.content ?? "") : `// ${res.error ?? "Could not read file."}`);
    },
    [runId, begin],
  );

  const setDiffRange = useCallback(
    (from: string, to: string) => {
      diffRange.current = { from, to };
      setDiffFromHash(from);
      setDiffToHash(to);
      void loadCheckpointsAndDiff(from, to);
    },
    [loadCheckpointsAndDiff],
  );

  return {
    files,
    selectedFile,
    fileContent,
    openFile,
    loadFiles,
    checkpoints,
    currentCheckpointHash,
    diffFromHash,
    diffToHash,
    diffData,
    loadingDiff,
    loadCheckpointsAndDiff,
    setDiffRange,
    traceData,
    loadingTraces,
    loadTraces,
  };
}

export type WorkspaceInspector = ReturnType<typeof useWorkspaceInspector>;
