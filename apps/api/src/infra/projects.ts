import type { DesignPreferences } from "../harness/preflight";
import { Prisma } from "../generated/prisma/client";
import { getPrisma } from "./db";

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
  githubRepoName?: string;
  githubVisibility?: "public" | "private";
  repoUrl?: string;
  vercelDeployUrl?: string;
  status: string;
  createdAt: string;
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
  githubRepoName: string | null;
  githubVisibility: string;
  repoUrl: string | null;
  vercelDeployUrl: string | null;
  status: string;
  createdAt: Date;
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
    githubRepoName: row.githubRepoName ?? undefined,
    githubVisibility: (row.githubVisibility === "private" ? "private" : "public"),
    repoUrl: row.repoUrl ?? undefined,
    vercelDeployUrl: row.vercelDeployUrl ?? undefined,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  };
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
    githubVisibility: record.githubVisibility ?? "public",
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
    },
  });
}
