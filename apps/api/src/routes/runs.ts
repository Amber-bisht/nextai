import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  assertSafeExternalPostgresUrl,
  detectUiPolicyFromContext,
  redactConnectionSecrets,
  sanitizeAssetFilename,
  sanitizeEnvVars,
  scanAntiLegacyAndSecrets,
  validateEnvVarsAgainstSpecs,
} from "../harness/guardrails";
import { DesignPreferencesSchema, type DesignPreferences } from "../harness/preflight";
import { MultiModelRouter } from "../harness/router";
import {
  AppSpecSchema,
  HarnessRunner,
  type AppSpec,
  type RunEvent,
  type RunState,
  type StreamChunkEvent,
  type UploadedAsset,
} from "../harness/state-machine";
import { MAX_PROJECTS_PER_ACCOUNT } from "../infra/credits";
import { getPrisma, isDatabaseConfigured } from "../infra/db";
import { decryptJson } from "../infra/crypto";
import {
  buildVercelCloneUrl,
  createRepoAndPush,
  pushFilesToExistingRepoUrl,
  type RepoFilePayload,
} from "../infra/github";
import {
  clearMemoryTracesForRun,
  listTraceSpans,
  logStructured,
  newTraceId,
  recordTraceSpan,
  runEventBus,
  stripHeavyTracePayloads,
  summarizeRunTraces,
} from "../infra/observability";
import {
  countProjectsForUser,
  getProjectByRunId,
  updateProjectByRunId,
} from "../infra/projects";
import {
  deletePersistedRunState,
  loadEncryptedRunSecrets,
  loadPersistedRunState,
  saveEncryptedRunSecrets,
  savePersistedRunState,
} from "../infra/runs-store";
import { createSandboxProvider, type RunningServer, type SandboxInstance } from "../infra/sandbox";
import { getSession, getValidSupabaseToken, type SessionData } from "../infra/session";
import {
  captureSandboxSnapshot,
  loadSnapshotFiles,
  loadSnapshotMetadata,
  markSnapshotGithubStatus,
  restoreSnapshotToSandbox,
  type SnapshotFileEntry,
} from "../infra/snapshots";
import {
  buildSupabasePostgresUrls,
  getSupabaseProject,
  runSupabaseSql,
  verifyPostgresConnection,
} from "../infra/supabase";

const UploadedAssetSchema = z.object({
  filename: z.string().min(1).max(120),
  base64: z.string().min(1).max(3_000_000),
  mimeType: z.string().optional(),
});

const CreateRunSchema = z.object({
  prompt: z.string().min(3).max(4000),
  design: DesignPreferencesSchema.optional(),
  supabaseProjectId: z.string().optional(),
  supabaseProjectName: z.string().optional(),
  supabaseDbPassword: z.string().max(128).optional(),
  assets: z.array(UploadedAssetSchema).max(5).optional(),
  confirmDestructive: z.boolean().optional(),
  requirePlanApproval: z.boolean().optional(),
  requireDbSetup: z.boolean().optional(),
  interactiveMode: z.boolean().optional(),
});

const DbConfigSchema = z.object({
  mode: z.enum(["existing", "new", "custom", "none"]),
  supabaseProjectId: z.string().optional(),
  supabaseProjectName: z.string().optional(),
  dbPassword: z.string().max(128).optional(),
  customDatabaseUrl: z.string().max(2000).optional(),
  customDirectUrl: z.string().max(2000).optional(),
});

const ConfirmSchema = z.object({
  confirmed: z.boolean(),
  confirmationPhrase: z.string().optional(),
});

const ApprovePlanSchema = z.object({
  approved: z.boolean(),
  appSpec: AppSpecSchema.optional(),
  envVars: z.record(z.string(), z.string()).optional(),
});

const ReplanSchema = z.object({
  feedback: z.string().min(2).max(2000),
});

const ResumeClarifySchema = z.object({
  answers: z.record(z.string(), z.string()),
  envVars: z.record(z.string(), z.string()).optional(),
  design: DesignPreferencesSchema.optional(),
  siteName: z.string().min(2).max(60).optional(),
  assets: z.array(UploadedAssetSchema).max(5).optional(),
});

const IterateSchema = z.object({
  prompt: z.string().min(3).max(4000),
  confirmDestructive: z.boolean().optional(),
});

const PreDestroyBackupSchema = z.object({
  vmId: z.string().optional(),
  commitHash: z.string().optional(),
  files: z.array(
    z.object({
      path: z.string().min(1),
      encoding: z.enum(["utf-8", "base64"]),
      content: z.string(),
    }),
  ),
});

const RollbackSchema = z.object({
  commitHash: z.string().regex(/^[a-f0-9]{4,40}$/i, "Invalid git commit hash"),
});

const SAFE_GIT_HASH_RE = /^[a-f0-9]{4,40}$/i;
const BINARY_EXT_RE = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|eot|pdf|zip|mp4|mp3)$/i;
const IDLE_SANDBOX_TTL_MS = Number(process.env.SANDBOX_IDLE_TTL_MS ?? 15 * 60_000);
const RUN_CACHE_TTL_MS = 30 * 60_000;

type BusEnvelope =
  | { kind: "phase"; event: RunEvent; phase: RunState["phase"]; previewUrl?: string }
  | { kind: "token"; chunk: StreamChunkEvent };

export interface StoredRun {
  state: RunState;
  sandbox?: SandboxInstance;
  server?: RunningServer;
  startingServerPromise?: Promise<void>;
  abortController?: AbortController;
  transitionBusy?: boolean;
  pendingEnvVars?: Record<string, string>;
  pendingAssets?: UploadedAsset[];
  pendingSupabaseToken?: string;
  pendingDbPassword?: string;
  pendingFollowUpPrompt?: string;
  siteNameProvided?: boolean;
  activeStreams: number;
}

const runStore = new Map<string, StoredRun>();
const sandboxProvider = createSandboxProvider();

function isValidSandboxSecret(provided?: string): boolean {
  const expected = process.env.SANDBOX_VPS_SECRET ?? "";
  if (!expected || !provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function lookupLatestGithubTokenForUser(ownerEmail?: string): Promise<string | undefined> {
  if (!ownerEmail || !isDatabaseConfigured()) return undefined;
  try {
    const sessions = await getPrisma().userSession.findMany({
      where: { email: ownerEmail, expiresAt: { gt: new Date() } },
      orderBy: { updatedAt: "desc" },
      take: 3,
    });
    for (const s of sessions) {
      const data = await decryptJson<SessionData>(s.data);
      if (data?.githubToken) return data.githubToken;
    }
  } catch {
    // Best-effort lookup
  }
  return undefined;
}

async function pushFilesToUserGithubIfAvailable(params: {
  runId: string;
  ownerEmail?: string;
  githubToken?: string;
  files: RepoFilePayload[];
}): Promise<{ pushed: boolean; repoUrl?: string; error?: string }> {
  const token = params.githubToken ?? (await lookupLatestGithubTokenForUser(params.ownerEmail));
  if (!token) {
    return { pushed: false };
  }
  const proj = await getProjectByRunId(params.runId).catch(() => undefined);
  try {
    if (proj?.repoUrl) {
      const pushed = await pushFilesToExistingRepoUrl({
        token,
        repoUrl: proj.repoUrl,
        files: params.files,
      });
      await markSnapshotGithubStatus(params.runId, {
        pushedToGithub: true,
        githubRepoUrl: pushed.repoUrl,
      });
      return { pushed: true, repoUrl: pushed.repoUrl };
    }

    const baseName =
      proj?.githubRepoName ||
      proj?.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "") ||
      `next-amber-${params.runId.slice(-4)}`;
    const repoName = `${baseName}-${params.runId.slice(-4)}`;
    const pushed = await createRepoAndPush({
      token,
      repoName,
      description: proj?.prompt.slice(0, 140),
      files: params.files,
      isPrivate: proj?.githubVisibility === "private",
      commitMessage: "chore: auto-push verified code before idle sandbox shutdown",
    });
    await updateProjectByRunId(params.runId, {
      repoUrl: pushed.repoUrl,
      vercelDeployUrl: buildVercelCloneUrl(pushed.repoUrl, repoName, proj?.envKeys ?? []),
      status: "DEPLOYED",
    });
    await markSnapshotGithubStatus(params.runId, {
      pushedToGithub: true,
      githubRepoUrl: pushed.repoUrl,
    });
    return { pushed: true, repoUrl: pushed.repoUrl };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await markSnapshotGithubStatus(params.runId, {
      pushedToGithub: false,
      pushError: msg.slice(0, 300),
    }).catch(() => {});
    return { pushed: false, error: msg };
  }
}

async function loadRunEntryInternal(
  runId: string,
  opts: { loadSecrets: boolean },
): Promise<StoredRun | undefined> {
  let entry = runStore.get(runId);
  if (!entry) {
    const persisted = await loadPersistedRunState(runId);
    if (!persisted) return undefined;
    const encryptedSecrets = opts.loadSecrets ? await loadEncryptedRunSecrets(runId) : undefined;
    const rehydratedSandbox =
      persisted.sandboxState !== "DESTROYED" && persisted.workDir && sandboxProvider.rehydrate
        ? (sandboxProvider.rehydrate(runId, persisted.workDir) ?? undefined)
        : undefined;
    entry = {
      state: persisted,
      sandbox: rehydratedSandbox,
      pendingEnvVars: encryptedSecrets?.envVars,
      pendingDbPassword: encryptedSecrets?.dbPassword,
      pendingFollowUpPrompt: persisted.pendingFollowUpPrompt,
      activeStreams: 0,
    };
    runStore.set(runId, entry);
  } else if (opts.loadSecrets && !entry.pendingEnvVars && !entry.pendingDbPassword) {
    const encryptedSecrets = await loadEncryptedRunSecrets(runId);
    if (encryptedSecrets) {
      entry.pendingEnvVars = encryptedSecrets.envVars;
      entry.pendingDbPassword = encryptedSecrets.dbPassword;
    }
  }
  return entry;
}

async function getOrLoadRun(runId: string, ownerEmail: string): Promise<StoredRun | undefined> {
  const entry = await loadRunEntryInternal(runId, { loadSecrets: true });
  if (!entry) return undefined;
  if (entry.state.ownerEmail && entry.state.ownerEmail !== ownerEmail) {
    return undefined;
  }
  return entry;
}

/**
 * Read-only session lookup across owners for `/api/sessions*` debug inspection.
 * Never loads or attaches encrypted run secrets.
 */
export async function loadRunEntryAnyOwner(runId: string): Promise<StoredRun | undefined> {
  return loadRunEntryInternal(runId, { loadSecrets: false });
}

export function listCachedRuns(): StoredRun[] {
  return Array.from(runStore.values());
}

function broadcastEvent(entry: StoredRun, evt: RunEvent, state: RunState) {
  state.phase = evt.phase;
  entry.state = state;
  void savePersistedRunState(state).catch(() => {});
  void updateProjectByRunId(state.id, { status: state.phase }).catch(() => {});
  const envelope: BusEnvelope = {
    kind: "phase",
    event: evt,
    phase: state.phase,
    previewUrl: state.previewUrl,
  };
  runEventBus.publish(state.id, envelope);
}

function createTokenCoalescer(runId: string) {
  let pending: StreamChunkEvent | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pending) return;
    const toPublish = pending;
    pending = null;
    runEventBus.publish(runId, { kind: "token", chunk: toPublish } satisfies BusEnvelope);
  };

  const push = (chunk: StreamChunkEvent) => {
    if (!chunk.delta) return;
    if (
      pending &&
      pending.phase === chunk.phase &&
      pending.role === chunk.role &&
      pending.channel === chunk.channel
    ) {
      pending.delta += chunk.delta;
      pending.timestamp = chunk.timestamp;
      if (pending.delta.length >= 256) {
        flush();
      }
      return;
    }
    flush();
    pending = { ...chunk };
    timer = setTimeout(flush, 50);
  };

  return { push, flush };
}

function launchRunExecution(
  entry: StoredRun,
  params: {
    prompt: string;
    design?: DesignPreferences;
    envVars?: Record<string, string>;
    assets?: UploadedAsset[];
    supabaseProjectId?: string;
    supabaseProjectName?: string;
    supabaseDbPassword?: string;
    supabaseToken?: string;
    clarificationAnswers?: Record<string, string>;
    confirmDestructive?: boolean;
    requirePlanApproval?: boolean;
    requireDbSetup?: boolean;
    dbSetupCompleted?: boolean;
    siteNameProvided?: boolean;
    planApproved?: boolean;
    interactiveMode?: boolean;
    existingState?: RunState;
  },
) {
  entry.abortController?.abort();
  const ac = new AbortController();
  entry.abortController = ac;
  const runner = new HarnessRunner(new MultiModelRouter(), sandboxProvider);
  const tokens = createTokenCoalescer(entry.state.id);

  void runner
    .run({
      runId: entry.state.id,
      ownerEmail: entry.state.ownerEmail,
      prompt: params.prompt,
      design: params.design,
      envVars: params.envVars,
      assets: params.assets,
      supabaseProjectId: params.supabaseProjectId,
      supabaseProjectName: params.supabaseProjectName,
      supabaseDbPassword: params.supabaseDbPassword,
      supabaseToken: params.supabaseToken,
      clarificationAnswers: params.clarificationAnswers,
      confirmDestructive: params.confirmDestructive,
      requirePlanApproval: params.requirePlanApproval,
      requireDbSetup: params.requireDbSetup,
      dbSetupCompleted: params.dbSetupCompleted,
      siteNameProvided: params.siteNameProvided,
      planApproved: params.planApproved,
      interactiveMode: params.interactiveMode,
      existingState: params.existingState,
      signal: ac.signal,
      onEvent: (evt, state) => {
        tokens.flush();
        broadcastEvent(entry, evt, state);
      },
      onStreamChunk: (chunk) => tokens.push(chunk),
    })
    .then(async ({ state, sandbox, server }) => {
      tokens.flush();
      entry.state = state;
      entry.transitionBusy = false;
      if (sandbox) entry.sandbox = sandbox;
      if (server) entry.server = server;
      if (state.phase === "READY" || state.phase === "FAILED") {
        entry.pendingEnvVars = undefined;
        entry.pendingAssets = undefined;
        entry.pendingSupabaseToken = undefined;
        entry.pendingDbPassword = undefined;
      }
      await savePersistedRunState(state);
      await updateProjectByRunId(state.id, { status: state.phase });
    })
    .catch(() => {
      tokens.flush();
      entry.transitionBusy = false;
    });
}

function launchIterateExecution(
  entry: StoredRun,
  params: {
    followUpPrompt: string;
    clarificationAnswers?: Record<string, string>;
    confirmDestructive?: boolean;
    planApproved?: boolean;
    interactiveMode?: boolean;
    supabaseToken?: string;
  },
) {
  if (!entry.sandbox) {
    entry.transitionBusy = false;
    return;
  }
  entry.abortController?.abort();
  const ac = new AbortController();
  entry.abortController = ac;
  const runner = new HarnessRunner(new MultiModelRouter(), sandboxProvider);
  const tokens = createTokenCoalescer(entry.state.id);

  void runner
    .iterate({
      state: entry.state,
      sandbox: entry.sandbox,
      followUpPrompt: params.followUpPrompt,
      clarificationAnswers: params.clarificationAnswers,
      confirmDestructive: params.confirmDestructive,
      planApproved: params.planApproved,
      interactiveMode: params.interactiveMode ?? true,
      supabaseToken: params.supabaseToken,
      signal: ac.signal,
      onEvent: (evt, state) => {
        tokens.flush();
        broadcastEvent(entry, evt, state);
      },
      onStreamChunk: (chunk) => tokens.push(chunk),
    })
    .then(async ({ state, server }) => {
      tokens.flush();
      entry.state = state;
      entry.transitionBusy = false;
      if (server) entry.server = server;
      if (state.phase === "READY" || state.phase === "FAILED") {
        entry.pendingFollowUpPrompt = undefined;
        entry.pendingEnvVars = undefined;
        entry.pendingDbPassword = undefined;
        entry.pendingAssets = undefined;
        if (state.phase === "READY") {
          state.pendingFollowUpMode = undefined;
          state.pendingFollowUpPrompt = undefined;
        }
      }
      await savePersistedRunState(state);
      await updateProjectByRunId(state.id, { status: state.phase });
    })
    .catch(() => {
      tokens.flush();
      entry.transitionBusy = false;
    });
}

export async function startHarnessRun(params: {
  existingRunId?: string;
  deferExecution?: boolean;
  ownerEmail?: string;
  prompt: string;
  design?: DesignPreferences;
  supabaseProjectId?: string;
  supabaseProjectName?: string;
  supabaseDbPassword?: string;
  supabaseToken?: string;
  envVars?: Record<string, string>;
  assets?: UploadedAsset[];
  confirmDestructive?: boolean;
  requirePlanApproval?: boolean;
  requireDbSetup?: boolean;
  dbSetupCompleted?: boolean;
  siteNameProvided?: boolean;
  interactiveMode?: boolean;
}): Promise<string> {
  const runId = params.existingRunId ?? `run-${crypto.randomUUID().slice(0, 8)}`;
  const cleanEnv = sanitizeEnvVars(params.envVars);
  const dbPass = params.supabaseDbPassword?.trim() || cleanEnv.SUPABASE_DB_PASSWORD;
  delete cleanEnv.SUPABASE_DB_PASSWORD;

  const dbSetupCompleted =
    params.dbSetupCompleted ??
    Boolean(!params.requireDbSetup || params.supabaseProjectId || cleanEnv.DATABASE_URL);

  let entry = runStore.get(runId);
  if (!entry) {
    const initialState: RunState = {
      id: runId,
      traceId: newTraceId(),
      ownerEmail: params.ownerEmail,
      prompt: params.prompt,
      phase: params.requireDbSetup && !dbSetupCompleted ? "AWAITING_DB_SETUP" : "QUEUED",
      sandboxState: "NONE",
      lastActivityAt: Date.now(),
      design: params.design,
      envKeys: Object.keys(cleanEnv),
      assets: (params.assets ?? []).map((a) => `public/assets/${sanitizeAssetFilename(a.filename)}`),
      confirmDestructive: params.confirmDestructive,
      requirePlanApproval: params.requirePlanApproval,
      requireDbSetup: params.requireDbSetup,
      dbSetupCompleted,
      supabaseProjectId: params.supabaseProjectId,
      supabaseProjectName: params.supabaseProjectName,
      checkpoints: [],
      attempts: [],
      conversationTurns: [],
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      creditsUsed: 0,
      startedAt: Date.now(),
      events: [],
    };

    entry = {
      state: initialState,
      pendingEnvVars: cleanEnv,
      pendingAssets: params.assets,
      pendingSupabaseToken: params.supabaseToken,
      pendingDbPassword: dbPass,
      siteNameProvided: params.siteNameProvided,
      activeStreams: 0,
    };
    runStore.set(runId, entry);
    await savePersistedRunState(initialState);
    if (Object.keys(cleanEnv).length > 0 || dbPass) {
      await saveEncryptedRunSecrets(runId, {
        envVars: cleanEnv,
        dbPassword: dbPass,
      });
    }
  }

  if (params.deferExecution) {
    return runId;
  }

  entry.transitionBusy = true;
  launchRunExecution(entry, {
    prompt: params.prompt,
    design: params.design,
    envVars: cleanEnv,
    assets: params.assets,
    supabaseProjectId: params.supabaseProjectId,
    supabaseProjectName: params.supabaseProjectName,
    supabaseDbPassword: dbPass,
    supabaseToken: params.supabaseToken,
    confirmDestructive: params.confirmDestructive,
    requirePlanApproval: params.requirePlanApproval,
    requireDbSetup: params.requireDbSetup,
    dbSetupCompleted,
    siteNameProvided: params.siteNameProvided,
    interactiveMode: params.interactiveMode,
  });

  return runId;
}

export async function cancelAndDestroyRun(runId: string): Promise<void> {
  const entry = runStore.get(runId);
  if (entry) {
    entry.abortController?.abort();
    await entry.server?.stop().catch(() => {});
    await entry.sandbox?.destroy().catch(() => {});
    runStore.delete(runId);
  }
  clearMemoryTracesForRun(runId);
  await deletePersistedRunState(runId).catch(() => {});
}

export async function shutdownAllActiveSandboxes(): Promise<void> {
  for (const entry of runStore.values()) {
    entry.abortController?.abort();
    await entry.server?.stop().catch(() => {});
  }
}

/**
 * Local idle-sandbox reaper (also guarantees snapshot + optional GitHub push before destroy).
 */
async function sweepIdleSandboxes(): Promise<void> {
  const now = Date.now();
  for (const [runId, entry] of runStore.entries()) {
    if (entry.sandbox && entry.sandbox.provider === "local") {
      const idleMs = now - entry.sandbox.lastActivityAt;
      if (idleMs > IDLE_SANDBOX_TTL_MS && !entry.transitionBusy) {
        entry.transitionBusy = true;
        try {
          const snap = await captureSandboxSnapshot(
            runId,
            entry.sandbox,
            entry.state.checkpoints[entry.state.checkpoints.length - 1],
          );
          const files = (await loadSnapshotFiles(runId)) ?? [];
          await pushFilesToUserGithubIfAvailable({
            runId,
            ownerEmail: entry.state.ownerEmail,
            files: files.map((f) => ({ path: f.path, content: f.content, encoding: f.encoding })),
          });
          await entry.server?.stop().catch(() => {});
          await entry.sandbox.destroy().catch(() => {});
          entry.sandbox = undefined;
          entry.server = undefined;
          entry.state.workDir = undefined;
          entry.state.previewUrl = undefined;
          entry.state.sandboxState = "DESTROYED";
          entry.state.events.push({
            id: `${runId}-${entry.state.events.length + 1}`,
            timestamp: new Date().toISOString(),
            phase: entry.state.phase,
            message: `Idle sandbox saved (${snap.fileCount} files) and safely destroyed to reclaim memory.`,
          });
          await savePersistedRunState(entry.state);
        } finally {
          entry.transitionBusy = false;
        }
      }
    }

    // Evict finished entries with no listeners and no live sandbox to prevent memory leaks
    if (
      !entry.sandbox &&
      !entry.server &&
      entry.activeStreams === 0 &&
      now - (entry.state.lastActivityAt ?? entry.state.startedAt) > RUN_CACHE_TTL_MS
    ) {
      runStore.delete(runId);
    }
  }
}

setInterval(() => {
  void sweepIdleSandboxes();
}, 60_000).unref?.();

export const runsRoute = new Hono();

runsRoute.post("/", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  if (isDatabaseConfigured()) {
    const projectCount = await countProjectsForUser(session.googleUser.email);
    if (projectCount >= MAX_PROJECTS_PER_ACCOUNT) {
      return c.json(
        {
          error: `Project limit reached (${MAX_PROJECTS_PER_ACCOUNT} max active projects per account).`,
        },
        403,
      );
    }
  }

  const body = await c.req.json().catch(() => null);
  const parsed = CreateRunSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  const supabaseToken = await getValidSupabaseToken(c);
  const runId = await startHarnessRun({
    ownerEmail: session.googleUser.email,
    prompt: parsed.data.prompt,
    design: parsed.data.design,
    supabaseProjectId: parsed.data.supabaseProjectId,
    supabaseProjectName: parsed.data.supabaseProjectName,
    supabaseDbPassword: parsed.data.supabaseDbPassword,
    supabaseToken,
    envVars: {},
    assets: parsed.data.assets,
    confirmDestructive: parsed.data.confirmDestructive,
    requirePlanApproval: parsed.data.requirePlanApproval ?? true,
    requireDbSetup: parsed.data.requireDbSetup ?? false,
    interactiveMode: parsed.data.interactiveMode ?? true,
  });

  return c.json({ runId, status: "QUEUED" }, 202);
});

/**
 * Callback invoked by remote VPS Firecracker idle reaper BEFORE destroying an idle VM.
 * Guarantees code is persisted in WorkspaceSnapshot and auto-pushed to GitHub if available.
 */
runsRoute.post("/:id/pre-destroy-backup", async (c) => {
  if (!isValidSandboxSecret(c.req.header("X-Sandbox-Secret"))) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = PreDestroyBackupSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  const persisted = await loadPersistedRunState(id);
  if (!persisted) {
    return c.json({ error: "Run not found" }, 404);
  }

  // Persist snapshot bundle in Postgres via virtual sandbox adapter or direct upsert
  const files = parsed.data.files;
  const manifest = files.map((f) => f.path);
  const { gzipSync } = await import("node:zlib");
  const compressed = gzipSync(Buffer.from(JSON.stringify({ files }), "utf8"));
  if (isDatabaseConfigured()) {
    await getPrisma().workspaceSnapshot.upsert({
      where: { runId: id },
      create: {
        runId: id,
        commitHash: parsed.data.commitHash ?? null,
        fileCount: files.length,
        bundleBytes: compressed.byteLength,
        bundleBase64: compressed.toString("base64"),
        manifest,
      },
      update: {
        commitHash: parsed.data.commitHash ?? null,
        fileCount: files.length,
        bundleBytes: compressed.byteLength,
        bundleBase64: compressed.toString("base64"),
        manifest,
      },
    });
  }

  const pushRes = await pushFilesToUserGithubIfAvailable({
    runId: id,
    ownerEmail: persisted.ownerEmail,
    files: files.map((f) => ({ path: f.path, content: f.content, encoding: f.encoding })),
  });

  const entry = runStore.get(id);
  if (entry) {
    entry.sandbox = undefined;
    entry.server = undefined;
    entry.state.workDir = undefined;
    entry.state.previewUrl = undefined;
    entry.state.sandboxState = "DESTROYED";
    broadcastEvent(
      entry,
      {
        id: `${id}-${entry.state.events.length + 1}`,
        timestamp: new Date().toISOString(),
        phase: entry.state.phase,
        message: pushRes.pushed
          ? `Idle Firecracker VM backed up (${files.length} files) and pushed to ${pushRes.repoUrl} before destruction.`
          : `Idle Firecracker VM snapshot saved (${files.length} files) before destruction.`,
      },
      entry.state,
    );
  } else {
    persisted.sandboxState = "DESTROYED";
    persisted.workDir = undefined;
    persisted.previewUrl = undefined;
    await savePersistedRunState(persisted);
  }

  return c.json({ ok: true, pushedToGithub: pushRes.pushed, repoUrl: pushRes.repoUrl });
});

runsRoute.post("/:id/db-config", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }
  if (entry.transitionBusy) {
    return c.json({ error: "Run transition already in progress" }, 409);
  }
  if (entry.state.phase !== "AWAITING_DB_SETUP") {
    return c.json({ error: "Run is not awaiting database setup" }, 400);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = DbConfigSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  const submittedDbPass = parsed.data.dbPassword?.trim();

  const prevSecrets = await loadEncryptedRunSecrets(id);
  const mergedEnv: Record<string, string> = {
    ...(prevSecrets?.envVars ?? entry.pendingEnvVars ?? {}),
  };

  let finalDbPass: string | undefined =
    submittedDbPass || prevSecrets?.dbPassword || entry.pendingDbPassword;

  const supabaseToken = await getValidSupabaseToken(c);

  if (parsed.data.mode === "none") {
    finalDbPass = undefined;
    delete mergedEnv.DATABASE_URL;
    delete mergedEnv.DIRECT_URL;
    entry.state.supabaseProjectId = undefined;
    entry.state.supabaseProjectName = undefined;
    entry.state.requireDbSetup = false;
  } else if (parsed.data.mode === "custom" || parsed.data.customDatabaseUrl?.trim()) {
    const dbUrl = parsed.data.customDatabaseUrl?.trim();
    if (!dbUrl) {
      return c.json({ error: "Enter a PostgreSQL DATABASE_URL connection string." }, 400);
    }
    try {
      await assertSafeExternalPostgresUrl(dbUrl);
      await verifyPostgresConnection(dbUrl);
      if (parsed.data.customDirectUrl?.trim()) {
        await assertSafeExternalPostgresUrl(parsed.data.customDirectUrl.trim());
      }
    } catch (err) {
      return c.json(
        {
          error: `Database connection failed: ${redactConnectionSecrets(
            err instanceof Error ? err.message : String(err),
          )}`,
        },
        400,
      );
    }
    mergedEnv.DATABASE_URL = dbUrl;
    mergedEnv.DIRECT_URL = parsed.data.customDirectUrl?.trim() || dbUrl;
    if (parsed.data.supabaseProjectId) {
      entry.state.supabaseProjectId = parsed.data.supabaseProjectId;
      entry.state.supabaseProjectName = parsed.data.supabaseProjectName;
    }
  } else {
    const projectId = parsed.data.supabaseProjectId?.trim() || entry.state.supabaseProjectId;
    if (!projectId) {
      return c.json(
        { error: "Select or create a Supabase project, paste a custom Postgres URL, or choose Skip DB." },
        400,
      );
    }
    if (!finalDbPass && !mergedEnv.DATABASE_URL) {
      return c.json(
        { error: "Enter your Supabase database password to verify direct Prisma Postgres access." },
        400,
      );
    }
    if (supabaseToken && finalDbPass) {
      try {
        const proj = await getSupabaseProject(supabaseToken, projectId).catch(() => null);
        if (proj?.status === "ACTIVE_HEALTHY" || parsed.data.mode === "existing") {
          const { DATABASE_URL } = await buildSupabasePostgresUrls({
            token: supabaseToken,
            projectRef: projectId,
            dbPassword: finalDbPass,
            region: proj?.region,
          });
          await verifyPostgresConnection(DATABASE_URL);
        }
      } catch (err) {
        return c.json(
          {
            error: `Supabase Postgres authentication failed: ${redactConnectionSecrets(
              err instanceof Error ? err.message : String(err),
            )}`,
          },
          400,
        );
      }
    }
    entry.state.supabaseProjectId = projectId;
    if (parsed.data.supabaseProjectName) {
      entry.state.supabaseProjectName = parsed.data.supabaseProjectName;
    }
  }

  entry.transitionBusy = true;
  entry.state.phase = "QUEUED";

  await saveEncryptedRunSecrets(id, {
    envVars: mergedEnv,
    dbPassword: finalDbPass,
  });

  entry.pendingEnvVars = mergedEnv;
  entry.pendingDbPassword = finalDbPass;
  entry.state.envKeys = Object.keys(mergedEnv);
  entry.state.dbSetupCompleted = true;
  await savePersistedRunState(entry.state);
  await updateProjectByRunId(id, {
    envKeys: entry.state.envKeys,
    supabaseProjectId: entry.state.supabaseProjectId,
    supabaseProjectName: entry.state.supabaseProjectName,
    status: "QUEUED",
  });

  launchRunExecution(entry, {
    prompt: entry.state.prompt,
    design: entry.state.design,
    envVars: mergedEnv,
    assets: entry.pendingAssets,
    supabaseProjectId: entry.state.supabaseProjectId,
    supabaseProjectName: entry.state.supabaseProjectName,
    supabaseDbPassword: finalDbPass,
    supabaseToken: supabaseToken ?? entry.pendingSupabaseToken,
    confirmDestructive: entry.state.confirmDestructive,
    requirePlanApproval: entry.state.requirePlanApproval,
    requireDbSetup: false,
    dbSetupCompleted: true,
    siteNameProvided: entry.siteNameProvided,
    interactiveMode: true,
    existingState: entry.state,
  });

  return c.json({ ok: true, status: "DB_CONFIGURED" });
});

runsRoute.get("/:id", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const entry = await getOrLoadRun(c.req.param("id"), session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }

  if (entry.state.phase === "READY" && entry.sandbox && !entry.server) {
    if (!entry.startingServerPromise) {
      entry.startingServerPromise = (async () => {
        try {
          const alive = entry.state.previewUrl
            ? await fetch(`${entry.state.previewUrl}/api/health`).then((r) => r.ok).catch(() => false)
            : false;
          if (!alive && entry.sandbox) {
            entry.server = await entry.sandbox.startServer();
            entry.state.previewUrl = entry.server.previewUrl;
            await savePersistedRunState(entry.state);
          }
        } catch {
          // Preview unavailable
        } finally {
          entry.startingServerPromise = undefined;
        }
      })();
    }
    await entry.startingServerPromise;
  }

  const snapshotMeta = await loadSnapshotMetadata(entry.state.id).catch(() => undefined);
  return c.json({
    ...entry.state,
    snapshot: snapshotMeta,
  });
});

runsRoute.post("/:id/cancel", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const entry = await getOrLoadRun(c.req.param("id"), session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }
  entry.abortController?.abort();
  entry.transitionBusy = false;
  await entry.server?.stop().catch(() => {});
  entry.state.phase = "FAILED";
  entry.state.error = "Cancelled by user.";
  entry.state.finishedAt = Date.now();
  broadcastEvent(
    entry,
    {
      id: `${entry.state.id}-${entry.state.events.length + 1}`,
      timestamp: new Date().toISOString(),
      phase: "FAILED",
      message: entry.state.error,
    },
    entry.state,
  );
  return c.json({ ok: true });
});

runsRoute.post("/:id/confirm", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const entry = await getOrLoadRun(c.req.param("id"), session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }
  if (entry.transitionBusy) {
    return c.json({ error: "Run transition already in progress" }, 409);
  }
  if (entry.state.phase !== "AWAITING_CONFIRMATION" || !entry.state.pendingConfirmation) {
    return c.json({ error: "Run is not awaiting destructive confirmation" }, 400);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = ConfirmSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  if (!parsed.data.confirmed) {
    entry.state.phase = "FAILED";
    entry.state.pendingConfirmation = undefined;
    entry.state.pendingFollowUpMode = undefined;
    entry.state.pendingFollowUpPrompt = undefined;
    entry.state.error = "Destructive operation cancelled by user.";
    entry.state.finishedAt = Date.now();
    broadcastEvent(
      entry,
      {
        id: `${entry.state.id}-${entry.state.events.length + 1}`,
        timestamp: new Date().toISOString(),
        phase: "FAILED",
        message: entry.state.error,
      },
      entry.state,
    );
    return c.json({ ok: true, state: entry.state });
  }

  const required = entry.state.pendingConfirmation.requiredPhrase;
  if ((parsed.data.confirmationPhrase ?? "").trim() !== required) {
    return c.json(
      { error: `Confirmation phrase mismatch. Type "${required}" exactly to proceed.` },
      400,
    );
  }

  entry.transitionBusy = true;
  entry.state.confirmDestructive = true;
  entry.state.pendingConfirmation = undefined;
  entry.state.phase = "PLAN";
  await savePersistedRunState(entry.state);

  const supabaseToken = await getValidSupabaseToken(c);
  const followUp = entry.state.pendingFollowUpPrompt || entry.pendingFollowUpPrompt;
  if (followUp && entry.sandbox) {
    launchIterateExecution(entry, {
      followUpPrompt: followUp,
      clarificationAnswers: entry.state.clarificationAnswers,
      confirmDestructive: true,
      planApproved: entry.state.planApproved,
      interactiveMode: true,
      supabaseToken,
    });
    return c.json({ ok: true, status: "RESUMED_ITERATE" });
  }

  const secrets = await loadEncryptedRunSecrets(entry.state.id);
  launchRunExecution(entry, {
    prompt: entry.state.prompt,
    design: entry.state.design,
    envVars: secrets?.envVars ?? entry.pendingEnvVars,
    assets: entry.pendingAssets,
    supabaseProjectId: entry.state.supabaseProjectId,
    supabaseProjectName: entry.state.supabaseProjectName,
    supabaseDbPassword: secrets?.dbPassword ?? entry.pendingDbPassword,
    supabaseToken: supabaseToken ?? entry.pendingSupabaseToken,
    clarificationAnswers: entry.state.clarificationAnswers,
    confirmDestructive: true,
    requirePlanApproval: entry.state.requirePlanApproval,
    requireDbSetup: false,
    dbSetupCompleted: entry.state.dbSetupCompleted ?? true,
    siteNameProvided: entry.siteNameProvided,
    planApproved: entry.state.planApproved,
    interactiveMode: true,
    existingState: entry.state,
  });

  return c.json({ ok: true, status: "RESUMED" });
});

runsRoute.post("/:id/resume", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }
  if (entry.transitionBusy) {
    return c.json({ error: "Run transition already in progress" }, 409);
  }
  if (entry.state.phase !== "AWAITING_CLARIFICATION") {
    return c.json({ error: "Run is not awaiting clarification" }, 400);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = ResumeClarifySchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  let extraEnv: Record<string, string> = {};
  try {
    extraEnv = sanitizeEnvVars(parsed.data.envVars);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Invalid envVars" }, 400);
  }

  const submittedDbPass = extraEnv.SUPABASE_DB_PASSWORD?.trim();
  delete extraEnv.SUPABASE_DB_PASSWORD;
  if (Object.keys(extraEnv).length > 0) {
    return c.json(
      {
        error: `Integration environment variables (${Object.keys(extraEnv).join(", ")}) must be provided during plan review after the AI declares typed envSpecs.`,
      },
      400,
    );
  }

  const existingSecrets = await loadEncryptedRunSecrets(id);
  const mergedEnv: Record<string, string> = {
    ...(existingSecrets?.envVars ?? entry.pendingEnvVars ?? {}),
  };
  const mergedDbPass =
    submittedDbPass || existingSecrets?.dbPassword || entry.pendingDbPassword;

  // Validate and sanitize uploaded assets before writing
  const sanitizedAssets: UploadedAsset[] = [];
  for (const a of parsed.data.assets ?? []) {
    try {
      sanitizedAssets.push({ ...a, filename: sanitizeAssetFilename(a.filename) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Invalid asset" }, 400);
    }
  }

  entry.transitionBusy = true;
  entry.state.phase = "PLAN";

  if (Object.keys(mergedEnv).length > 0 || mergedDbPass) {
    await saveEncryptedRunSecrets(id, {
      envVars: mergedEnv,
      dbPassword: mergedDbPass,
    });
  }

  const sanitizedAnswers: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.data.answers)) {
    if (k !== "supabase_db_password") {
      sanitizedAnswers[k] = v;
    }
  }

  const cleanSiteName = parsed.data.siteName?.trim() || sanitizedAnswers.site_name?.trim();
  if (cleanSiteName) {
    sanitizedAnswers.site_name = cleanSiteName;
    entry.siteNameProvided = true;
    if (entry.state.appSpec) {
      entry.state.appSpec.appName = cleanSiteName;
    }
  }

  entry.pendingEnvVars = mergedEnv;
  entry.pendingDbPassword = mergedDbPass;
  entry.state.envKeys = Object.keys(mergedEnv);
  entry.state.clarificationAnswers = {
    ...(entry.state.clarificationAnswers ?? {}),
    ...sanitizedAnswers,
  };
  entry.state.clarifyingQuestions = undefined;

  if (parsed.data.design) {
    entry.state.design = { ...(entry.state.design ?? {}), ...parsed.data.design };
  }

  if (sanitizedAssets.length > 0) {
    const byName = new Map<string, UploadedAsset>();
    for (const a of entry.pendingAssets ?? []) byName.set(a.filename, a);
    for (const a of sanitizedAssets) byName.set(a.filename, a);
    entry.pendingAssets = Array.from(byName.values());

    const assetPaths = new Set(entry.state.assets);
    for (const a of sanitizedAssets) {
      const targetPath = `public/assets/${a.filename}`;
      assetPaths.add(targetPath);
      if (entry.sandbox) {
        await entry.sandbox.writeFileBuffer(targetPath, Buffer.from(a.base64, "base64"));
      }
    }
    entry.state.assets = Array.from(assetPaths);
  }

  await savePersistedRunState(entry.state);
  await updateProjectByRunId(id, {
    name: cleanSiteName || undefined,
    design: entry.state.design,
    envKeys: entry.state.envKeys,
    assets: entry.state.assets,
    status: "PLAN",
  });

  const supabaseToken = await getValidSupabaseToken(c);

  if (entry.state.pendingFollowUpMode && entry.state.pendingFollowUpPrompt && entry.sandbox) {
    launchIterateExecution(entry, {
      followUpPrompt: entry.state.pendingFollowUpPrompt,
      clarificationAnswers: sanitizedAnswers,
      confirmDestructive: entry.state.confirmDestructive,
      planApproved: entry.state.planApproved,
      interactiveMode: true,
      supabaseToken,
    });
    return c.json({ ok: true, status: "RESUMED_ITERATE" });
  }

  launchRunExecution(entry, {
    prompt: entry.state.prompt,
    design: entry.state.design,
    envVars: mergedEnv,
    assets: entry.pendingAssets,
    supabaseProjectId: entry.state.supabaseProjectId,
    supabaseProjectName: entry.state.supabaseProjectName,
    supabaseDbPassword: mergedDbPass,
    supabaseToken: supabaseToken ?? entry.pendingSupabaseToken,
    clarificationAnswers: sanitizedAnswers,
    confirmDestructive: entry.state.confirmDestructive,
    requirePlanApproval: entry.state.requirePlanApproval,
    requireDbSetup: false,
    dbSetupCompleted: entry.state.dbSetupCompleted ?? true,
    siteNameProvided: entry.siteNameProvided || Boolean(cleanSiteName),
    planApproved: entry.state.planApproved,
    interactiveMode: true,
    existingState: entry.state,
  });

  return c.json({ ok: true, status: "RESUMED" });
});

/**
 * Validates submitted typed `envVars` against server-stored `appSpec.envSpecs`,
 * preserves declared `envSpecs` against client tampering, persists encrypted
 * secrets + `envKeys`, and syncs `.env.local` into a live sandbox if present.
 */
export async function applyApprovedPlanSubmission(params: {
  runId: string;
  entry: StoredRun;
  appSpec?: AppSpec;
  envVars?: Record<string, string>;
}): Promise<
  | { ok: true; mergedEnv: Record<string, string>; dbPassword?: string }
  | { ok: false; error: string }
> {
  const { runId, entry } = params;
  const serverEnvSpecs = entry.state.appSpec?.envSpecs ?? [];
  const existingSecrets = await loadEncryptedRunSecrets(runId);
  const existingEnv = existingSecrets?.envVars ?? entry.pendingEnvVars ?? {};
  const existingKeys = new Set([
    ...entry.state.envKeys,
    ...Object.keys(existingEnv),
  ]);

  let validatedPlanEnv: Record<string, string> = {};
  try {
    validatedPlanEnv = validateEnvVarsAgainstSpecs(
      params.envVars,
      serverEnvSpecs,
      existingKeys,
    );
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid environment variables",
    };
  }

  const mergedEnv: Record<string, string> = {
    ...existingEnv,
    ...validatedPlanEnv,
  };
  const dbPassword = existingSecrets?.dbPassword ?? entry.pendingDbPassword;

  if (params.appSpec) {
    entry.state.appSpec = {
      ...params.appSpec,
      envSpecs: serverEnvSpecs,
    };
  }
  if (Object.keys(validatedPlanEnv).length > 0) {
    await saveEncryptedRunSecrets(runId, {
      envVars: mergedEnv,
      dbPassword,
    });
    entry.pendingEnvVars = mergedEnv;
    entry.state.envKeys = Array.from(
      new Set([...entry.state.envKeys, ...Object.keys(mergedEnv)]),
    );
    if (isDatabaseConfigured()) {
      await updateProjectByRunId(runId, { envKeys: entry.state.envKeys });
    }
    if (entry.sandbox) {
      await entry.sandbox.writeEnvFiles(mergedEnv);
    }
  }

  entry.state.planApproved = true;
  entry.state.phase = "PROVISION_DB";
  await savePersistedRunState(entry.state);

  return { ok: true, mergedEnv, dbPassword };
}

runsRoute.post("/:id/approve-plan", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }
  if (entry.transitionBusy) {
    return c.json({ error: "Run transition already in progress" }, 409);
  }
  if (entry.state.phase !== "AWAITING_PLAN_APPROVAL") {
    return c.json({ error: "Run is not awaiting plan approval" }, 400);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = ApprovePlanSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  if (!parsed.data.approved) {
    entry.state.phase = "FAILED";
    entry.state.error = "Build cancelled by user during plan review.";
    entry.state.finishedAt = Date.now();
    entry.state.pendingFollowUpMode = undefined;
    entry.state.pendingFollowUpPrompt = undefined;
    broadcastEvent(
      entry,
      {
        id: `${id}-${entry.state.events.length + 1}`,
        timestamp: new Date().toISOString(),
        phase: "FAILED",
        message: entry.state.error,
      },
      entry.state,
    );
    return c.json({ ok: true, state: entry.state });
  }

  const applied = await applyApprovedPlanSubmission({
    runId: id,
    entry,
    appSpec: parsed.data.appSpec,
    envVars: parsed.data.envVars,
  });
  if (!applied.ok) {
    return c.json({ error: applied.error }, 400);
  }

  entry.transitionBusy = true;
  const supabaseToken = await getValidSupabaseToken(c);

  if (entry.state.pendingFollowUpMode && entry.state.pendingFollowUpPrompt && entry.sandbox) {
    launchIterateExecution(entry, {
      followUpPrompt: entry.state.pendingFollowUpPrompt,
      clarificationAnswers: entry.state.clarificationAnswers,
      confirmDestructive: entry.state.confirmDestructive,
      planApproved: true,
      interactiveMode: true,
      supabaseToken,
    });
    return c.json({ ok: true, status: "PLAN_APPROVED" });
  }

  launchRunExecution(entry, {
    prompt: entry.state.prompt,
    design: entry.state.design,
    envVars: applied.mergedEnv,
    assets: entry.pendingAssets,
    supabaseProjectId: entry.state.supabaseProjectId,
    supabaseProjectName: entry.state.supabaseProjectName,
    supabaseDbPassword: applied.dbPassword,
    supabaseToken: supabaseToken ?? entry.pendingSupabaseToken,
    clarificationAnswers: entry.state.clarificationAnswers,
    confirmDestructive: entry.state.confirmDestructive,
    requirePlanApproval: entry.state.requirePlanApproval,
    requireDbSetup: false,
    dbSetupCompleted: entry.state.dbSetupCompleted ?? true,
    siteNameProvided: entry.siteNameProvided,
    planApproved: true,
    interactiveMode: true,
    existingState: entry.state,
  });

  return c.json({ ok: true, status: "PLAN_APPROVED" });
});

runsRoute.post("/:id/replan", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const entry = await getOrLoadRun(c.req.param("id"), session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }
  if (entry.transitionBusy) {
    return c.json({ error: "Run transition already in progress" }, 409);
  }
  if (entry.state.phase !== "AWAITING_PLAN_APPROVAL") {
    return c.json({ error: "Run is not awaiting plan approval" }, 400);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = ReplanSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  entry.transitionBusy = true;
  entry.state.phase = "PLAN";
  await savePersistedRunState(entry.state);

  const ac = new AbortController();
  entry.abortController = ac;
  const runner = new HarnessRunner(new MultiModelRouter(), sandboxProvider);
  const tokens = createTokenCoalescer(entry.state.id);
  void runner
    .replan({
      state: entry.state,
      feedback: parsed.data.feedback,
      sandbox: entry.sandbox,
      signal: ac.signal,
      onEvent: (evt, state) => {
        tokens.flush();
        broadcastEvent(entry, evt, state);
      },
      onStreamChunk: (chunk) => tokens.push(chunk),
    })
    .then(async (state) => {
      tokens.flush();
      entry.state = state;
      entry.transitionBusy = false;
      await savePersistedRunState(state);
      await updateProjectByRunId(state.id, { status: state.phase });
    })
    .catch(() => {
      tokens.flush();
      entry.transitionBusy = false;
    });

  return c.json({ ok: true, status: "REPLANNING" }, 202);
});

runsRoute.post("/:id/iterate", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }
  if (entry.transitionBusy) {
    return c.json({ error: "Run transition already in progress" }, 409);
  }
  if (entry.state.phase !== "READY" && entry.state.phase !== "FAILED") {
    return c.json(
      { error: "Finish the current review or build step before submitting another change." },
      400,
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = IterateSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  // Lazy rehydration if idle Firecracker/local sandbox was previously destroyed after snapshot
  if (!entry.sandbox) {
    const snapFiles = await loadSnapshotFiles(id).catch(() => undefined);
    if (!snapFiles || snapFiles.length === 0) {
      return c.json({ error: "Sandbox and snapshot not available for iteration" }, 404);
    }
    const secrets = await loadEncryptedRunSecrets(id);
    const booted = await sandboxProvider.boot(id, secrets?.envVars ?? entry.pendingEnvVars ?? {});
    await restoreSnapshotToSandbox(id, booted);
    entry.sandbox = booted;
    entry.state.workDir = booted.workDir;
    entry.state.sandboxState = "RUNNING";
  }

  entry.transitionBusy = true;
  await entry.server?.stop().catch(() => {});
  entry.server = undefined;
  entry.pendingFollowUpPrompt = parsed.data.prompt;
  entry.state.pendingFollowUpPrompt = parsed.data.prompt;
  entry.state.pendingFollowUpMode = true;
  entry.state.planApproved = false;
  entry.state.clarificationAnswers = undefined;
  entry.state.clarifyingQuestions = undefined;
  entry.state.phase = "PREFLIGHT";
  await savePersistedRunState(entry.state);

  const supabaseToken = await getValidSupabaseToken(c);

  launchIterateExecution(entry, {
    followUpPrompt: parsed.data.prompt,
    confirmDestructive: parsed.data.confirmDestructive,
    interactiveMode: true,
    supabaseToken,
  });

  return c.json({ ok: true, status: "ITERATING" }, 202);
});

runsRoute.post("/:id/migrate", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const entry = await getOrLoadRun(c.req.param("id"), session.googleUser.email);
  if (!entry?.sandbox) {
    return c.json({ error: "Sandbox not available" }, 404);
  }

  const body = (await c.req.json().catch(() => ({}))) as { allowDestructive?: boolean };
  const allowDestructive = Boolean(body.allowDestructive);

  const files = await entry.sandbox.listFiles();
  const hasPrismaSchema = files.includes("prisma/schema.prisma");
  const sql = await entry.sandbox.readFile("supabase/migrations/001_init.sql").catch(() => "");

  if (!hasPrismaSchema && !sql.trim()) {
    return c.json({ error: "No prisma/schema.prisma or SQL migration found in sandbox" }, 404);
  }

  const supabaseToken = await getValidSupabaseToken(c);

  try {
    if (hasPrismaSchema) {
      const pushArgv = allowDestructive
        ? ["npx", "prisma", "db", "push", "--accept-data-loss"]
        : ["npx", "prisma", "db", "push"];
      const pushRes = await entry.sandbox.execArgv(pushArgv, { timeoutMs: 60_000 });
      if (pushRes.exitCode !== 0) {
        throw new Error(
          redactConnectionSecrets(`${pushRes.stdout}\n${pushRes.stderr}`.trim()),
        );
      }
    }

    if (sql.trim() && supabaseToken && entry.state.supabaseProjectId) {
      await runSupabaseSql(supabaseToken, entry.state.supabaseProjectId, sql, {
        allowDestructive,
      });
    }

    entry.state.migrationApplied = true;
    entry.state.migrationError = undefined;
    await savePersistedRunState(entry.state);
    return c.json({ ok: true });
  } catch (err) {
    const message = redactConnectionSecrets(
      err instanceof Error ? err.message : String(err),
    );
    entry.state.migrationApplied = false;
    entry.state.migrationError = message;
    await savePersistedRunState(entry.state);
    return c.json({ error: message }, 400);
  }
});

runsRoute.get("/:id/stream", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const runId = c.req.param("id");
  const entry = await getOrLoadRun(runId, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }

  return streamSSE(c, async (stream) => {
    for (let i = 0; i < entry.state.events.length; i++) {
      const evt = entry.state.events[i]!;
      await stream.writeSSE({
        id: evt.id ?? `${entry.state.id}-${i + 1}`,
        event: evt.phase,
        data: JSON.stringify(evt),
      });
    }

    if (entry.state.phase === "READY" || entry.state.phase === "FAILED") {
      await stream.writeSSE({
        event: "DONE",
        data: JSON.stringify({
          phase: entry.state.phase,
          previewUrl: entry.state.previewUrl,
        }),
      });
      return;
    }

    entry.activeStreams += 1;
    await new Promise<void>((resolve) => {
      let settled = false;
      let unsubscribe: (() => void) | undefined;

      const cleanup = () => {
        if (settled) return;
        settled = true;
        unsubscribe?.();
        entry.activeStreams = Math.max(0, entry.activeStreams - 1);
        resolve();
      };

      unsubscribe = runEventBus.subscribe(runId, (rawPayload) => {
        void (async () => {
          try {
            const msg = JSON.parse(rawPayload) as BusEnvelope;
            if (msg.kind === "token") {
              await stream.writeSSE({
                event: "TOKEN",
                data: JSON.stringify(msg.chunk),
              });
              return;
            }
            if (msg.kind === "phase") {
              await stream.writeSSE({
                id: msg.event.id ?? `${runId}-${Date.now()}`,
                event: msg.event.phase,
                data: JSON.stringify(msg.event),
              });
              if (msg.phase === "READY" || msg.phase === "FAILED") {
                await stream.writeSSE({
                  event: "DONE",
                  data: JSON.stringify({
                    phase: msg.phase,
                    previewUrl: msg.previewUrl,
                  }),
                });
                cleanup();
              }
            }
          } catch {
            cleanup();
          }
        })();
      });

      stream.onAbort(cleanup);
    });
  });
});

runsRoute.get("/:id/checkpoints", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }

  if (entry.sandbox) {
    const checkpoints = await entry.sandbox.gitCheckpoints();
    const currentHash =
      checkpoints[checkpoints.length - 1]?.hash ??
      entry.state.checkpoints[entry.state.checkpoints.length - 1];
    return c.json({
      checkpoints,
      currentHash,
      sandboxState: entry.state.sandboxState ?? "RUNNING",
    });
  }

  const snapMeta = await loadSnapshotMetadata(id).catch(() => undefined);
  const checkpoints = entry.state.checkpoints.map((hash, i) => ({
    hash,
    shortHash: hash.slice(0, 7),
    message: i === 0 ? "chk-0: configured template" : `Checkpoint ${i}`,
    timestamp:
      snapMeta?.updatedAt ?? new Date(entry.state.lastActivityAt ?? entry.state.startedAt).toISOString(),
  }));
  return c.json({
    checkpoints,
    currentHash: snapMeta?.commitHash ?? entry.state.checkpoints[entry.state.checkpoints.length - 1],
    sandboxState: entry.state.sandboxState ?? "DESTROYED",
  });
});

runsRoute.get("/:id/diff", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }

  const fromHash = c.req.query("from");
  const toHash = c.req.query("to");
  if ((fromHash && !SAFE_GIT_HASH_RE.test(fromHash)) || (toHash && !SAFE_GIT_HASH_RE.test(toHash))) {
    return c.json({ error: "Invalid git commit hash" }, 400);
  }

  if (entry.sandbox) {
    const diff = await entry.sandbox.gitDiff(fromHash, toHash);
    return c.json({ ...diff, source: "sandbox" });
  }

  const snapMeta = await loadSnapshotMetadata(id).catch(() => undefined);
  if (!snapMeta) {
    return c.json({ error: "No active sandbox or snapshot diff available" }, 404);
  }
  return c.json({
    fromHash: fromHash ?? "",
    toHash: snapMeta.commitHash ?? "snapshot",
    files: [],
    rawPatch: "",
    source: "snapshot",
    note: "Sandbox was hibernated to snapshot after saving files; send a follow-up prompt to rehydrate a live workspace for git diff history.",
  });
});

runsRoute.post("/:id/rollback", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }
  if (entry.transitionBusy) {
    return c.json({ error: "Run transition already in progress" }, 409);
  }
  if (!entry.sandbox) {
    return c.json(
      { error: "Sandbox is hibernated or unavailable; rollback requires an active workspace." },
      400,
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = RollbackSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  const targetHash = parsed.data.commitHash;
  entry.transitionBusy = true;
  const startedAtMs = Date.now();

  try {
    await entry.server?.stop().catch(() => {});
    entry.server = undefined;

    await entry.sandbox.gitRollback(targetHash);
    const files = await entry.sandbox.listFiles();
    if (files.includes("prisma/schema.prisma")) {
      await entry.sandbox.execArgv(["npx", "prisma", "generate"], { timeoutMs: 60_000 });
    }
    const buildRes = await entry.sandbox.execArgv(["npm", "run", "build"], { timeoutMs: 120_000 });

    if (buildRes.exitCode !== 0) {
      const errMsg = redactConnectionSecrets(`${buildRes.stdout}\n${buildRes.stderr}`.trim()).slice(0, 500);
      entry.state.error = `Rolled back to ${targetHash.slice(0, 7)}, but build failed: ${errMsg}`;
      entry.state.phase = "FAILED";
      entry.state.previewUrl = undefined;
      await captureSandboxSnapshot(id, entry.sandbox, targetHash).catch(() => {});
      await recordTraceSpan({
        runId: id,
        ownerEmail: entry.state.ownerEmail,
        traceId: entry.state.traceId ?? id,
        kind: "ROLLBACK",
        name: `manual-rollback:${targetHash.slice(0, 7)}`,
        phase: "REPAIR",
        status: "ERROR",
        durationMs: Date.now() - startedAtMs,
        startedAtMs,
        error: errMsg,
        attributes: { targetHash },
      });
      broadcastEvent(
        entry,
        {
          id: `${id}-${entry.state.events.length + 1}`,
          timestamp: new Date().toISOString(),
          phase: "FAILED",
          message: entry.state.error,
        },
        entry.state,
      );
      return c.json({ ok: true, commitHash: targetHash, rebuilt: false, error: errMsg });
    }

    entry.server = await entry.sandbox.startServer();
    entry.state.previewUrl = entry.server.previewUrl;
    entry.state.error = undefined;
    entry.state.phase = "READY";
    entry.state.finishedAt = Date.now();

    const snap = await captureSandboxSnapshot(id, entry.sandbox, targetHash).catch(() => undefined);
    await recordTraceSpan({
      runId: id,
      ownerEmail: entry.state.ownerEmail,
      traceId: entry.state.traceId ?? id,
      kind: "ROLLBACK",
      name: `manual-rollback:${targetHash.slice(0, 7)}`,
      phase: "READY",
      status: "OK",
      durationMs: Date.now() - startedAtMs,
      startedAtMs,
      attributes: { targetHash },
    });
    logStructured("info", "run.rollback", { runId: id, targetHash });
    broadcastEvent(
      entry,
      {
        id: `${id}-${entry.state.events.length + 1}`,
        timestamp: new Date().toISOString(),
        phase: "READY",
        message: `Rolled back workspace to checkpoint ${targetHash.slice(0, 7)} and restarted preview.`,
      },
      entry.state,
    );

    return c.json({
      ok: true,
      commitHash: targetHash,
      rebuilt: true,
      previewUrl: entry.state.previewUrl,
      snapshot: snap,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Rollback failed";
    await recordTraceSpan({
      runId: id,
      ownerEmail: entry.state.ownerEmail,
      traceId: entry.state.traceId ?? id,
      kind: "ROLLBACK",
      name: `manual-rollback:${targetHash.slice(0, 7)}`,
      status: "ERROR",
      durationMs: Date.now() - startedAtMs,
      startedAtMs,
      error: message,
      attributes: { targetHash },
    });
    return c.json({ error: message }, 400);
  } finally {
    entry.transitionBusy = false;
    await savePersistedRunState(entry.state).catch(() => {});
  }
});

runsRoute.get("/:id/traces", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }

  const allSpans = await listTraceSpans(id);
  const spans = stripHeavyTracePayloads(allSpans);
  const summary = summarizeRunTraces(spans);
  let usageEvents: Array<{
    id: string;
    kind: string;
    provider?: string;
    model?: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    credits: number;
    createdAt: string;
  }> = [];

  if (isDatabaseConfigured()) {
    try {
      const rows = await getPrisma().usageEvent.findMany({
        where: { runRefId: id },
        orderBy: { createdAt: "desc" },
        take: 50,
      });
      usageEvents = rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        provider: r.provider ?? undefined,
        model: r.model ?? undefined,
        promptTokens: r.promptTokens,
        completionTokens: r.completionTokens,
        totalTokens: r.totalTokens,
        credits: Math.round(r.credits * 1000) / 1000,
        createdAt: r.createdAt.toISOString(),
      }));
    } catch {
      usageEvents = [];
    }
  }

  return c.json({
    traceId: entry.state.traceId ?? summary.traceId,
    summary,
    spans,
    usageEvents,
    conversationTurns: entry.state.conversationTurns ?? [],
  });
});

runsRoute.get("/:id/files", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }
  if (entry.sandbox) {
    const files = await entry.sandbox.listFiles();
    return c.json({ files, source: "sandbox" });
  }
  const snapMeta = await loadSnapshotMetadata(id);
  if (snapMeta) {
    return c.json({ files: snapMeta.manifest, source: "snapshot" });
  }
  return c.json({ error: "Sandbox not available" }, 404);
});

runsRoute.get("/:id/file", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  const path = c.req.query("path");
  if (!entry || !path) {
    return c.json({ error: "Run or path not available" }, 404);
  }

  if (entry.sandbox) {
    try {
      if (BINARY_EXT_RE.test(path)) {
        const buf = await entry.sandbox.readFileBuffer(path);
        return c.json({ path, content: `[Binary asset: ${buf.byteLength} bytes]`, binary: true });
      }
      const content = await entry.sandbox.readFile(path);
      return c.json({ path, content });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Read failed" }, 400);
    }
  }

  const snapFiles = await loadSnapshotFiles(id);
  const matched = snapFiles?.find((f) => f.path === path);
  if (!matched) {
    return c.json({ error: "File not found in sandbox or snapshot" }, 404);
  }
  if (matched.encoding === "base64") {
    const bytes = Buffer.from(matched.content, "base64").byteLength;
    return c.json({ path, content: `[Binary asset: ${bytes} bytes]`, binary: true });
  }
  return c.json({ path, content: matched.content });
});

runsRoute.post("/:id/publish", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }
  if (!session.githubToken) {
    return c.json({ error: "GitHub not connected" }, 401);
  }

  const body = (await c.req.json().catch(() => ({}))) as {
    repoName?: string;
    visibility?: "public" | "private";
  };
  const project = await getProjectByRunId(id).catch(() => undefined);
  const repoName =
    body.repoName?.trim() ||
    project?.githubRepoName ||
    `${entry.state.appSpec?.appName ?? "next-amber-app"}-${id.slice(-4)}`;
  const isPrivate = (body.visibility ?? project?.githubVisibility) === "private";

  let files: RepoFilePayload[] = [];
  const textFilesForScan: Array<{ path: string; content: string }> = [];

  if (entry.sandbox) {
    // Capture durable snapshot before publishing & destroying sandbox
    await captureSandboxSnapshot(
      id,
      entry.sandbox,
      entry.state.checkpoints[entry.state.checkpoints.length - 1],
    ).catch(() => {});

    const paths = await entry.sandbox.listFiles();
    const safePaths = paths.filter(
      (p) => p === ".env.example" || (!p.startsWith(".env") && !p.startsWith(".git")),
    );

    files = await Promise.all(
      safePaths.map(async (path) => {
        if (BINARY_EXT_RE.test(path)) {
          const buf = await entry.sandbox!.readFileBuffer(path);
          return { path, content: buf.toString("base64"), encoding: "base64" as const };
        }
        const content = await entry.sandbox!.readFile(path);
        textFilesForScan.push({ path, content });
        return { path, content, encoding: "utf-8" as const };
      }),
    );
  } else {
    const snapFiles: SnapshotFileEntry[] | undefined = await loadSnapshotFiles(id);
    if (!snapFiles || snapFiles.length === 0) {
      return c.json({ error: "Run sandbox and snapshot not found" }, 404);
    }
    files = snapFiles.map((f) => {
      if (f.encoding === "utf-8") {
        textFilesForScan.push({ path: f.path, content: f.content });
      }
      return { path: f.path, content: f.content, encoding: f.encoding };
    });
  }

  const uiPolicy = detectUiPolicyFromContext({
    prompt: entry.state.pendingFollowUpPrompt || entry.state.prompt,
    clarificationAnswers: entry.state.clarificationAnswers,
    design: entry.state.design,
  });
  const violations = scanAntiLegacyAndSecrets(textFilesForScan, {
    allowDestructiveSql: entry.state.confirmDestructive,
    ...uiPolicy,
  });
  if (violations.length > 0) {
    return c.json({ error: "Pre-push guardrail failed", violations }, 400);
  }

  try {
    const { repoUrl, fullName } = project?.repoUrl
      ? await pushFilesToExistingRepoUrl({
          token: session.githubToken,
          repoUrl: project.repoUrl,
          files,
        })
      : await createRepoAndPush({
          token: session.githubToken,
          repoName,
          description: entry.state.appSpec?.summary,
          files,
          isPrivate,
        });

    const vercelDeployUrl = buildVercelCloneUrl(repoUrl, repoName, entry.state.envKeys);

    await updateProjectByRunId(id, {
      repoUrl,
      vercelDeployUrl,
      githubVisibility: isPrivate ? "private" : "public",
      status: "DEPLOYED",
    });
    await markSnapshotGithubStatus(id, { pushedToGithub: true, githubRepoUrl: repoUrl }).catch(
      () => {},
    );

    await entry.server?.stop().catch(() => {});
    await entry.sandbox?.destroy().catch(() => {});
    entry.sandbox = undefined;
    entry.server = undefined;
    entry.state.workDir = undefined;
    entry.state.previewUrl = undefined;
    entry.state.sandboxState = "DESTROYED";
    await savePersistedRunState(entry.state);

    return c.json({ repoUrl, fullName, vercelDeployUrl });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : "GitHub export failed" },
      502,
    );
  }
});

runsRoute.delete("/:id", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }
  if (c.req.query("confirmed") !== "true") {
    return c.json(
      { error: "Destructive sandbox delete requires ?confirmed=true" },
      400,
    );
  }

  entry.abortController?.abort();
  await entry.server?.stop().catch(() => {});
  await entry.sandbox?.destroy().catch(() => {});
  runStore.delete(id);
  clearMemoryTracesForRun(id);
  await deletePersistedRunState(id);
  return c.json({ ok: true });
});
