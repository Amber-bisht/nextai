import { Prisma } from "../generated/prisma/client";
import { getPrisma, isDatabaseConfigured } from "./db";

export const MAX_PROJECTS_PER_ACCOUNT = 5;

export type UsageKind =
  | "LLM_PLANNER"
  | "LLM_CODER"
  | "LLM_TRIAGE"
  | "LLM_FIXER"
  | "SANDBOX_BOOT"
  | "PLAYWRIGHT_RUN";

export const FLAT_CREDITS: Record<"SANDBOX_BOOT" | "PLAYWRIGHT_RUN", number> = {
  SANDBOX_BOOT: 1.0,
  PLAYWRIGHT_RUN: 0.5,
};

function roundCredits(val: number): number {
  return Math.round(val * 1000) / 1000;
}

/**
 * Computes LLM usage credits (the daily cap in checkCreditCap is enforced on the sum of these).
 * Weighted tokens: 1 credit per 1,000 weighted tokens (uncached input * 1 + cached input * 0.1 + output * 3).
 */
export function calculateLlmCredits(usage?: {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
}): number {
  if (!usage) return 0;
  const prompt = Math.max(0, usage.promptTokens ?? 0);
  const cached = Math.min(prompt, Math.max(0, usage.cacheReadTokens ?? 0));
  const uncachedPrompt = Math.max(0, prompt - cached);
  const completion = Math.max(0, usage.completionTokens ?? 0);
  const total = Math.max(0, usage.totalTokens ?? prompt + completion);
  if (prompt === 0 && completion === 0) {
    return total > 0 ? Math.max(0.001, roundCredits(total / 1000)) : 0;
  }
  const weighted = uncachedPrompt + cached * 0.1 + completion * 3;
  return Math.max(0.001, roundCredits(weighted / 1000));
}

export function computeUsageCredits(params: {
  kind: UsageKind;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  credits?: number;
}): number {
  let credits = params.credits;
  if (credits === undefined) {
    if (params.kind === "SANDBOX_BOOT" || params.kind === "PLAYWRIGHT_RUN") {
      credits = FLAT_CREDITS[params.kind];
    } else {
      credits = calculateLlmCredits({
        promptTokens: params.promptTokens,
        completionTokens: params.completionTokens,
        totalTokens: params.totalTokens,
        cacheReadTokens: params.cacheReadTokens,
      });
    }
  }
  return roundCredits(Math.max(0, Number.isFinite(credits) ? credits : 0));
}

// ---------------------------------------------------------------------------
// Daily credit cap: DB total for today (cached) + credits recorded in this process not yet flushed.
// ---------------------------------------------------------------------------

const DEFAULT_DAILY_CREDIT_CAP = 50_000;
const CAP_CACHE_TTL_MS = 15_000;

interface OwnerDayTally {
  day: string;
  dbUsed: number;
  dbBonus: number;
  dbFetchedAt: number;
  pending: number;
  refreshing?: Promise<void>;
}

const ownerTallies = new Map<string, OwnerDayTally>();

function utcDayKey(ms = Date.now()): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function normalizeOwner(email?: string): string | undefined {
  const trimmed = email?.trim().toLowerCase();
  return trimmed ? trimmed : undefined;
}

function getOwnerTally(owner: string): OwnerDayTally {
  const day = utcDayKey();
  let tally = ownerTallies.get(owner);
  if (!tally || tally.day !== day) {
    tally = { day, dbUsed: 0, dbBonus: 0, dbFetchedAt: 0, pending: 0 };
    ownerTallies.set(owner, tally);
  }
  return tally;
}

export class CreditCapExceededError extends Error {
  readonly used: number;
  readonly cap: number;
  constructor(used: number, cap: number) {
    super(
      `Daily credit cap reached (${roundCredits(used)} of ${cap} credits used today). Try again tomorrow (UTC).`,
    );
    this.name = "CreditCapExceededError";
    this.used = used;
    this.cap = cap;
  }
}

export function getDailyCreditCap(): number {
  const raw = process.env.DAILY_CREDIT_CAP?.trim();
  if (!raw) return DEFAULT_DAILY_CREDIT_CAP;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : DEFAULT_DAILY_CREDIT_CAP;
}

async function refreshOwnerTally(owner: string, ownerEmail: string, tally: OwnerDayTally): Promise<void> {
  if (tally.refreshing) return tally.refreshing;
  const dayStart = new Date(`${tally.day}T00:00:00.000Z`);
  tally.refreshing = (async () => {
    try {
      const prisma = getPrisma();
      const [agg, grantAgg] = await Promise.all([
        prisma.usageEvent.aggregate({
          where: { ownerEmail, createdAt: { gte: dayStart } },
          _sum: { credits: true },
        }),
        prisma.creditGrant
          ?.aggregate({
            where: { email: owner, day: tally.day },
            _sum: { credits: true },
          })
          ?.catch(() => ({ _sum: { credits: 0 } })) ?? Promise.resolve({ _sum: { credits: 0 } }),
      ]);
      if (ownerTallies.get(owner) === tally) {
        tally.dbUsed = roundCredits(agg._sum.credits ?? 0);
        tally.dbBonus = roundCredits(grantAgg._sum.credits ?? 0);
        tally.dbFetchedAt = Date.now();
      }
    } catch {
      // Keep the previous value; the cap is best effort when the DB is unreachable.
    } finally {
      tally.refreshing = undefined;
    }
  })();
  return tally.refreshing;
}

export async function checkCreditCap(
  ownerEmail?: string,
): Promise<{ ok: boolean; used: number; cap: number }> {
  const cap = getDailyCreditCap();
  const owner = normalizeOwner(ownerEmail);
  if (!owner) return { ok: true, used: 0, cap };
  const tally = getOwnerTally(owner);

  if (!isDatabaseConfigured()) {
    const effectiveCap =
      cap <= 0 ? cap : tally.dbBonus > 0 ? roundCredits(cap + tally.dbBonus) : cap;
    return { ok: true, used: roundCredits(tally.pending), cap: effectiveCap };
  }
  if (Date.now() - tally.dbFetchedAt > CAP_CACHE_TTL_MS) {
    await refreshOwnerTally(owner, ownerEmail!.trim(), tally);
  }
  const used = roundCredits(tally.dbUsed + tally.pending);
  const effectiveCap =
    cap <= 0 ? cap : tally.dbBonus > 0 ? roundCredits(cap + tally.dbBonus) : cap;
  return { ok: effectiveCap <= 0 || used < effectiveCap, used, cap: effectiveCap };
}

export async function grantDailyCredits(params: {
  email: string;
  credits: number;
  day?: string;
  reason?: string;
}): Promise<{ email: string; day: string; credits: number }> {
  const email = normalizeOwner(params.email);
  if (!email) throw new Error("Email is required for credit grant.");
  const credits = roundCredits(Math.max(0, params.credits));
  if (!Number.isFinite(credits) || credits <= 0) {
    throw new Error("Credits must be greater than 0.");
  }
  const day = params.day ?? utcDayKey();
  if (isDatabaseConfigured()) {
    await getPrisma().creditGrant.create({
      data: { email, day, credits, reason: params.reason ?? null },
    });
  }
  const tally = ownerTallies.get(email);
  if (tally && tally.day === day) {
    tally.dbBonus = roundCredits(tally.dbBonus + credits);
    tally.dbFetchedAt = Date.now();
  }
  return { email, day, credits };
}

export async function assertWithinCreditCap(ownerEmail?: string): Promise<void> {
  const res = await checkCreditCap(ownerEmail);
  if (!res.ok) throw new CreditCapExceededError(res.used, res.cap);
}

// ---------------------------------------------------------------------------
// Usage event queue: recordUsageEvent never waits on the database.
// ---------------------------------------------------------------------------

interface QueuedUsageEvent {
  ownerEmail?: string;
  projectId?: string;
  runId: string;
  kind: UsageKind;
  provider?: string;
  model?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  credits: number;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  day: string;
  attempts: number;
}

const USAGE_BATCH_SIZE = 50;
const USAGE_FLUSH_DELAY_MS = 250;
const MAX_USAGE_QUEUE = 5_000;
const MAX_FLUSH_ATTEMPTS = 3;
const PROJECT_CACHE_HIT_TTL_MS = 10 * 60_000;
const PROJECT_CACHE_MISS_TTL_MS = 15_000;
const MAX_PROJECT_CACHE = 2_000;

let usageQueue: QueuedUsageEvent[] = [];
let usageFlushTimer: ReturnType<typeof setTimeout> | undefined;
let usageFlushing: Promise<void> | undefined;
const projectIdByRun = new Map<string, { projectId: string | null; at: number }>();

function scheduleUsageFlush(): void {
  if (usageQueue.length >= USAGE_BATCH_SIZE) {
    if (usageFlushTimer) {
      clearTimeout(usageFlushTimer);
      usageFlushTimer = undefined;
    }
    void flushUsageEvents();
    return;
  }
  if (usageFlushTimer) return;
  usageFlushTimer = setTimeout(() => {
    usageFlushTimer = undefined;
    void flushUsageEvents();
  }, USAGE_FLUSH_DELAY_MS);
  (usageFlushTimer as { unref?: () => void }).unref?.();
}

async function resolveProjectIds(runIds: string[]): Promise<Map<string, string | null>> {
  const now = Date.now();
  const out = new Map<string, string | null>();
  const missing: string[] = [];
  for (const runId of runIds) {
    const hit = projectIdByRun.get(runId);
    const ttl = hit?.projectId ? PROJECT_CACHE_HIT_TTL_MS : PROJECT_CACHE_MISS_TTL_MS;
    if (hit && now - hit.at < ttl) out.set(runId, hit.projectId);
    else missing.push(runId);
  }
  if (missing.length > 0) {
    try {
      const rows = await getPrisma().project.findMany({
        where: { runId: { in: missing } },
        select: { id: true, runId: true },
      });
      const found = new Map(rows.map((r) => [r.runId, r.id]));
      if (projectIdByRun.size > MAX_PROJECT_CACHE) projectIdByRun.clear();
      for (const runId of missing) {
        const projectId = found.get(runId) ?? null;
        projectIdByRun.set(runId, { projectId, at: now });
        out.set(runId, projectId);
      }
    } catch {
      for (const runId of missing) out.set(runId, null);
    }
  }
  return out;
}

function settleTallies(batch: QueuedUsageEvent[]): void {
  for (const ev of batch) {
    const owner = normalizeOwner(ev.ownerEmail);
    if (!owner) continue;
    const tally = ownerTallies.get(owner);
    if (!tally || tally.day !== ev.day) continue;
    tally.pending = Math.max(0, roundCredits(tally.pending - ev.credits));
    tally.dbUsed = roundCredits(tally.dbUsed + ev.credits);
  }
}

async function writeUsageBatch(batch: QueuedUsageEvent[]): Promise<void> {
  const prisma = getPrisma();
  const missingProject = Array.from(
    new Set(batch.filter((e) => !e.projectId).map((e) => e.runId)),
  );
  const projectIds = missingProject.length > 0 ? await resolveProjectIds(missingProject) : new Map();

  const perRun = new Map<string, { prompt: number; completion: number; total: number; credits: number }>();
  const perProject = new Map<string, number>();
  const rows = batch.map((e) => {
    const projectId = e.projectId ?? projectIds.get(e.runId) ?? null;
    const run = perRun.get(e.runId) ?? { prompt: 0, completion: 0, total: 0, credits: 0 };
    run.prompt += e.promptTokens;
    run.completion += e.completionTokens;
    run.total += e.totalTokens;
    run.credits = roundCredits(run.credits + e.credits);
    perRun.set(e.runId, run);
    if (projectId) perProject.set(projectId, roundCredits((perProject.get(projectId) ?? 0) + e.credits));
    return {
      ownerEmail: e.ownerEmail ?? null,
      projectId,
      runId: e.runId,
      runRefId: e.runId,
      kind: e.kind,
      provider: e.provider ?? null,
      model: e.model ?? null,
      promptTokens: e.promptTokens,
      completionTokens: e.completionTokens,
      totalTokens: e.totalTokens,
      credits: e.credits,
      metadata: e.metadata
        ? (JSON.parse(JSON.stringify(e.metadata)) as Prisma.InputJsonValue)
        : undefined,
      createdAt: e.createdAt,
    };
  });

  await prisma.$transaction([
    prisma.usageEvent.createMany({ data: rows }),
    ...Array.from(perRun.entries()).map(([runId, sums]) =>
      prisma.harnessRun.updateMany({
        where: { id: runId },
        data: {
          promptTokens: { increment: sums.prompt },
          completionTokens: { increment: sums.completion },
          totalTokens: { increment: sums.total },
          creditsUsed: { increment: sums.credits },
        },
      }),
    ),
    ...Array.from(perProject.entries()).map(([projectId, credits]) =>
      prisma.project.updateMany({
        where: { id: projectId },
        data: { creditsUsed: { increment: credits } },
      }),
    ),
  ]);
}

/** Writes every queued usage event. Never throws. */
export async function flushUsageEvents(): Promise<void> {
  if (usageFlushing) {
    await usageFlushing;
  }
  if (usageQueue.length === 0) return;
  if (usageFlushTimer) {
    clearTimeout(usageFlushTimer);
    usageFlushTimer = undefined;
  }

  usageFlushing = (async () => {
    while (usageQueue.length > 0) {
      const batch = usageQueue.slice(0, USAGE_BATCH_SIZE);
      usageQueue = usageQueue.slice(batch.length);
      if (!isDatabaseConfigured()) {
        settleTallies(batch);
        continue;
      }
      try {
        await writeUsageBatch(batch);
        settleTallies(batch);
      } catch {
        // A row whose run is not persisted yet fails the batch: retry a few times, then drop.
        const retry = batch.filter((e) => ++e.attempts < MAX_FLUSH_ATTEMPTS);
        settleTallies(batch.filter((e) => e.attempts >= MAX_FLUSH_ATTEMPTS));
        if (retry.length > 0) {
          usageQueue = [...retry, ...usageQueue];
          break;
        }
      }
    }
  })();

  try {
    await usageFlushing;
  } finally {
    usageFlushing = undefined;
    if (usageQueue.length > 0) scheduleUsageFlush();
  }
}

export function pendingUsageEventCount(): number {
  return usageQueue.length;
}

/** Tests only. */
export function resetCreditStateForTests(): void {
  usageQueue = [];
  if (usageFlushTimer) clearTimeout(usageFlushTimer);
  usageFlushTimer = undefined;
  ownerTallies.clear();
  projectIdByRun.clear();
}

/**
 * Meters usage. Resolves at once with the credits; the database write is queued and batched and
 * its failures never reach the caller.
 */
export async function recordUsageEvent(params: {
  ownerEmail?: string;
  projectId?: string;
  runId: string;
  kind: UsageKind;
  provider?: string;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  credits?: number;
  metadata?: Record<string, unknown>;
}): Promise<number> {
  const promptTokens = Math.max(0, params.promptTokens ?? 0);
  const completionTokens = Math.max(0, params.completionTokens ?? 0);
  const totalTokens = Math.max(0, params.totalTokens ?? promptTokens + completionTokens);
  const credits = computeUsageCredits({
    kind: params.kind,
    promptTokens,
    completionTokens,
    totalTokens,
    credits: params.credits,
  });

  const owner = normalizeOwner(params.ownerEmail);
  const day = utcDayKey();
  if (owner) {
    const tally = getOwnerTally(owner);
    tally.pending = roundCredits(tally.pending + credits);
  }

  if (!isDatabaseConfigured()) {
    // No database: the tally is the only record, and it stays in `pending` for the day.
    return credits;
  }

  if (usageQueue.length >= MAX_USAGE_QUEUE) {
    settleTallies(usageQueue.splice(0, 1));
  }
  usageQueue.push({
    ownerEmail: params.ownerEmail,
    projectId: params.projectId,
    runId: params.runId,
    kind: params.kind,
    provider: params.provider,
    model: params.model,
    promptTokens,
    completionTokens,
    totalTokens,
    credits,
    metadata: params.metadata,
    createdAt: new Date(),
    day,
    attempts: 0,
  });
  scheduleUsageFlush();
  return credits;
}

export interface AccountUsageSummary {
  projectCount: number;
  maxProjects: number;
  totalCreditsUsed: number;
  totalTokensUsed: number;
  recentEvents: Array<{
    id: string;
    runRefId: string;
    projectId?: string;
    kind: string;
    provider?: string;
    model?: string;
    totalTokens: number;
    credits: number;
    createdAt: string;
  }>;
}

export async function getAccountUsageSummary(ownerEmail: string): Promise<AccountUsageSummary> {
  if (!isDatabaseConfigured()) {
    return {
      projectCount: 0,
      maxProjects: MAX_PROJECTS_PER_ACCOUNT,
      totalCreditsUsed: 0,
      totalTokensUsed: 0,
      recentEvents: [],
    };
  }

  const prisma = getPrisma();
  const [projectCount, agg, recent] = await Promise.all([
    prisma.project.count({ where: { ownerEmail } }),
    prisma.usageEvent.aggregate({
      where: { ownerEmail },
      _sum: { credits: true, totalTokens: true },
    }),
    prisma.usageEvent.findMany({
      where: { ownerEmail },
      orderBy: { createdAt: "desc" },
      take: 25,
    }),
  ]);

  return {
    projectCount,
    maxProjects: MAX_PROJECTS_PER_ACCOUNT,
    totalCreditsUsed: roundCredits(agg._sum.credits ?? 0),
    totalTokensUsed: agg._sum.totalTokens ?? 0,
    recentEvents: recent.map((e) => ({
      id: e.id,
      runRefId: e.runRefId,
      projectId: e.projectId ?? undefined,
      kind: e.kind,
      provider: e.provider ?? undefined,
      model: e.model ?? undefined,
      totalTokens: e.totalTokens,
      credits: roundCredits(e.credits),
      createdAt: e.createdAt.toISOString(),
    })),
  };
}
