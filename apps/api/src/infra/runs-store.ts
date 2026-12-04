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
import { Prisma } from "../generated/prisma/client";
import { decryptJson, encryptJson } from "./crypto";
import { getPrisma, isDatabaseConfigured } from "./db";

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
