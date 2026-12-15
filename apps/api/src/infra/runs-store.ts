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

interface Deferred {
  resolve: () => void;
  reject: (err: unknown) => void;
}

/**
 * Per-run write slot. All writes of one run go through `chain` in order. A state save only records
 * the newest RunState reference; it is serialized when the write actually starts, so a snapshot that
 * is replaced before then costs nothing.
 */
interface RunWriteSlot {
  chain: Promise<void>;
  pendingState?: RunState;
  stateWaiters: Deferred[];
  stateTaskQueued: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const DEBOUNCE_WINDOW_MS = 1_000;
const MAX_WRITE_META = 2_000;
const writeSlots = new Map<string, RunWriteSlot>();
// Survives slot cleanup so debounced writes stay rate-limited across idle gaps.
const writeMeta = new Map<string, { lastWriteAt: number; lastPhase?: string }>();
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

export const ACTIVE_CRASH_PHASES = [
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

function getSlot(runId: string): RunWriteSlot {
  let slot = writeSlots.get(runId);
  if (!slot) {
    slot = { chain: Promise.resolve(), stateWaiters: [], stateTaskQueued: false };
    writeSlots.set(runId, slot);
  }
  return slot;
}

function rememberWrite(runId: string, phase?: string): void {
  if (!writeMeta.has(runId) && writeMeta.size >= MAX_WRITE_META) {
    const oldest = writeMeta.keys().next().value;
    if (oldest) writeMeta.delete(oldest);
  }
  writeMeta.set(runId, { lastWriteAt: Date.now(), lastPhase: phase });
}

function appendToChain(runId: string, slot: RunWriteSlot, fn: () => Promise<void>): Promise<void> {
  const next = slot.chain.catch(() => {}).then(fn);
  const tracked = next.finally(() => {
    if (
      slot.chain === tracked &&
      !slot.pendingState &&
      !slot.timer &&
      !slot.stateTaskQueued &&
      writeSlots.get(runId) === slot
    ) {
      writeSlots.delete(runId);
    }
  });
  slot.chain = tracked;
  // Keep unhandled-rejection noise away; callers that care hold `next`.
  tracked.catch(() => {});
  return next;
}

function queueStateTask(runId: string, slot: RunWriteSlot): void {
  if (slot.timer) {
    clearTimeout(slot.timer);
    slot.timer = undefined;
  }
  if (slot.stateTaskQueued) return;
  slot.stateTaskQueued = true;
  void appendToChain(runId, slot, async () => {
    slot.stateTaskQueued = false;
    const state = slot.pendingState;
    const waiters = slot.stateWaiters.splice(0);
    slot.pendingState = undefined;
    if (!state) {
      for (const w of waiters) w.resolve();
      return;
    }
    try {
      await performSaveRunState(state);
      rememberWrite(runId, state.phase);
      for (const w of waiters) w.resolve();
    } catch (err) {
      rememberWrite(runId, undefined);
      for (const w of waiters) w.reject(err);
    }
  }).catch(() => {});
}

function flushRunWrites(runId: string): Promise<void> {
  const slot = writeSlots.get(runId);
  if (!slot) return Promise.resolve();
  if (slot.timer || (slot.pendingState && !slot.stateTaskQueued)) {
    queueStateTask(runId, slot);
  }
  return slot.chain.catch(() => {});
}

/**
 * Persists a run snapshot.
 *  - default: durable; resolves once this snapshot (or a newer one of the same run) is written.
 *    A queued older snapshot of the same run is replaced by the newer one.
 *  - `debounce: true`: resolves at once; the write may be delayed up to ~1 s (immediately when the
 *    phase changed), coalescing bursts of events into one upsert.
 */
export function savePersistedRunState(
  state: RunState,
  opts: { debounce?: boolean } = {},
): Promise<void> {
  if (!isDatabaseConfigured() || isRunDeleted(state.id)) return Promise.resolve();
  const slot = getSlot(state.id);
  slot.pendingState = state;

  if (opts.debounce) {
    if (slot.stateTaskQueued || slot.timer) return Promise.resolve();
    const meta = writeMeta.get(state.id);
    const phaseChanged = !meta || meta.lastPhase !== state.phase;
    const wait = phaseChanged ? 0 : DEBOUNCE_WINDOW_MS - (Date.now() - meta.lastWriteAt);
    if (wait <= 0) {
      queueStateTask(state.id, slot);
    } else {
      slot.timer = setTimeout(() => {
        slot.timer = undefined;
        queueStateTask(state.id, slot);
      }, wait);
      (slot.timer as { unref?: () => void }).unref?.();
    }
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    slot.stateWaiters.push({ resolve, reject });
    queueStateTask(state.id, slot);
  });
}

/** Writes every pending (debounced) run snapshot now. For shutdown. */
export async function flushPendingRunStates(): Promise<void> {
  await Promise.all(Array.from(writeSlots.keys()).map((id) => flushRunWrites(id)));
}

export function saveEncryptedRunSecrets(
  runId: string,
  secrets: EncryptedRunSecrets,
): Promise<void> {
  if (!isDatabaseConfigured() || isRunDeleted(runId)) return Promise.resolve();
  const slot = getSlot(runId);
  // The row must exist before updateMany can attach secrets to it: write any pending state first.
  if (slot.pendingState) queueStateTask(runId, slot);
  return appendToChain(runId, slot, async () => {
    if (isRunDeleted(runId)) return;
    const cipher = await encryptJson(secrets, "run-secrets");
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
  await flushRunWrites(runId);
  const row = await getPrisma().harnessRun.findUnique({
    where: { id: runId },
    select: { encryptedSecrets: true },
  });
  if (!row?.encryptedSecrets) return undefined;
  return (await decryptJson<EncryptedRunSecrets>(row.encryptedSecrets, "run-secrets")) ?? undefined;
}

export async function loadPersistedRunState(runId: string): Promise<RunState | undefined> {
  if (!isDatabaseConfigured()) return undefined;
  await flushRunWrites(runId);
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
  const slot = writeSlots.get(runId);
  if (slot) {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = undefined;
    slot.pendingState = undefined;
    for (const w of slot.stateWaiters.splice(0)) w.resolve();
    await slot.chain.catch(() => {});
    writeSlots.delete(runId);
  }
  writeMeta.delete(runId);
  if (isDatabaseConfigured()) {
    await getPrisma().harnessRun.deleteMany({ where: { id: runId } });
  }
}

export function clearDeletedRunMarker(runId: string): void {
  deletedRuns.delete(runId);
}

export const DEFAULT_STALE_RUN_MS = 180_000;
export const STALE_RUN_ERROR =
  "Build interrupted because the API worker stopped. Click Resume Build below to continue.";

/**
 * Fails runs left in an active phase whose heartbeat (`lastActivityAt`) is older than `staleMs`,
 * i.e. runs whose worker died. Returns the reconciled run IDs so callers can notify SSE streams.
 */
export async function reconcileStaleActiveRunIds(
  opts: { staleMs?: number } = {},
): Promise<string[]> {
  if (!isDatabaseConfigured()) return [];
  const staleMs =
    opts.staleMs !== undefined && Number.isFinite(opts.staleMs) && opts.staleMs >= 0
      ? opts.staleMs
      : DEFAULT_STALE_RUN_MS;
  const cutoff = new Date(Date.now() - staleMs);
  const prisma = getPrisma();
  const staleWhere: Prisma.HarnessRunWhereInput = {
    phase: { in: ACTIVE_CRASH_PHASES },
    lastActivityAt: { lt: cutoff },
  };
  const stuck = await prisma.harnessRun.findMany({
    where: staleWhere,
    select: { id: true },
  });
  if (stuck.length === 0) return [];

  const ids = stuck.map((r) => r.id);
  const now = Date.now();
  const [updated] = await prisma.$transaction([
    // Re-check staleness in the update so a run that heartbeated in between is not failed.
    prisma.harnessRun.updateMany({
      where: { id: { in: ids }, ...staleWhere },
      data: {
        phase: "FAILED",
        error: STALE_RUN_ERROR,
        finishedAt: now,
      },
    }),
    prisma.project.updateMany({
      where: { runId: { in: ids }, run: { is: { phase: "FAILED" } } },
      data: { status: "FAILED" },
    }),
  ]);
  if (updated.count === 0) return [];
  if (updated.count >= ids.length) return ids;
  const confirmed = await prisma.harnessRun
    .findMany({
      where: { id: { in: ids }, phase: "FAILED" },
      select: { id: true },
    })
    .catch(() => []);
  return confirmed.length > 0 ? confirmed.map((r) => r.id) : ids;
}

/** Numeric wrapper over reconcileStaleActiveRunIds for callers that only need the count. */
export async function reconcileStaleActiveRuns(opts: { staleMs?: number } = {}): Promise<number> {
  const ids = await reconcileStaleActiveRunIds(opts);
  return ids.length;
}

export async function listPersistedRuns(params: {
  q?: string;
  phase?: string;
  model?: string;
  limit?: number;
  ownerEmail?: string;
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
  if (params.ownerEmail !== undefined) {
    where.ownerEmail = params.ownerEmail;
  }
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
    const [groups, errorGroups] = await Promise.all([
      prisma.runTraceEvent.groupBy({
        by: ["runId", "kind", "provider", "model"],
        where: { runId: { in: runIds }, kind: { in: ["LLM_CALL", "TOOL_CALL"] } },
        _count: { _all: true },
      }),
      prisma.runTraceEvent.groupBy({
        by: ["runId"],
        where: { runId: { in: runIds }, status: "ERROR" },
        _count: { _all: true },
      }),
    ]);
    const statsFor = (runId: string) => {
      let stats = traceAggByRun.get(runId);
      if (!stats) {
        stats = { models: new Set(), llmCalls: 0, toolCalls: 0, errorSpans: 0 };
        traceAggByRun.set(runId, stats);
      }
      return stats;
    };
    for (const g of groups) {
      const stats = statsFor(g.runId);
      const count = g._count._all;
      if (g.kind === "LLM_CALL") {
        stats.llmCalls += count;
        if (g.provider && g.model) stats.models.add(`${g.provider}/${g.model}`);
      } else if (g.kind === "TOOL_CALL") {
        stats.toolCalls += count;
      }
    }
    for (const g of errorGroups) {
      statsFor(g.runId).errorSpans += g._count._all;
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
