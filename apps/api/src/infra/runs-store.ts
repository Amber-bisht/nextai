import type {
  AppSpec,
  ConversationTurn,
  RunEvent,
  RunPhase,
  RunState,
} from "../harness/state-machine";
import type { CompactedAttempt } from "../harness/compaction";
import type {
  ClarifyingQuestion,
  DesignPreferences,
  PendingConfirmation,
} from "../harness/preflight";
import { redactTelemetryText } from "../harness/guardrails";
import { Prisma } from "../generated/prisma/client";
import { decryptJson, encryptJson } from "./crypto";
import { getPrisma, isDatabaseConfigured } from "./db";

export interface PersistedRunListItem {
  id: string;
  ownerEmail?: string;
  prompt: string;
  appName?: string;
  phase: string;
  sandboxState: string;
  projectId?: string;
  projectName?: string;
  repoUrl?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  creditsUsed: number;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  createdAt: string;
  updatedAt: string;
  models: string[];
  llmCalls: number;
  toolCalls: number;
  errorSpans: number;
}

export interface EncryptedRunSecrets {
  envVars?: Record<string, string>;
  dbPassword?: string;
}

const writeQueues = new Map<string, Promise<void>>();
const DELETED_MARKER_TTL_MS = 10 * 60_000;
const MAX_DELETED_MARKERS = 500;
const deletedRuns = new Map<string, number>();

function isRunDeleted(runId: string): boolean {
  const deletedAt = deletedRuns.get(runId);
  if (deletedAt === undefined) return false;
  if (Date.now() - deletedAt > DELETED_MARKER_TTL_MS) {
    deletedRuns.delete(runId);
    return false;
  }
  return true;
}

function markRunDeleted(runId: string): void {
  const now = Date.now();
  for (const [id, ts] of deletedRuns.entries()) {
    if (now - ts > DELETED_MARKER_TTL_MS) deletedRuns.delete(id);
  }
  if (deletedRuns.size >= MAX_DELETED_MARKERS) {
    const oldest = deletedRuns.keys().next().value;
    if (oldest) deletedRuns.delete(oldest);
  }
  deletedRuns.set(runId, now);
}

const ACTIVE_CRASH_PHASES = [
  "QUEUED",
  "PREFLIGHT",
  "PLAN",
  "PROVISION_DB",
  "BOOT_SANDBOX",
  "GENERATE_CODE",
  "GATE_CHECK",
  "REPAIR",
];

function toJsonInput(val: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(val)) as Prisma.InputJsonValue;
}

function toNullableJsonInput(
  val: unknown,
): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput {
  if (val === undefined || val === null) return Prisma.DbNull;
  return JSON.parse(JSON.stringify(val)) as Prisma.InputJsonValue;
}

async function performSaveRunState(state: RunState): Promise<void> {
  if (!isDatabaseConfigured() || isRunDeleted(state.id)) return;

  const payload = {
    ownerEmail: state.ownerEmail ?? null,
    prompt: state.prompt,
    phase: state.phase,
    workDir: state.workDir ?? null,
    sandboxState: state.sandboxState ?? "NONE",
    lastActivityAt: new Date(state.lastActivityAt ?? Date.now()),
    design: toNullableJsonInput(state.design),
    envKeys: state.envKeys,
    assets: state.assets,
    clarifyingQuestions: toNullableJsonInput(state.clarifyingQuestions),
    clarificationAnswers: toNullableJsonInput(state.clarificationAnswers),
    pendingConfirmation: toNullableJsonInput(state.pendingConfirmation),
    confirmDestructive: state.confirmDestructive ?? null,
    requirePlanApproval: state.requirePlanApproval ?? null,
    planApproved: state.planApproved ?? null,
    requireDbSetup: state.requireDbSetup ?? null,
    dbSetupCompleted: state.dbSetupCompleted ?? false,
    pendingFollowUpPrompt: state.pendingFollowUpPrompt ?? null,
    pendingFollowUpMode: state.pendingFollowUpMode ?? null,
    supabaseProjectId: state.supabaseProjectId ?? null,
    supabaseProjectName: state.supabaseProjectName ?? null,
    migrationApplied: state.migrationApplied ?? null,
    migrationError: state.migrationError ?? null,
    appSpec: toNullableJsonInput(state.appSpec),
    checkpoints: state.checkpoints,
    attempts: toJsonInput(state.attempts),
    events: toJsonInput(state.events),
    conversationTurns: toJsonInput(state.conversationTurns ?? []),
    previewUrl: state.previewUrl ?? null,
    error: state.error ?? null,
    promptTokens: state.promptTokens ?? 0,
    completionTokens: state.completionTokens ?? 0,
    totalTokens: state.totalTokens,
    creditsUsed: state.creditsUsed ?? 0,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt ?? null,
  };

  await getPrisma().harnessRun.upsert({
    where: { id: state.id },
    create: {
      id: state.id,
      ...payload,
    },
    update: payload,
  });
}

function enqueueWrite(runId: string, fn: () => Promise<void>): Promise<void> {
  const prev = writeQueues.get(runId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tracked = next.finally(() => {
    if (writeQueues.get(runId) === tracked) {
      writeQueues.delete(runId);
    }
  });
  writeQueues.set(runId, tracked);
  return tracked;
}

/**
 * Serializes writes per runId and cleans completed queue promises to avoid memory leaks.
 */
export function savePersistedRunState(state: RunState): Promise<void> {
  if (isRunDeleted(state.id)) return Promise.resolve();
  const snapshot = JSON.parse(JSON.stringify(state)) as RunState;
  return enqueueWrite(state.id, () => performSaveRunState(snapshot));
}

export function saveEncryptedRunSecrets(
  runId: string,
  secrets: EncryptedRunSecrets,
): Promise<void> {
  if (!isDatabaseConfigured() || isRunDeleted(runId)) return Promise.resolve();
  return enqueueWrite(runId, async () => {
    if (isRunDeleted(runId)) return;
    const cipher = await encryptJson(secrets);
    await getPrisma().harnessRun.updateMany({
      where: { id: runId },
      data: { encryptedSecrets: cipher },
    });
  });
}

export async function loadEncryptedRunSecrets(
  runId: string,
): Promise<EncryptedRunSecrets | undefined> {
  if (!isDatabaseConfigured()) return undefined;
  const pending = writeQueues.get(runId);
  if (pending) {
    await pending.catch(() => {});
  }
  const row = await getPrisma().harnessRun.findUnique({
    where: { id: runId },
    select: { encryptedSecrets: true },
  });
  if (!row?.encryptedSecrets) return undefined;
  return (await decryptJson<EncryptedRunSecrets>(row.encryptedSecrets)) ?? undefined;
}

export async function loadPersistedRunState(runId: string): Promise<RunState | undefined> {
  if (!isDatabaseConfigured()) return undefined;
  const pending = writeQueues.get(runId);
  if (pending) {
    await pending.catch(() => {});
  }
  const row = await getPrisma().harnessRun.findUnique({ where: { id: runId } });
  if (!row) return undefined;

  return {
    id: row.id,
    ownerEmail: row.ownerEmail ?? undefined,
    prompt: row.prompt,
    phase: row.phase as RunPhase,
    workDir: row.workDir ?? undefined,
    sandboxState: row.sandboxState as RunState["sandboxState"],
    lastActivityAt: row.lastActivityAt.getTime(),
    design: (row.design ?? undefined) as DesignPreferences | undefined,
    envKeys: row.envKeys,
    assets: row.assets,
    clarifyingQuestions: (row.clarifyingQuestions ?? undefined) as
      | ClarifyingQuestion[]
      | undefined,
    clarificationAnswers: (row.clarificationAnswers ?? undefined) as
      | Record<string, string>
      | undefined,
    pendingConfirmation: (row.pendingConfirmation ?? undefined) as
      | PendingConfirmation
      | undefined,
    confirmDestructive: row.confirmDestructive ?? undefined,
    requirePlanApproval: row.requirePlanApproval ?? undefined,
    planApproved: row.planApproved ?? undefined,
    requireDbSetup: row.requireDbSetup ?? undefined,
    dbSetupCompleted: row.dbSetupCompleted,
    pendingFollowUpPrompt: row.pendingFollowUpPrompt ?? undefined,
    pendingFollowUpMode: row.pendingFollowUpMode ?? undefined,
    supabaseProjectId: row.supabaseProjectId ?? undefined,
    supabaseProjectName: row.supabaseProjectName ?? undefined,
    migrationApplied: row.migrationApplied ?? undefined,
    migrationError: row.migrationError ?? undefined,
    appSpec: (row.appSpec ?? undefined) as AppSpec | undefined,
    checkpoints: row.checkpoints,
    attempts: (Array.isArray(row.attempts) ? row.attempts : []) as unknown as CompactedAttempt[],
    events: (Array.isArray(row.events) ? row.events : []) as unknown as RunEvent[],
    conversationTurns: (Array.isArray(row.conversationTurns)
      ? row.conversationTurns
      : []) as unknown as ConversationTurn[],
    previewUrl: row.previewUrl ?? undefined,
    error: row.error ?? undefined,
    promptTokens: row.promptTokens,
    completionTokens: row.completionTokens,
    totalTokens: row.totalTokens,
    creditsUsed: Math.round((row.creditsUsed ?? 0) * 1000) / 1000,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt ?? undefined,
  };
}

export async function touchRunActivity(runId: string, sandboxState?: string): Promise<void> {
  if (!isDatabaseConfigured()) return;
  await getPrisma().harnessRun
    .updateMany({
      where: { id: runId },
      data: {
        lastActivityAt: new Date(),
        ...(sandboxState ? { sandboxState } : {}),
      },
    })
    .catch(() => {});
}

export async function deletePersistedRunState(runId: string): Promise<void> {
  markRunDeleted(runId);
  const pending = writeQueues.get(runId);
  if (pending) {
    await pending.catch(() => {});
    writeQueues.delete(runId);
  }
  if (isDatabaseConfigured()) {
    await getPrisma().harnessRun.deleteMany({ where: { id: runId } });
  }
}

export function clearDeletedRunMarker(runId: string): void {
  deletedRuns.delete(runId);
}

/**
 * Reconciles active runs interrupted by an API crash/restart so clients don't hang forever.
 */
export async function reconcileStaleActiveRuns(): Promise<number> {
  if (!isDatabaseConfigured()) return 0;
  const prisma = getPrisma();
  const stuck = await prisma.harnessRun.findMany({
    where: { phase: { in: ACTIVE_CRASH_PHASES } },
    select: { id: true },
  });
  if (stuck.length === 0) return 0;

  const ids = stuck.map((r) => r.id);
  const now = Date.now();
  await prisma.$transaction([
    prisma.harnessRun.updateMany({
      where: { id: { in: ids } },
      data: {
        phase: "FAILED",
        error: "Build interrupted because the API worker restarted. Submit a retry or iterate.",
        finishedAt: now,
      },
    }),
    prisma.project.updateMany({
      where: { runId: { in: ids } },
      data: { status: "FAILED" },
    }),
  ]);
  return stuck.length;
}

export async function listPersistedRuns(params: {
  q?: string;
  phase?: string;
  model?: string;
  limit?: number;
}): Promise<PersistedRunListItem[]> {
  if (!isDatabaseConfigured()) return [];
  const prisma = getPrisma();
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 100);
  const queryText = params.q?.trim();
  const phaseFilter = params.phase?.trim().toUpperCase();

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

  const where: Prisma.HarnessRunWhereInput = {};
  if (phaseFilter && phaseFilter !== "ALL") {
    if (phaseFilter === "ACTIVE") where.phase = { in: Array.from(ACTIVE_PHASES) };
    else if (phaseFilter === "HITL") where.phase = { in: Array.from(HITL_PHASES) };
    else where.phase = phaseFilter;
  }
  if (queryText) {
    where.OR = [
      { id: { contains: queryText, mode: "insensitive" } },
      { prompt: { contains: queryText, mode: "insensitive" } },
      { ownerEmail: { contains: queryText, mode: "insensitive" } },
      { error: { contains: queryText, mode: "insensitive" } },
      { project: { name: { contains: queryText, mode: "insensitive" } } },
    ];
  }

  const rows = await prisma.harnessRun.findMany({
    where,
    orderBy: { updatedAt: "desc" },
    take: limit,
    select: {
      id: true,
      ownerEmail: true,
      prompt: true,
      phase: true,
      sandboxState: true,
      appSpec: true,
      promptTokens: true,
      completionTokens: true,
      totalTokens: true,
      creditsUsed: true,
      error: true,
      startedAt: true,
      finishedAt: true,
      createdAt: true,
      updatedAt: true,
      project: {
        select: { id: true, name: true, repoUrl: true },
      },
    },
  });

  const runIds = rows.map((r) => r.id);
  const traceAggByRun = new Map<
    string,
    { models: Set<string>; llmCalls: number; toolCalls: number; errorSpans: number }
  >();

  if (runIds.length > 0) {
    const spans = await prisma.runTraceEvent.findMany({
      where: { runId: { in: runIds } },
      select: { runId: true, kind: true, status: true, provider: true, model: true },
    });
    for (const sp of spans) {
      let stats = traceAggByRun.get(sp.runId);
      if (!stats) {
        stats = { models: new Set(), llmCalls: 0, toolCalls: 0, errorSpans: 0 };
        traceAggByRun.set(sp.runId, stats);
      }
      if (sp.kind === "LLM_CALL") {
        stats.llmCalls += 1;
        if (sp.provider && sp.model) stats.models.add(`${sp.provider}/${sp.model}`);
      } else if (sp.kind === "TOOL_CALL") {
        stats.toolCalls += 1;
      }
      if (sp.status === "ERROR") stats.errorSpans += 1;
    }
  }

  const items: PersistedRunListItem[] = [];
  for (const r of rows) {
    const spec = r.appSpec as { appName?: string } | null;
    const stats = traceAggByRun.get(r.id);
    const models = stats ? Array.from(stats.models) : [];
    if (
      params.model &&
      params.model !== "ALL" &&
      !models.some((m) => m.toLowerCase().includes(params.model!.toLowerCase()))
    ) {
      continue;
    }
    items.push({
      id: r.id,
      ownerEmail: r.ownerEmail ?? undefined,
      prompt: redactTelemetryText(r.prompt),
      appName: spec?.appName,
      phase: r.phase,
      sandboxState: r.sandboxState,
      projectId: r.project?.id,
      projectName: r.project?.name,
      repoUrl: r.project?.repoUrl ?? undefined,
      promptTokens: r.promptTokens,
      completionTokens: r.completionTokens,
      totalTokens: r.totalTokens,
      creditsUsed: Math.round((r.creditsUsed ?? 0) * 1000) / 1000,
      error: r.error ? redactTelemetryText(r.error) : undefined,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt ?? undefined,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      models,
      llmCalls: stats?.llmCalls ?? 0,
      toolCalls: stats?.toolCalls ?? 0,
      errorSpans: stats?.errorSpans ?? 0,
    });
  }

  return items;
}
