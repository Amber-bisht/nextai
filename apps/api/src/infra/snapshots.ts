import { gunzipSync, gzipSync } from "node:zlib";
import { getPrisma, isDatabaseConfigured } from "./db";
import type { SandboxInstance } from "./sandbox";

const BINARY_EXT_RE = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|eot|pdf|zip|mp4|mp3)$/i;

export interface SnapshotFileEntry {
  path: string;
  encoding: "utf-8" | "base64";
  content: string;
}

export interface WorkspaceSnapshotRecord {
  runId: string;
  commitHash?: string;
  fileCount: number;
  bundleBytes: number;
  manifest: string[];
  pushedToGithub: boolean;
  githubRepoUrl?: string;
  pushError?: string;
  updatedAt: string;
}

interface SerializedBundle {
  files: SnapshotFileEntry[];
}

export async function captureSandboxSnapshot(
  runId: string,
  sandbox: SandboxInstance,
  commitHash?: string,
): Promise<WorkspaceSnapshotRecord> {
  const allPaths = await sandbox.listFiles();
  const safePaths = allPaths.filter(
    (p) => p === ".env.example" || (!p.startsWith(".env") && !p.startsWith(".git")),
  );

  const files: SnapshotFileEntry[] = [];
  for (const path of safePaths) {
    if (BINARY_EXT_RE.test(path)) {
      const buf = await sandbox.readFileBuffer(path);
      files.push({
        path,
        encoding: "base64",
        content: buf.toString("base64"),
      });
    } else {
      const content = await sandbox.readFile(path);
      files.push({
        path,
        encoding: "utf-8",
        content,
      });
    }
  }

  const rawJson = JSON.stringify({ files } satisfies SerializedBundle);
  const compressed = gzipSync(Buffer.from(rawJson, "utf8"));
  const bundleBase64 = compressed.toString("base64");
  const manifest = safePaths;

  if (isDatabaseConfigured()) {
    const row = await getPrisma().workspaceSnapshot.upsert({
      where: { runId },
      create: {
        runId,
        commitHash: commitHash ?? null,
        fileCount: files.length,
        bundleBytes: compressed.byteLength,
        bundleBase64,
        manifest,
      },
      update: {
        commitHash: commitHash ?? null,
        fileCount: files.length,
        bundleBytes: compressed.byteLength,
        bundleBase64,
        manifest,
      },
    });

    return {
      runId: row.runId,
      commitHash: row.commitHash ?? undefined,
      fileCount: row.fileCount,
      bundleBytes: row.bundleBytes,
      manifest,
      pushedToGithub: row.pushedToGithub,
      githubRepoUrl: row.githubRepoUrl ?? undefined,
      pushError: row.pushError ?? undefined,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  return {
    runId,
    commitHash,
    fileCount: files.length,
    bundleBytes: compressed.byteLength,
    manifest,
    pushedToGithub: false,
    updatedAt: new Date().toISOString(),
  };
}

export async function markSnapshotGithubStatus(
  runId: string,
  status: { pushedToGithub: boolean; githubRepoUrl?: string; pushError?: string },
): Promise<void> {
  if (!isDatabaseConfigured()) return;
  await getPrisma().workspaceSnapshot.updateMany({
    where: { runId },
    data: {
      pushedToGithub: status.pushedToGithub,
      githubRepoUrl: status.githubRepoUrl ?? null,
      pushError: status.pushError ?? null,
    },
  });
}

export async function loadSnapshotMetadata(
  runId: string,
): Promise<WorkspaceSnapshotRecord | undefined> {
  if (!isDatabaseConfigured()) return undefined;
  const row = await getPrisma().workspaceSnapshot.findUnique({
    where: { runId },
    select: {
      runId: true,
      commitHash: true,
      fileCount: true,
      bundleBytes: true,
      manifest: true,
      pushedToGithub: true,
      githubRepoUrl: true,
      pushError: true,
      updatedAt: true,
    },
  });
  if (!row) return undefined;
  return {
    runId: row.runId,
    commitHash: row.commitHash ?? undefined,
    fileCount: row.fileCount,
    bundleBytes: row.bundleBytes,
    manifest: Array.isArray(row.manifest) ? (row.manifest as string[]) : [],
    pushedToGithub: row.pushedToGithub,
    githubRepoUrl: row.githubRepoUrl ?? undefined,
    pushError: row.pushError ?? undefined,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function loadSnapshotFiles(runId: string): Promise<SnapshotFileEntry[] | undefined> {
  if (!isDatabaseConfigured()) return undefined;
  const row = await getPrisma().workspaceSnapshot.findUnique({
    where: { runId },
    select: { bundleBase64: true },
  });
  if (!row) return undefined;
  const gz = Buffer.from(row.bundleBase64, "base64");
  const jsonText = gunzipSync(gz).toString("utf8");
  const parsed = JSON.parse(jsonText) as SerializedBundle;
  return parsed.files ?? [];
}

export async function restoreSnapshotToSandbox(
  runId: string,
  sandbox: SandboxInstance,
): Promise<boolean> {
  const files = await loadSnapshotFiles(runId);
  if (!files || files.length === 0) return false;
  for (const f of files) {
    if (f.encoding === "base64") {
      await sandbox.writeFileBuffer(f.path, Buffer.from(f.content, "base64"));
    } else {
      await sandbox.writeFile(f.path, f.content);
    }
  }
  await sandbox.gitCheckpoint("chk-rehydrate: restored workspace snapshot");
  return true;
}
