import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DesignPreferences } from "../harness/preflight";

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

const dataDir = resolve(import.meta.dir, "../../../../.data");
const storeFile = join(dataDir, "projects.json");

function loadAll(): ProjectRecord[] {
  if (!existsSync(storeFile)) return [];
  try {
    return JSON.parse(readFileSync(storeFile, "utf8")) as ProjectRecord[];
  } catch {
    return [];
  }
}

function saveAll(items: ProjectRecord[]): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(storeFile, JSON.stringify(items, null, 2), "utf8");
}

export function listProjectsForUser(ownerEmail: string): ProjectRecord[] {
  return loadAll()
    .filter((p) => p.ownerEmail === ownerEmail)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getProjectById(id: string): ProjectRecord | undefined {
  return loadAll().find((p) => p.id === id);
}

export function saveProject(record: ProjectRecord): void {
  const all = loadAll();
  const idx = all.findIndex((p) => p.id === record.id);
  if (idx >= 0) {
    all[idx] = record;
  } else {
    all.push(record);
  }
  saveAll(all);
}

export function updateProjectByRunId(
  runId: string,
  patch: Partial<ProjectRecord>,
): void {
  const all = loadAll();
  const idx = all.findIndex((p) => p.runId === runId);
  if (idx >= 0) {
    all[idx] = { ...all[idx], ...patch };
    saveAll(all);
  }
}
