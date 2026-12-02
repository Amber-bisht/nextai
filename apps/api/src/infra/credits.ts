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
 * Computes usage credits purely for metering/visibility (never enforces billing or limits).
 * Weighted tokens: 1 credit per 1,000 weighted tokens (input * 1 + output * 3).
 */
export function calculateLlmCredits(usage?: {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}): number {
  if (!usage) return 0;
  const prompt = Math.max(0, usage.promptTokens ?? 0);
  const completion = Math.max(0, usage.completionTokens ?? 0);
  const total = Math.max(0, usage.totalTokens ?? prompt + completion);
  if (prompt === 0 && completion === 0) {
    return total > 0 ? Math.max(0.001, roundCredits(total / 1000)) : 0;
  }
  const weighted = prompt + completion * 3;
  return Math.max(0.001, roundCredits(weighted / 1000));
}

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

  let credits = params.credits;
  if (credits === undefined) {
    if (params.kind === "SANDBOX_BOOT" || params.kind === "PLAYWRIGHT_RUN") {
      credits = FLAT_CREDITS[params.kind];
    } else {
      credits = calculateLlmCredits({ promptTokens, completionTokens, totalTokens });
    }
  }
  credits = roundCredits(Math.max(0, credits));

  if (!isDatabaseConfigured()) {
    return credits;
  }

  try {
    const prisma = getPrisma();
    const linkedProject =
      params.projectId ??
      (
        await prisma.project.findUnique({
          where: { runId: params.runId },
          select: { id: true },
        })
      )?.id;

    await prisma.$transaction([
      prisma.usageEvent.create({
        data: {
          ownerEmail: params.ownerEmail ?? null,
          projectId: linkedProject ?? null,
          runId: params.runId,
          runRefId: params.runId,
          kind: params.kind,
          provider: params.provider ?? null,
          model: params.model ?? null,
          promptTokens,
          completionTokens,
          totalTokens,
          credits,
          metadata: params.metadata
            ? (JSON.parse(JSON.stringify(params.metadata)) as Prisma.InputJsonValue)
            : undefined,
        },
      }),
      prisma.harnessRun.updateMany({
        where: { id: params.runId },
        data: {
          promptTokens: { increment: promptTokens },
          completionTokens: { increment: completionTokens },
          totalTokens: { increment: totalTokens },
          creditsUsed: { increment: credits },
        },
      }),
      ...(linkedProject
        ? [
            prisma.project.updateMany({
              where: { id: linkedProject },
              data: { creditsUsed: { increment: credits } },
            }),
          ]
        : []),
    ]);
  } catch {
    // Credit metering is non-blocking and must never interrupt agent execution.
  }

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
