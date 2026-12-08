import { Hono } from "hono";
import { assertSafePath, redactTelemetryText } from "../harness/guardrails";
import { getPrisma, isDatabaseConfigured } from "../infra/db";
import {
  listTraceSpans,
  summarizeRunTraces,
  type TraceSpanRecord,
} from "../infra/observability";
import { getProjectByRunId } from "../infra/projects";
import { listPersistedRuns, type PersistedRunListItem } from "../infra/runs-store";
import { getSession, isAdminEmail } from "../infra/session";
import {
  isSnapshotPathAllowed,
  loadSnapshotDiffs,
  loadSnapshotFiles,
  loadSnapshotMetadata,
} from "../infra/snapshots";
import { listCachedRuns, loadRunEntryAnyOwner, type StoredRun } from "./runs";

export const sessionsRoute = new Hono();

const SAFE_GIT_HASH_RE = /^[a-f0-9]{4,40}$/i;
const BINARY_EXT_RE = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|eot|pdf|zip|mp4|mp3)$/i;

const ACTIVE_PHASES = new Set([
  "QUEUED",
  "PREFLIGHT",
  "PLAN",
  "PROVISION_DB",
  "BOOT_SANDBOX",
  "GENERATE_CODE",
  "GATE_CHECK",
  "REPAIR",
]);

const HITL_PHASES = new Set([
  "AWAITING_DB_SETUP",
  "AWAITING_CONFIRMATION",
  "AWAITING_CLARIFICATION",
  "AWAITING_PLAN_APPROVAL",
]);

/**
 * Admins (`ADMIN_EMAILS`) may inspect every run; everyone else only runs they own. Runs without an
 * owner are admin-only. Returns undefined (→ 404) otherwise, so other users' run ids are not confirmed.
 */
async function loadSessionForViewer(runId: string, viewerEmail: string): Promise<StoredRun | undefined> {
  const entry = await loadRunEntryAnyOwner(runId);
  if (!entry) return undefined;
  if (isAdminEmail(viewerEmail)) return entry;
  const owner = entry.state.ownerEmail;
  return owner && owner === viewerEmail ? entry : undefined;
}

export interface ModelMetricRow {
  role: string;
  provider: string;
  model: string;
  calls: number;
  errors: number;
  fallbacks: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  credits: number;
  totalLatencyMs: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  maxLatencyMs: number;
  avgTtftMs: number | null;
}

function percentile95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[idx] ?? 0;
}

function buildModelBreakdownAndSystemPrompts(spans: TraceSpanRecord[]): {
  modelBreakdown: ModelMetricRow[];
  systemPrompts: Record<string, string>;
} {
  const systemPrompts: Record<string, string> = {};
  const buckets = new Map<
    string,
    {
      role: string;
      provider: string;
      model: string;
      calls: number;
      errors: number;
      fallbacks: number;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      credits: number;
      latencies: number[];
      ttfts: number[];
    }
  >();

  for (const sp of spans) {
    const attrs = sp.attributes;
    if (attrs) {
      const hash = typeof attrs.systemPromptHash === "string" ? attrs.systemPromptHash : undefined;
      const sysPrompt = typeof attrs.systemPrompt === "string" ? attrs.systemPrompt : undefined;
      if (hash && sysPrompt && !systemPrompts[hash]) {
        systemPrompts[hash] = sysPrompt;
      }
    }

    if (sp.kind !== "LLM_CALL") continue;
    const role =
      (attrs && typeof attrs.role === "string" ? attrs.role : undefined) ??
      sp.name.split(":")[0] ??
      "unknown";
    const provider = sp.provider ?? "unknown";
    const model = sp.model ?? "unknown";
    const key = `${role}:${provider}:${model}`;

    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        role,
        provider,
        model,
        calls: 0,
        errors: 0,
        fallbacks: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        credits: 0,
        latencies: [],
        ttfts: [],
      };
      buckets.set(key, bucket);
    }

    bucket.calls += 1;
    if (sp.status === "ERROR") bucket.errors += 1;
    const fbCount =
      attrs && typeof attrs.fallbackCount === "number" ? Math.max(0, attrs.fallbackCount) : 0;
    bucket.fallbacks += fbCount;
    bucket.promptTokens += sp.promptTokens;
    bucket.completionTokens += sp.completionTokens;
    bucket.totalTokens += sp.totalTokens;
    bucket.credits += sp.credits;
    bucket.latencies.push(sp.durationMs);
    if (attrs && typeof attrs.ttftMs === "number") {
      bucket.ttfts.push(attrs.ttftMs);
    }
  }

  const modelBreakdown: ModelMetricRow[] = Array.from(buckets.values())
    .map((b) => {
      const totalLatencyMs = b.latencies.reduce((acc, v) => acc + v, 0);
      const avgLatencyMs = b.latencies.length > 0 ? Math.round(totalLatencyMs / b.latencies.length) : 0;
      const maxLatencyMs = b.latencies.length > 0 ? Math.max(...b.latencies) : 0;
      const avgTtftMs =
        b.ttfts.length > 0
          ? Math.round(b.ttfts.reduce((acc, v) => acc + v, 0) / b.ttfts.length)
          : null;
      return {
        role: b.role,
        provider: b.provider,
        model: b.model,
        calls: b.calls,
        errors: b.errors,
        fallbacks: b.fallbacks,
        promptTokens: b.promptTokens,
        completionTokens: b.completionTokens,
        totalTokens: b.totalTokens,
        credits: Math.round(b.credits * 1000) / 1000,
        totalLatencyMs,
        avgLatencyMs,
        p95LatencyMs: percentile95(b.latencies),
        maxLatencyMs,
        avgTtftMs,
      };
    })
    .sort((a, b) => b.credits - a.credits || b.totalLatencyMs - a.totalLatencyMs);

  return { modelBreakdown, systemPrompts };
}

function matchesSessionFilters(
  item: PersistedRunListItem,
  params: { q?: string; phase?: string; model?: string },
): boolean {
  const phaseFilter = params.phase?.trim().toUpperCase();
  if (phaseFilter && phaseFilter !== "ALL") {
    if (phaseFilter === "ACTIVE" && !ACTIVE_PHASES.has(item.phase)) return false;
    else if (phaseFilter === "HITL" && !HITL_PHASES.has(item.phase)) return false;
    else if (phaseFilter !== "ACTIVE" && phaseFilter !== "HITL" && item.phase !== phaseFilter) {
      return false;
    }
  }

  const modelFilter = params.model?.trim();
  if (modelFilter && modelFilter !== "ALL") {
    if (!item.models.some((m) => m.toLowerCase().includes(modelFilter.toLowerCase()))) {
      return false;
    }
  }

  const q = params.q?.trim().toLowerCase();
  if (q) {
    const haystack = [
      item.id,
      item.prompt,
      item.appName ?? "",
      item.ownerEmail ?? "",
      item.projectName ?? "",
      item.error ?? "",
      ...item.models,
    ]
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(q)) return false;
  }

  return true;
}

sessionsRoute.get("/", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const q = c.req.query("q");
  const phase = c.req.query("phase");
  const model = c.req.query("model");
  const rawLimit = Number(c.req.query("limit") ?? 50);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;

  const viewerEmail = session.googleUser.email;
  const isAdmin = isAdminEmail(viewerEmail);
  const persisted = await listPersistedRuns({
    q,
    phase,
    model,
    limit,
    ownerEmail: isAdmin ? undefined : viewerEmail,
  }).catch(() => []);
  const byId = new Map<string, PersistedRunListItem>(persisted.map((item) => [item.id, item]));

  for (const cached of listCachedRuns()) {
    const st = cached.state;
    if (!isAdmin && (!st.ownerEmail || st.ownerEmail !== viewerEmail)) continue;
    const memSpans = await listTraceSpans(st.id).catch(() => []);
    const models = new Set<string>(byId.get(st.id)?.models ?? []);
    let llmCalls = 0;
    let toolCalls = 0;
    let errorSpans = 0;
    for (const sp of memSpans) {
      if (sp.kind === "LLM_CALL") {
        llmCalls += 1;
        if (sp.provider && sp.model) models.add(`${sp.provider}/${sp.model}`);
      } else if (sp.kind === "TOOL_CALL") {
        toolCalls += 1;
      }
      if (sp.status === "ERROR") errorSpans += 1;
    }

    const existing = byId.get(st.id);
    const mergedItem: PersistedRunListItem = {
      id: st.id,
      ownerEmail: st.ownerEmail ?? existing?.ownerEmail,
      prompt: redactTelemetryText(st.prompt),
      appName: st.appSpec?.appName ?? existing?.appName,
      phase: st.phase,
      sandboxState: st.sandboxState ?? existing?.sandboxState ?? "NONE",
      projectId: existing?.projectId,
      projectName: existing?.projectName,
      repoUrl: existing?.repoUrl,
      promptTokens: Math.max(st.promptTokens ?? 0, existing?.promptTokens ?? 0),
      completionTokens: Math.max(st.completionTokens ?? 0, existing?.completionTokens ?? 0),
      totalTokens: Math.max(st.totalTokens ?? 0, existing?.totalTokens ?? 0),
      creditsUsed: Math.max(st.creditsUsed ?? 0, existing?.creditsUsed ?? 0),
      error: st.error ? redactTelemetryText(st.error) : existing?.error,
      startedAt: st.startedAt,
      finishedAt: st.finishedAt ?? existing?.finishedAt,
      createdAt: existing?.createdAt ?? new Date(st.startedAt).toISOString(),
      updatedAt: new Date(st.lastActivityAt ?? Date.now()).toISOString(),
      models: Array.from(models),
      llmCalls: Math.max(llmCalls, existing?.llmCalls ?? 0),
      toolCalls: Math.max(toolCalls, existing?.toolCalls ?? 0),
      errorSpans: Math.max(errorSpans, existing?.errorSpans ?? 0),
    };

    if (matchesSessionFilters(mergedItem, { q, phase, model })) {
      byId.set(st.id, mergedItem);
    } else if (existing) {
      byId.delete(st.id);
    }
  }

  const sessions = Array.from(byId.values())
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit);

  const distinctModels = Array.from(
    new Set(sessions.flatMap((s) => s.models)),
  ).sort((a, b) => a.localeCompare(b));

  const stats = {
    totalSessions: sessions.length,
    activeCount: sessions.filter((s) => ACTIVE_PHASES.has(s.phase)).length,
    readyCount: sessions.filter((s) => s.phase === "READY").length,
    failedCount: sessions.filter((s) => s.phase === "FAILED").length,
    hitlCount: sessions.filter((s) => HITL_PHASES.has(s.phase)).length,
    totalTokens: sessions.reduce((acc, s) => acc + s.totalTokens, 0),
    totalCredits: Math.round(sessions.reduce((acc, s) => acc + s.creditsUsed, 0) * 1000) / 1000,
    distinctModels,
  };

  return c.json({ sessions, stats, isAdmin });
});

sessionsRoute.get("/:id", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const id = c.req.param("id");
  const entry = await loadSessionForViewer(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Session not found" }, 404);
  }

  const st = entry.state;
  const [spans, project, usageRows, snapMeta, snapDiffs] = await Promise.all([
    // The inspector shows prompts, messages and tool payloads, so it asks for the heavy attributes.
    listTraceSpans(id, { includeHeavy: true }),
    isDatabaseConfigured() ? getProjectByRunId(id).catch(() => undefined) : Promise.resolve(undefined),
    isDatabaseConfigured()
      ? getPrisma()
          .usageEvent.findMany({
            where: { runRefId: id },
            orderBy: { createdAt: "desc" },
            take: 200,
          })
          .catch(() => [])
      : Promise.resolve([]),
    loadSnapshotMetadata(id).catch(() => undefined),
    loadSnapshotDiffs(id).catch(() => undefined),
  ]);

  const summary = summarizeRunTraces(spans);
  const { modelBreakdown, systemPrompts } = buildModelBreakdownAndSystemPrompts(spans);

  let files: string[] = [];
  let fileSource: "sandbox" | "snapshot" | "none" = "none";
  if (entry.sandbox) {
    const rawPaths = await entry.sandbox.listFiles().catch(() => []);
    files = rawPaths.filter(isSnapshotPathAllowed);
    fileSource = "sandbox";
  } else if (snapMeta) {
    files = snapMeta.manifest;
    fileSource = "snapshot";
  }

  let checkpoints: Array<{ hash: string; shortHash: string; message: string; timestamp: string }> =
    [];
  let diffs: Array<{
    fromHash: string;
    toHash: string;
    files: Array<{
      path: string;
      status: "added" | "modified" | "deleted";
      additions: number;
      deletions: number;
      patch: string;
    }>;
    rawPatch: string;
  }> = [];
  let diffSource: "sandbox" | "snapshot" | "none" = "none";

  if (entry.sandbox) {
    checkpoints = await entry.sandbox.gitCheckpoints().catch(() => []);
    const liveDiff = await entry.sandbox.gitDiff().catch(() => undefined);
    if (liveDiff) diffs = [liveDiff];
    diffSource = "sandbox";
  } else if (snapDiffs) {
    checkpoints = snapDiffs.checkpoints;
    diffs = snapDiffs.diffs;
    diffSource = "snapshot";
  } else if (st.checkpoints.length > 0) {
    checkpoints = st.checkpoints.map((hash, i) => ({
      hash,
      shortHash: hash.slice(0, 7),
      message: i === 0 ? "chk-0: configured template" : `Checkpoint ${i}`,
      timestamp:
        snapMeta?.updatedAt ?? new Date(st.lastActivityAt ?? st.startedAt).toISOString(),
    }));
  }

  const wallDurationMs = st.finishedAt
    ? Math.max(0, Math.round(st.finishedAt - st.startedAt))
    : summary.totalDurationMs;

  return c.json({
    session: {
      id: st.id,
      traceId: st.traceId ?? summary.traceId ?? st.id,
      ownerEmail: st.ownerEmail,
      prompt: redactTelemetryText(st.prompt),
      pendingFollowUpPrompt: st.pendingFollowUpPrompt
        ? redactTelemetryText(st.pendingFollowUpPrompt)
        : undefined,
      phase: st.phase,
      sandboxState: st.sandboxState ?? "NONE",
      design: st.design,
      envKeys: st.envKeys,
      assets: st.assets,
      clarifyingQuestions: st.clarifyingQuestions,
      clarificationAnswers: st.clarificationAnswers
        ? Object.fromEntries(
            Object.entries(st.clarificationAnswers).map(([k, v]) => [k, redactTelemetryText(v)]),
          )
        : undefined,
      pendingConfirmation: st.pendingConfirmation,
      appSpec: st.appSpec,
      checkpoints: st.checkpoints,
      attempts: st.attempts,
      events: st.events.map((e) => ({ ...e, message: redactTelemetryText(e.message) })),
      conversationTurns: (st.conversationTurns ?? []).map((t) => ({
        ...t,
        prompt: redactTelemetryText(t.prompt),
        summary: redactTelemetryText(t.summary),
      })),
      previewUrl: st.previewUrl,
      error: st.error ? redactTelemetryText(st.error) : undefined,
      migrationApplied: st.migrationApplied,
      migrationError: st.migrationError ? redactTelemetryText(st.migrationError) : undefined,
      promptTokens: st.promptTokens ?? 0,
      completionTokens: st.completionTokens ?? 0,
      totalTokens: st.totalTokens ?? 0,
      creditsUsed: Math.round((st.creditsUsed ?? 0) * 1000) / 1000,
      startedAt: st.startedAt,
      finishedAt: st.finishedAt,
      lastActivityAt: st.lastActivityAt,
      durationMs: wallDurationMs,
    },
    project: project
      ? {
          id: project.id,
          name: project.name,
          status: project.status,
          repoUrl: project.repoUrl,
          vercelDeployUrl: project.vercelDeployUrl,
          githubRepoName: project.githubRepoName,
          supabaseProjectName: project.supabaseProjectName,
        }
      : null,
    summary: {
      ...summary,
      wallDurationMs,
      promptTokens: st.promptTokens ?? 0,
      completionTokens: st.completionTokens ?? 0,
      totalCredits: Math.max(
        summary.totalCredits,
        Math.round((st.creditsUsed ?? 0) * 1000) / 1000,
      ),
      totalTokens: Math.max(summary.totalTokens, st.totalTokens ?? 0),
    },
    modelBreakdown,
    systemPrompts,
    spans,
    usageEvents: usageRows.map((r) => ({
      id: r.id,
      kind: r.kind,
      provider: r.provider ?? undefined,
      model: r.model ?? undefined,
      promptTokens: r.promptTokens,
      completionTokens: r.completionTokens,
      totalTokens: r.totalTokens,
      credits: Math.round(r.credits * 1000) / 1000,
      createdAt: r.createdAt.toISOString(),
    })),
    files,
    fileSource,
    gitCheckpoints: checkpoints,
    diffs,
    diffSource,
  });
});

sessionsRoute.get("/:id/diff", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await loadSessionForViewer(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Session not found" }, 404);
  }

  const fromHash = c.req.query("from")?.trim() || "";
  const toHash = c.req.query("to")?.trim() || "";
  if ((fromHash && !SAFE_GIT_HASH_RE.test(fromHash)) || (toHash && !SAFE_GIT_HASH_RE.test(toHash))) {
    return c.json({ error: "Invalid git commit hash" }, 400);
  }

  if (entry.sandbox) {
    const diff = await entry.sandbox.gitDiff(fromHash || undefined, toHash || undefined);
    return c.json({ ...diff, source: "sandbox" });
  }

  const bundle = await loadSnapshotDiffs(id);
  if (!bundle || bundle.diffs.length === 0) {
    return c.json({
      fromHash,
      toHash,
      files: [],
      rawPatch: "",
      source: "none",
      note: "No persisted git diff bundle recorded for this run yet.",
    });
  }

  const matched =
    bundle.diffs.find(
      (d) =>
        (!fromHash || d.fromHash === fromHash) &&
        (!toHash || d.toHash === toHash),
    ) ?? bundle.diffs[0]!;

  return c.json({
    ...matched,
    source: "snapshot",
    availablePairs: bundle.diffs.map((d) => ({
      fromHash: d.fromHash,
      toHash: d.toHash,
      fileCount: d.files.length,
    })),
  });
});

sessionsRoute.get("/:id/file", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await loadSessionForViewer(id, session.googleUser.email);
  const path = c.req.query("path");
  if (!entry || !path) {
    return c.json({ error: "Session or file path not found" }, 404);
  }

  try {
    assertSafePath("/__session_virtual_root__", path, {
      allowProtected: true,
      allowEnvFiles: false,
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Forbidden file path" }, 403);
  }
  if (!isSnapshotPathAllowed(path)) {
    return c.json({ error: "This file cannot be viewed." }, 403);
  }

  if (entry.sandbox) {
    try {
      if (BINARY_EXT_RE.test(path)) {
        const buf = await entry.sandbox.readFileBuffer(path);
        return c.json({ path, content: `[Binary asset: ${buf.byteLength} bytes]`, binary: true });
      }
      const content = await entry.sandbox.readFile(path);
      return c.json({ path, content });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Read failed" }, 400);
    }
  }

  const snapFiles = await loadSnapshotFiles(id);
  const matched = snapFiles?.find((f) => f.path === path);
  if (!matched) {
    return c.json({ error: "File not found in sandbox or snapshot" }, 404);
  }
  if (matched.encoding === "base64") {
    const bytes = Buffer.from(matched.content, "base64").byteLength;
    return c.json({ path, content: `[Binary asset: ${bytes} bytes]`, binary: true });
  }
  return c.json({ path, content: matched.content });
});
