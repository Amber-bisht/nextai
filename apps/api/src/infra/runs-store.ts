import type { AppSpec, RunEvent, RunPhase, RunState } from "../harness/state-machine";
import type { CompactedAttempt } from "../harness/compaction";
import type {
  ClarifyingQuestion,
  DesignPreferences,
  PendingConfirmation,
} from "../harness/preflight";
import { Prisma } from "../generated/prisma/client";
import { decryptJson, encryptJson } from "./crypto";
import { getPrisma } from "./db";

export interface EncryptedRunSecrets {
  envVars?: Record<string, string>;
  dbPassword?: string;
}

const writeQueues = new Map<string, Promise<void>>();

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
  const payload = {
    ownerEmail: state.ownerEmail ?? null,
    prompt: state.prompt,
    phase: state.phase,
    workDir: state.workDir ?? null,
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
    previewUrl: state.previewUrl ?? null,
    error: state.error ?? null,
    totalTokens: state.totalTokens,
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

/**
 * Serializes writes per runId so concurrent SSE event callbacks never race out of order.
 */
export function savePersistedRunState(state: RunState): Promise<void> {
  const prev = writeQueues.get(state.id) ?? Promise.resolve();
  const snapshot = JSON.parse(JSON.stringify(state)) as RunState;
  const next = prev
    .catch(() => {})
    .then(() => performSaveRunState(snapshot));
  writeQueues.set(state.id, next);
  return next;
}

export function saveEncryptedRunSecrets(
  runId: string,
  secrets: EncryptedRunSecrets,
): Promise<void> {
  const prev = writeQueues.get(runId) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const cipher = await encryptJson(secrets);
      await getPrisma().harnessRun.updateMany({
        where: { id: runId },
        data: { encryptedSecrets: cipher },
      });
    });
  writeQueues.set(runId, next);
  return next;
}

export async function loadEncryptedRunSecrets(
  runId: string,
): Promise<EncryptedRunSecrets | undefined> {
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
    previewUrl: row.previewUrl ?? undefined,
    error: row.error ?? undefined,
    totalTokens: row.totalTokens,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt ?? undefined,
  };
}

export async function deletePersistedRunState(runId: string): Promise<void> {
  const pending = writeQueues.get(runId);
  if (pending) {
    await pending.catch(() => {});
    writeQueues.delete(runId);
  }
  await getPrisma().harnessRun.deleteMany({ where: { id: runId } });
}
