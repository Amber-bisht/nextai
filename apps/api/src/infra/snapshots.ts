import { gunzipSync, gzipSync } from "node:zlib";
import { getPrisma, isDatabaseConfigured } from "./db";
import type { GitCheckpointInfo, GitDiffResult, SandboxInstance } from "./sandbox";

const BINARY_EXT_RE = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|eot|pdf|zip|mp4|mp3)$/i;
const MAX_PERSISTED_DIFFS = 15;
const MAX_DIFF_BUNDLE_GZIP_BYTES = 512 * 1024;
const MAX_MEMORY_SNAPSHOTS = 50;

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

export interface PersistedDiffBundle {
  checkpoints: GitCheckpointInfo[];
  diffs: GitDiffResult[];
}

interface MemorySnapshotEntry {
  metadata: WorkspaceSnapshotRecord;
  files: SnapshotFileEntry[];
  diffBundle?: PersistedDiffBundle;
}

/**
 * Paths a snapshot (or a publish) may carry: everything except the `.git` directory and env files.
 * `.gitignore`, `.github/**` and `.env.example` are kept.
 */
export function isSnapshotPathAllowed(path: string): boolean {
  const segments = path.split("/");
  if (segments.some((seg) => seg === ".git")) return false;
  const base = segments[segments.length - 1] ?? "";
  if (base.startsWith(".env") && base !== ".env.example") return false;
  return true;
}

const READ_BATCH_SIZE = 400;
const RESTORE_CONCURRENCY = 8;
// Generator-managed directories: files here that are absent from the snapshot are stale template files.
const MANAGED_DIR_PREFIXES = ["src/", "prisma/", "supabase/", "public/"];

async function readTextFilesBatched(
  sandbox: SandboxInstance,
  paths: string[],
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const batchRead = (sandbox as Partial<Pick<SandboxInstance, "readFiles">>).readFiles;
  if (typeof batchRead === "function") {
    for (let i = 0; i < paths.length; i += READ_BATCH_SIZE) {
      const chunk = paths.slice(i, i + READ_BATCH_SIZE);
      const results = await batchRead.call(sandbox, chunk);
      for (const r of results) out.set(r.path, r.content);
    }
    return out;
  }
  for (const path of paths) {
    out.set(path, await sandbox.readFile(path).catch(() => null));
  }
  return out;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

const memorySnapshotStore = new Map<string, MemorySnapshotEntry>();

function setMemorySnapshot(runId: string, entry: MemorySnapshotEntry): void {
  if (memorySnapshotStore.size >= MAX_MEMORY_SNAPSHOTS) {
    const oldest = memorySnapshotStore.keys().next().value;
    if (oldest) memorySnapshotStore.delete(oldest);
  }
  memorySnapshotStore.set(runId, entry);
}

async function collectSandboxDiffBundle(sandbox: SandboxInstance): Promise<PersistedDiffBundle> {
  const checkpoints = await sandbox.gitCheckpoints().catch(() => []);
  const diffs: GitDiffResult[] = [];
  const seenPairs = new Set<string>();

  const addDiff = async (fromHash: string | undefined, toHash: string | undefined) => {
    if (diffs.length >= MAX_PERSISTED_DIFFS) return;
    const key = `${fromHash ?? ""}:${toHash ?? ""}`;
    if (seenPairs.has(key)) return;
    seenPairs.add(key);
    const diff = await sandbox.gitDiff(fromHash, toHash).catch(() => undefined);
    if (diff) diffs.push(diff);
  };

  if (checkpoints.length >= 2) {
    const first = checkpoints[0]!.hash;
    const last = checkpoints[checkpoints.length - 1]!.hash;
    await addDiff(first, last);
    for (let i = checkpoints.length - 1; i >= 1 && diffs.length < MAX_PERSISTED_DIFFS; i--) {
      await addDiff(checkpoints[i - 1]!.hash, checkpoints[i]!.hash);
    }
  } else if (checkpoints.length === 1) {
    await addDiff(undefined, checkpoints[0]!.hash);
  } else {
    await addDiff(undefined, undefined);
  }

  return { checkpoints, diffs };
}

function encodeDiffBundle(bundle: PersistedDiffBundle): string {
  let payload: PersistedDiffBundle = bundle;
  let compressed = gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
  if (compressed.byteLength > MAX_DIFF_BUNDLE_GZIP_BYTES) {
    payload = {
      checkpoints: bundle.checkpoints,
      diffs: bundle.diffs.slice(0, 4).map((d) => ({
        ...d,
        rawPatch: d.rawPatch.slice(0, 64_000),
        files: d.files.map((f) => ({ ...f, patch: f.patch.slice(0, 16_000) })),
      })),
    };
    compressed = gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
  }
  return compressed.toString("base64");
}

function decodeDiffBundle(base64: string): PersistedDiffBundle | undefined {
  try {
    const gz = Buffer.from(base64, "base64");
    const parsed = JSON.parse(gunzipSync(gz).toString("utf8")) as PersistedDiffBundle;
    return {
      checkpoints: Array.isArray(parsed.checkpoints) ? parsed.checkpoints : [],
      diffs: Array.isArray(parsed.diffs) ? parsed.diffs : [],
    };
  } catch {
    return undefined;
  }
}

export async function captureSandboxSnapshot(
  runId: string,
  sandbox: SandboxInstance,
  commitHash?: string,
): Promise<WorkspaceSnapshotRecord> {
  const allPaths = await sandbox.listFiles();
  const safePaths = allPaths.filter(isSnapshotPathAllowed);
  const binaryPaths = safePaths.filter((p) => BINARY_EXT_RE.test(p));
  const textPaths = safePaths.filter((p) => !BINARY_EXT_RE.test(p));

  const textContents = await readTextFilesBatched(sandbox, textPaths);
  const byPath = new Map<string, SnapshotFileEntry>();
  const bufferPaths = [...binaryPaths];
  for (const path of textPaths) {
    const content = textContents.get(path);
    if (typeof content === "string") {
      byPath.set(path, { path, encoding: "utf-8", content });
    } else {
      // null = missing, blocked or binary: try a raw read, skip when that fails too.
      bufferPaths.push(path);
    }
  }
  for (const path of bufferPaths) {
    const buf = await sandbox.readFileBuffer(path).catch(() => undefined);
    if (buf) byPath.set(path, { path, encoding: "base64", content: buf.toString("base64") });
  }
  const files = safePaths.flatMap((p) => {
    const entry = byPath.get(p);
    return entry ? [entry] : [];
  });

  const diffBundle = await collectSandboxDiffBundle(sandbox);
  const diffBundlesBase64 = encodeDiffBundle(diffBundle);

  const rawJson = JSON.stringify({ files } satisfies SerializedBundle);
  const compressed = gzipSync(Buffer.from(rawJson, "utf8"));
  const bundleBase64 = compressed.toString("base64");
  const manifest = files.map((f) => f.path);

  if (isDatabaseConfigured()) {
    const row = await getPrisma().workspaceSnapshot.upsert({
      where: { runId },
      create: {
        runId,
        commitHash: commitHash ?? null,
        fileCount: files.length,
        bundleBytes: compressed.byteLength,
        bundleBase64,
        diffBundlesBase64,
        manifest,
      },
      update: {
        commitHash: commitHash ?? null,
        fileCount: files.length,
        bundleBytes: compressed.byteLength,
        bundleBase64,
        diffBundlesBase64,
        manifest,
      },
    });

    const record: WorkspaceSnapshotRecord = {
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
    // The database holds the files and diffs; drop any older in-memory copy.
    memorySnapshotStore.delete(runId);
    return record;
  }

  const record: WorkspaceSnapshotRecord = {
    runId,
    commitHash,
    fileCount: files.length,
    bundleBytes: compressed.byteLength,
    manifest,
    pushedToGithub: false,
    updatedAt: new Date().toISOString(),
  };
  setMemorySnapshot(runId, { metadata: record, files, diffBundle });
  return record;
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
  if (!isDatabaseConfigured()) {
    return memorySnapshotStore.get(runId)?.metadata;
  }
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
  if (!row) return memorySnapshotStore.get(runId)?.metadata;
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
  if (!isDatabaseConfigured()) {
    return memorySnapshotStore.get(runId)?.files;
  }
  const row = await getPrisma().workspaceSnapshot.findUnique({
    where: { runId },
    select: { bundleBase64: true },
  });
  if (!row) return memorySnapshotStore.get(runId)?.files;
  const gz = Buffer.from(row.bundleBase64, "base64");
  const jsonText = gunzipSync(gz).toString("utf8");
  const parsed = JSON.parse(jsonText) as SerializedBundle;
  return parsed.files ?? [];
}

export async function loadSnapshotDiffs(runId: string): Promise<PersistedDiffBundle | undefined> {
  if (!isDatabaseConfigured()) {
    return memorySnapshotStore.get(runId)?.diffBundle;
  }
  const row = await getPrisma().workspaceSnapshot.findUnique({
    where: { runId },
    select: { diffBundlesBase64: true },
  });
  if (!row?.diffBundlesBase64) {
    return memorySnapshotStore.get(runId)?.diffBundle;
  }
  return decodeDiffBundle(row.diffBundlesBase64);
}

/**
 * Writes a snapshot into a freshly booted sandbox. Harness-internal: protected template files
 * (AGENTS.md, package.json, ...) are part of the snapshot, so writes pass `allowProtected`.
 * Stale template files under generator-managed directories that the snapshot does not contain are
 * removed. Throws on a failed write; the caller owns (and must destroy) the sandbox on failure.
 */
export async function restoreSnapshotToSandbox(
  runId: string,
  sandbox: SandboxInstance,
): Promise<boolean> {
  const files = await loadSnapshotFiles(runId);
  if (!files || files.length === 0) return false;
  const restorable = files.filter((f) => isSnapshotPathAllowed(f.path));

  await runWithConcurrency(restorable, RESTORE_CONCURRENCY, async (f) => {
    if (f.encoding === "base64") {
      await sandbox.writeFileBuffer(f.path, Buffer.from(f.content, "base64"), {
        allowProtected: true,
      });
    } else {
      await sandbox.writeFile(f.path, f.content, { allowProtected: true });
    }
  });

  const snapshotPaths = new Set(restorable.map((f) => f.path));
  const present = await sandbox.listFiles().catch(() => [] as string[]);
  const stale = present.filter(
    (p) => MANAGED_DIR_PREFIXES.some((dir) => p.startsWith(dir)) && !snapshotPaths.has(p),
  );
  for (const path of stale) {
    await sandbox.deleteFile(path).catch(() => {});
  }

  await sandbox.gitCheckpoint("chk-rehydrate: restored workspace snapshot");
  return true;
}
