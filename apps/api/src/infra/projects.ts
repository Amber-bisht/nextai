import type { DesignPreferences } from "../harness/preflight";
import { Prisma } from "../generated/prisma/client";
import { MAX_PROJECTS_PER_ACCOUNT } from "./credits";
import { decryptJson, encryptJson } from "./crypto";
import { getPrisma, isDatabaseConfigured } from "./db";
import { refreshSupabaseOAuthToken, type SupabaseOAuthTokens } from "./supabase";

const PROJECT_SUPABASE_PURPOSE = "project-supabase-auth";

export interface ProjectRecord {
  id: string;
  ownerEmail: string;
  name: string;
  prompt: string;
  runId: string;
  design?: DesignPreferences;
  envKeys?: string[];
  assets?: string[];
  supabaseProjectId?: string;
  supabaseProjectName?: string;
  supabaseConnected?: boolean;
  githubRepoName?: string;
  githubVisibility?: "public" | "private";
  repoUrl?: string;
  vercelDeployUrl?: string;
  status: string;
  creditsUsed?: number;
  createdAt: string;
  updatedAt?: string;
}

function toJsonInput(val: unknown): Prisma.InputJsonValue | undefined {
  if (val === undefined || val === null) return undefined;
  return JSON.parse(JSON.stringify(val)) as Prisma.InputJsonValue;
}

function mapRow(row: {
  id: string;
  ownerEmail: string;
  name: string;
  prompt: string;
  runId: string;
  design: Prisma.JsonValue | null;
  envKeys: string[];
  assets: string[];
  supabaseProjectId: string | null;
  supabaseProjectName: string | null;
  encryptedSupabaseAuth: string | null;
  githubRepoName: string | null;
  githubVisibility: string;
  repoUrl: string | null;
  vercelDeployUrl: string | null;
  status: string;
  creditsUsed: number;
  createdAt: Date;
  updatedAt: Date;
}): ProjectRecord {
  return {
    id: row.id,
    ownerEmail: row.ownerEmail,
    name: row.name,
    prompt: row.prompt,
    runId: row.runId,
    design: (row.design ?? undefined) as DesignPreferences | undefined,
    envKeys: row.envKeys,
    assets: row.assets,
    supabaseProjectId: row.supabaseProjectId ?? undefined,
    supabaseProjectName: row.supabaseProjectName ?? undefined,
    supabaseConnected: Boolean(row.encryptedSupabaseAuth),
    githubRepoName: row.githubRepoName ?? undefined,
    githubVisibility: row.githubVisibility === "public" ? "public" : "private",
    repoUrl: row.repoUrl ?? undefined,
    vercelDeployUrl: row.vercelDeployUrl ?? undefined,
    status: row.status,
    creditsUsed: Math.round((row.creditsUsed ?? 0) * 1000) / 1000,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class ProjectQuotaExceededError extends Error {
  constructor(limit = MAX_PROJECTS_PER_ACCOUNT) {
    super(
      `Project limit reached (${limit} max active projects per account). Delete an existing project to create a new one.`,
    );
    this.name = "ProjectQuotaExceededError";
  }
}

export async function countProjectsForUser(ownerEmail: string): Promise<number> {
  return getPrisma().project.count({ where: { ownerEmail } });
}

export async function listProjectsForUser(ownerEmail: string): Promise<ProjectRecord[]> {
  const rows = await getPrisma().project.findMany({
    where: { ownerEmail },
    orderBy: { createdAt: "desc" },
  });
  return rows.map(mapRow);
}

export async function getProjectById(id: string): Promise<ProjectRecord | undefined> {
  const row = await getPrisma().project.findUnique({ where: { id } });
  return row ? mapRow(row) : undefined;
}

export async function getProjectByRunId(runId: string): Promise<ProjectRecord | undefined> {
  const row = await getPrisma().project.findUnique({ where: { runId } });
  return row ? mapRow(row) : undefined;
}

/**
 * Atomically checks the hardcoded 5-projects-per-account limit using a per-user
 * Postgres advisory transaction lock before creating the Project record.
 */
export async function createProjectWithQuota(record: ProjectRecord): Promise<void> {
  await getPrisma().$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${record.ownerEmail}))`;
    const count = await tx.project.count({ where: { ownerEmail: record.ownerEmail } });
    if (count >= MAX_PROJECTS_PER_ACCOUNT) {
      throw new ProjectQuotaExceededError(MAX_PROJECTS_PER_ACCOUNT);
    }
    await tx.project.create({
      data: {
        id: record.id,
        ownerEmail: record.ownerEmail,
        name: record.name,
        prompt: record.prompt,
        runId: record.runId,
        design: toJsonInput(record.design),
        envKeys: record.envKeys ?? [],
        assets: record.assets ?? [],
        supabaseProjectId: record.supabaseProjectId ?? null,
        supabaseProjectName: record.supabaseProjectName ?? null,
        githubRepoName: record.githubRepoName ?? null,
        githubVisibility: record.githubVisibility ?? "private",
        repoUrl: record.repoUrl ?? null,
        vercelDeployUrl: record.vercelDeployUrl ?? null,
        status: record.status,
        creditsUsed: record.creditsUsed ?? 0,
        createdAt: record.createdAt ? new Date(record.createdAt) : undefined,
      },
    });
  });
}

export async function saveProject(record: ProjectRecord): Promise<void> {
  const data = {
    ownerEmail: record.ownerEmail,
    name: record.name,
    prompt: record.prompt,
    runId: record.runId,
    design: toJsonInput(record.design),
    envKeys: record.envKeys ?? [],
    assets: record.assets ?? [],
    supabaseProjectId: record.supabaseProjectId ?? null,
    supabaseProjectName: record.supabaseProjectName ?? null,
    githubRepoName: record.githubRepoName ?? null,
    githubVisibility: record.githubVisibility ?? "private",
    repoUrl: record.repoUrl ?? null,
    vercelDeployUrl: record.vercelDeployUrl ?? null,
    status: record.status,
  };

  await getPrisma().project.upsert({
    where: { id: record.id },
    create: {
      id: record.id,
      ...data,
      createdAt: record.createdAt ? new Date(record.createdAt) : undefined,
    },
    update: data,
  });
}

export async function updateProjectByRunId(
  runId: string,
  patch: Partial<ProjectRecord>,
): Promise<void> {
  await getPrisma().project.updateMany({
    where: { runId },
    data: {
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.repoUrl !== undefined ? { repoUrl: patch.repoUrl } : {}),
      ...(patch.vercelDeployUrl !== undefined
        ? { vercelDeployUrl: patch.vercelDeployUrl }
        : {}),
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.design !== undefined ? { design: toJsonInput(patch.design) } : {}),
      ...(patch.envKeys !== undefined ? { envKeys: patch.envKeys } : {}),
      ...(patch.assets !== undefined ? { assets: patch.assets } : {}),
      ...(patch.supabaseProjectId !== undefined
        ? { supabaseProjectId: patch.supabaseProjectId }
        : {}),
      ...(patch.supabaseProjectName !== undefined
        ? { supabaseProjectName: patch.supabaseProjectName }
        : {}),
      ...(patch.githubRepoName !== undefined
        ? { githubRepoName: patch.githubRepoName }
        : {}),
      ...(patch.githubVisibility !== undefined
        ? { githubVisibility: patch.githubVisibility }
        : {}),
    },
  });
}

export async function deleteProjectForUser(id: string, ownerEmail: string): Promise<ProjectRecord | null> {
  const existing = await getPrisma().project.findUnique({ where: { id } });
  if (!existing || existing.ownerEmail !== ownerEmail) return null;
  await getPrisma().project.delete({ where: { id } });
  return mapRow(existing);
}

/**
 * Encrypts and stores Supabase OAuth tokens directly on the target project row.
 */
export async function saveProjectSupabaseAuth(
  projectId: string,
  ownerEmail: string,
  tokens: SupabaseOAuthTokens,
): Promise<boolean> {
  if (!tokens.supabaseToken) return false;
  const existing = await getPrisma().project.findUnique({
    where: { id: projectId },
    select: { ownerEmail: true, encryptedSupabaseAuth: true },
  });
  if (!existing || existing.ownerEmail !== ownerEmail) return false;

  const prev = existing.encryptedSupabaseAuth
    ? await decryptJson<SupabaseOAuthTokens>(
        existing.encryptedSupabaseAuth,
        PROJECT_SUPABASE_PURPOSE,
      ).catch(() => null)
    : null;
  const merged: SupabaseOAuthTokens = {
    supabaseToken: tokens.supabaseToken,
    supabaseRefreshToken: tokens.supabaseRefreshToken ?? prev?.supabaseRefreshToken,
    supabaseExpiresAt: tokens.supabaseExpiresAt,
  };
  const encrypted = await encryptJson(merged, PROJECT_SUPABASE_PURPOSE);
  await getPrisma().project.update({
    where: { id: projectId },
    data: { encryptedSupabaseAuth: encrypted },
  });
  return true;
}

async function resolveProjectSupabaseToken(row: {
  id: string;
  encryptedSupabaseAuth: string | null;
} | null): Promise<string | undefined> {
  if (!row?.encryptedSupabaseAuth) return undefined;
  const tokens = await decryptJson<SupabaseOAuthTokens>(
    row.encryptedSupabaseAuth,
    PROJECT_SUPABASE_PURPOSE,
  ).catch(() => null);
  if (!tokens?.supabaseToken) return undefined;

  const refreshed = await refreshSupabaseOAuthToken(tokens);
  if (!refreshed?.supabaseToken) return tokens.supabaseToken;

  try {
    const encrypted = await encryptJson(refreshed, PROJECT_SUPABASE_PURPOSE);
    await getPrisma().project.update({
      where: { id: row.id },
      data: { encryptedSupabaseAuth: encrypted },
    });
    return refreshed.supabaseToken;
  } catch {
    return tokens.supabaseToken;
  }
}

export async function getValidProjectSupabaseToken(
  projectId: string,
  ownerEmail?: string,
): Promise<string | undefined> {
  const row = await getPrisma().project.findUnique({
    where: { id: projectId },
    select: { id: true, ownerEmail: true, encryptedSupabaseAuth: true },
  });
  if (!row || (ownerEmail && row.ownerEmail !== ownerEmail)) return undefined;
  return resolveProjectSupabaseToken(row);
}

export async function resolveProjectSupabaseTokenForRun(
  runId: string,
  ownerEmail?: string,
): Promise<{ hasProject: boolean; token?: string }> {
  if (!isDatabaseConfigured()) return { hasProject: false };
  const row = await getPrisma().project.findUnique({
    where: { runId },
    select: { id: true, ownerEmail: true, encryptedSupabaseAuth: true },
  });
  if (!row) return { hasProject: false };
  if (ownerEmail && row.ownerEmail !== ownerEmail) return { hasProject: true };
  return { hasProject: true, token: await resolveProjectSupabaseToken(row) };
}

export async function getValidProjectSupabaseTokenByRunId(
  runId: string,
  ownerEmail?: string,
): Promise<string | undefined> {
  const res = await resolveProjectSupabaseTokenForRun(runId, ownerEmail);
  return res.token;
}
