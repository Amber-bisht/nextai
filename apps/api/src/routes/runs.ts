import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  assertSafeExternalPostgresUrl,
  detectUiPolicyFromContext,
  isValidSupabaseProjectRef,
  redactConnectionSecrets,
  sanitizeAssetFilename,
  sanitizeEnvVars,
  scanAntiLegacyAndSecrets,
  validateEnvVarsAgainstSpecs,
} from "../harness/guardrails";
import { DesignPreferencesSchema, type DesignPreferences } from "../harness/preflight";
import { MultiModelRouter } from "../harness/router";
import { syncUploadedAssetsToSandboxAndStorage } from "../harness/tools";
import {
  stripPlatformOnlyProvisioningSecrets,
  SUPABASE_GOOGLE_CLIENT_ID_KEY,
  SUPABASE_GOOGLE_CLIENT_SECRET_KEY,
} from "../harness/run-types";
import {
  AppSpecSchema,
  appendRunEvent,
  HarnessRunner,
  type AppSpec,
  type RunEvent,
  type RunPhase,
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
  summarizeRunTraces,
} from "../infra/observability";
import {
  countProjectsForUser,
  getProjectByRunId,
  updateProjectByRunId,
} from "../infra/projects";
import {
  ACTIVE_CRASH_PHASES,
  deletePersistedRunState,
  loadEncryptedRunSecrets,
  loadPersistedRunState,
  reconcileStaleActiveRunIds,
  saveEncryptedRunSecrets,
  savePersistedRunState,
  STALE_RUN_ERROR,
  touchRunActivity,
} from "../infra/runs-store";
import {
  createSandboxProvider,
  serializeEnvFile,
  type RunningServer,
  type SandboxInstance,
  type SandboxProvider,
} from "../infra/sandbox";
import { getSession, getValidSupabaseToken, type SessionData } from "../infra/session";
import { resolveProjectSupabaseTokenForRun } from "../infra/projects";
import {
  captureSandboxSnapshot,
  isSnapshotPathAllowed,
  loadSnapshotFiles,
  loadSnapshotMetadata,
  markSnapshotGithubStatus,
  restoreSnapshotToSandbox,
  type SnapshotFileEntry,
} from "../infra/snapshots";
import {
  buildSupabasePostgresUrls,
  configureSupabaseGoogleOAuth,
  fetchSupabaseRuntimeEnv,
  getSupabaseProject,
  runSupabaseSql,
  verifyPostgresConnection,
} from "../infra/supabase";
import { creditCapResponse, zodErrorResponse } from "./http";

/** Typed phrase required by `/migrate` before `prisma db push --accept-data-loss` / destructive SQL. */
export const MIGRATE_DESTRUCTIVE_PHRASE = "CONFIRM DELETE";

const SUPABASE_REF_MESSAGE =
  "Supabase project id must be the 20-character project ref (lowercase letters and digits).";

const SupabaseProjectRefSchema = z
  .string()
  .trim()
  .refine((v) => isValidSupabaseProjectRef(v), SUPABASE_REF_MESSAGE);

export const UploadedAssetSchema = z.object({
  filename: z.string().min(1).max(120),
  // About 2.2 MB decoded; five of these must fit the default request body limit.
  base64: z.string().min(1).max(3_000_000),
  mimeType: z.string().max(100).optional(),
});

const MAX_ASSETS = 5;
const MAX_ENV_KEYS = 100;
const MAX_ENV_KEY_CHARS = 128;
const MAX_ENV_VALUE_CHARS = 8192;
const MAX_ANSWERS = 30;
const MAX_ANSWER_KEY_CHARS = 100;
const MAX_ANSWER_VALUE_CHARS = 2000;

const EnvVarsSchema = z
  .record(z.string().max(MAX_ENV_KEY_CHARS), z.string().max(MAX_ENV_VALUE_CHARS))
  .refine((o) => Object.keys(o).length <= MAX_ENV_KEYS, {
    message: `At most ${MAX_ENV_KEYS} environment variables`,
  });

const AnswersSchema = z
  .record(z.string().max(MAX_ANSWER_KEY_CHARS), z.string().max(MAX_ANSWER_VALUE_CHARS))
  .refine((o) => Object.keys(o).length <= MAX_ANSWERS, {
    message: `At most ${MAX_ANSWERS} answers`,
  });

/** GitHub repository names: letters, digits, `.`, `_`, `-`, up to 100 characters. */
export const GithubRepoNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/, "Repository name may only contain letters, digits, '.', '_' and '-'");

const CreateRunSchema = z.object({
  prompt: z.string().min(3).max(4000),
  design: DesignPreferencesSchema.optional(),
  supabaseProjectId: SupabaseProjectRefSchema.optional(),
  supabaseProjectName: z.string().max(100).optional(),
  supabaseDbPassword: z.string().max(128).optional(),
  assets: z.array(UploadedAssetSchema).max(MAX_ASSETS).optional(),
  // `confirmDestructive` is deliberately not accepted from the client (S5).
  requirePlanApproval: z.boolean().optional(),
  requireDbSetup: z.boolean().optional(),
  interactiveMode: z.boolean().optional(),
});

const DbConfigSchema = z.object({
  mode: z.enum(["existing", "new", "custom", "none"]),
  supabaseProjectId: SupabaseProjectRefSchema.optional(),
  supabaseProjectName: z.string().max(100).optional(),
  dbPassword: z.string().max(128).optional(),
  customDatabaseUrl: z.string().max(2000).optional(),
  customDirectUrl: z.string().max(2000).optional(),
});

const ConfirmSchema = z.object({
  confirmed: z.boolean(),
  confirmationPhrase: z.string().max(200).optional(),
});

const ApprovePlanSchema = z.object({
  approved: z.boolean(),
  appSpec: AppSpecSchema.optional(),
  envVars: EnvVarsSchema.optional(),
});

const ReplanSchema = z.object({
  feedback: z.string().trim().min(2).max(2000),
});

const ResumeClarifySchema = z.object({
  answers: AnswersSchema,
  envVars: EnvVarsSchema.optional(),
  design: DesignPreferencesSchema.optional(),
  siteName: z.string().trim().min(2).max(60).optional(),
  assets: z.array(UploadedAssetSchema).max(MAX_ASSETS).optional(),
});

const IterateSchema = z.object({
  prompt: z.string().trim().min(3).max(4000),
  requirePlanApproval: z.boolean().optional(),
  mode: z.enum(["auto", "ask", "edit", "feature"]).optional(),
  // `confirmDestructive` is deliberately not accepted from the client (S5).
});

const MigrateSchema = z.object({
  allowDestructive: z.boolean().optional(),
  confirmationPhrase: z.string().max(200).optional(),
});

const PublishSchema = z.object({
  repoName: GithubRepoNameSchema.optional(),
  visibility: z.literal("private").optional(),
});

const PreDestroyBackupSchema = z.object({
  vmId: z.string().max(200).optional(),
  commitHash: z.string().max(64).optional(),
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(1000),
        encoding: z.enum(["utf-8", "base64"]),
        content: z.string(),
      }),
    )
    .max(20_000),
});

const RollbackSchema = z.object({
  commitHash: z.string().regex(/^[a-f0-9]{4,40}$/i, "Invalid git commit hash"),
});

const SAFE_GIT_HASH_RE = /^[a-f0-9]{4,40}$/i;
const BINARY_EXT_RE = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|eot|pdf|zip|mp4|mp3)$/i;
const IDLE_SANDBOX_TTL_MS = Number(process.env.SANDBOX_IDLE_TTL_MS ?? 15 * 60_000);
const RUN_CACHE_TTL_MS = 30 * 60_000;
const RUN_HEARTBEAT_MS = 30_000;
const STALE_RECONCILE_MS = 60_000;
const PREVIEW_PROBE_TIMEOUT_MS = 3_000;
const PREVIEW_START_WAIT_MS = 5_000;
let streamHeartbeatMs = 15_000;

type BusEnvelope =
  | { kind: "phase"; event: RunEvent; phase: RunState["phase"]; previewUrl?: string }
  | { kind: "token"; chunk: StreamChunkEvent };

type IterateIntent = "auto" | "ask" | "edit" | "feature";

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
  /** Per-turn plan-review override of the follow-up in progress (survives pauses, not restarts). */
  pendingTurnRequirePlanApproval?: boolean;
  siteNameProvided?: boolean;
  /** Phase last written to the project row, so the row is only updated on a phase change. */
  projectPhase?: string;
  activeStreams: number;
}

const runStore = new Map<string, StoredRun>();
const loadingRuns = new Map<string, Promise<StoredRun | undefined>>();
let sandboxProvider: SandboxProvider = createSandboxProvider();

/** Test hook: swap the sandbox provider used by the routes. Returns the previous one. */
export function setSandboxProviderForTests(provider: SandboxProvider): SandboxProvider {
  const prev = sandboxProvider;
  sandboxProvider = provider;
  return prev;
}

/** Test hook: shorten the SSE heartbeat interval. */
export function setStreamHeartbeatMsForTests(ms: number): void {
  streamHeartbeatMs = ms;
}

function isValidSandboxSecret(provided?: string): boolean {
  const expected = process.env.SANDBOX_VPS_SECRET ?? "";
  if (!expected || !provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Background jobs have no request, so the owner's GitHub token comes from their newest stored
 * session. Only used to push to a repository the owner already published (S4 / S11).
 */
async function lookupLatestGithubTokenForUser(ownerEmail?: string): Promise<string | undefined> {
  if (!ownerEmail || !isDatabaseConfigured()) return undefined;
  try {
    const sessions = await getPrisma().userSession.findMany({
      where: { email: ownerEmail, expiresAt: { gt: new Date() } },
      orderBy: { updatedAt: "desc" },
      take: 3,
    });
    for (const s of sessions) {
      const data = await decryptJson<SessionData>(s.data, "session-data");
      if (data?.githubToken) return data.githubToken;
    }
  } catch {
    // Best-effort lookup
  }
  return undefined;
}

/** The same pre-push scan as manual publish. */
function scanFilesBeforePush(
  state: RunState,
  textFiles: Array<{ path: string; content: string }>,
) {
  const uiPolicy = detectUiPolicyFromContext({
    prompt: state.pendingFollowUpPrompt || state.prompt,
    clarificationAnswers: state.clarificationAnswers,
    design: state.design,
  });
  return scanAntiLegacyAndSecrets(textFiles, {
    allowDestructiveSql: state.confirmDestructive,
    ...uiPolicy,
  });
}

export interface IdlePushResult {
  pushed: boolean;
  repoUrl?: string;
  error?: string;
  skippedReason?: "no_published_repo" | "no_github_token" | "scan_failed";
}

/**
 * Idle auto-push (sandbox reaper and VPS pre-destroy backup). Pushes only to a repository the user
 * already published, only after the secret scan passes, and never creates a repository.
 */
export async function pushIdleSnapshotToPublishedRepo(params: {
  state: RunState;
  files: RepoFilePayload[];
  githubToken?: string;
}): Promise<IdlePushResult> {
  const runId = params.state.id;
  const proj = await getProjectByRunId(runId).catch(() => undefined);
  if (!proj?.repoUrl) {
    return { pushed: false, skippedReason: "no_published_repo" };
  }

  const textFiles = params.files
    .filter((f) => f.encoding !== "base64")
    .map((f) => ({ path: f.path, content: f.content }));
  const violations = scanFilesBeforePush(params.state, textFiles);
  if (violations.length > 0) {
    const msg = `Auto-push skipped: pre-push guardrail found ${violations.length} issue(s).`;
    await markSnapshotGithubStatus(runId, { pushedToGithub: false, pushError: msg }).catch(() => {});
    return { pushed: false, error: msg, skippedReason: "scan_failed" };
  }

  const token = params.githubToken ?? (await lookupLatestGithubTokenForUser(params.state.ownerEmail));
  if (!token) {
    return { pushed: false, skippedReason: "no_github_token" };
  }

  try {
    const pushed = await pushFilesToExistingRepoUrl({
      token,
      repoUrl: proj.repoUrl,
      files: params.files,
    });
    await markSnapshotGithubStatus(runId, {
      pushedToGithub: true,
      githubRepoUrl: pushed.repoUrl,
    });
    return { pushed: true, repoUrl: pushed.repoUrl };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await markSnapshotGithubStatus(runId, {
      pushedToGithub: false,
      pushError: msg.slice(0, 300),
    }).catch(() => {});
    return { pushed: false, error: msg };
  }
}

/** A rehydrated handle is only kept when the provider confirms the sandbox still exists (H9). */
async function rehydrateLiveSandbox(state: RunState): Promise<SandboxInstance | undefined> {
  if (state.sandboxState === "DESTROYED" || !state.workDir || !sandboxProvider.rehydrate) {
    return undefined;
  }
  const handle = sandboxProvider.rehydrate(state.id, state.workDir) ?? undefined;
  if (!handle) return undefined;
  if (sandboxProvider.isAlive && !(await sandboxProvider.isAlive(handle).catch(() => false))) {
    return undefined;
  }
  return handle;
}

async function loadRunEntryInternal(
  runId: string,
  opts: { loadSecrets: boolean },
): Promise<StoredRun | undefined> {
  let entry = runStore.get(runId);
  if (!entry) {
    let loading = loadingRuns.get(runId);
    if (!loading) {
      loading = (async () => {
        const persisted = await loadPersistedRunState(runId);
        if (!persisted) return undefined;
        const sandbox = await rehydrateLiveSandbox(persisted);
        if (!sandbox && persisted.sandboxState === "RUNNING") {
          persisted.sandboxState = "DESTROYED";
          persisted.workDir = undefined;
          persisted.previewUrl = undefined;
        }
        // Another request may have created the entry while this one was loading.
        const existing = runStore.get(runId);
        if (existing) return existing;
        const created: StoredRun = {
          state: persisted,
          sandbox,
          pendingFollowUpPrompt: persisted.pendingFollowUpPrompt,
          activeStreams: 0,
        };
        runStore.set(runId, created);
        return created;
      })().finally(() => loadingRuns.delete(runId));
      loadingRuns.set(runId, loading);
    }
    entry = await loading;
    if (!entry) return undefined;
  }
  if (opts.loadSecrets && !entry.pendingEnvVars && !entry.pendingDbPassword) {
    const encryptedSecrets = await loadEncryptedRunSecrets(runId);
    if (encryptedSecrets) {
      entry.pendingEnvVars = encryptedSecrets.envVars;
      entry.pendingDbPassword = encryptedSecrets.dbPassword;
    }
  }
  return entry;
}

/** Owner-only lookup. Runs without an owner are never readable through user routes (S14). */
async function getOrLoadRun(runId: string, ownerEmail: string): Promise<StoredRun | undefined> {
  const entry = await loadRunEntryInternal(runId, { loadSecrets: false });
  if (!entry) return undefined;
  if (!entry.state.ownerEmail || entry.state.ownerEmail !== ownerEmail) {
    return undefined;
  }
  return loadRunEntryInternal(runId, { loadSecrets: true });
}

/**
 * Lookup across owners for `/api/sessions*`; callers enforce owner/admin access.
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
  void savePersistedRunState(state, { debounce: true }).catch(() => {});
  if (entry.projectPhase !== state.phase) {
    entry.projectPhase = state.phase;
    void syncProjectRow(state.id, { status: state.phase });
  }
  const envelope: BusEnvelope = {
    kind: "phase",
    event: evt,
    phase: state.phase,
    previewUrl: state.previewUrl,
  };
  runEventBus.publish(state.id, envelope);
}

/** Appends an event through the harness helper (monotonic ids, trimmed list) and broadcasts it. */
function emitRunEvent(entry: StoredRun, phase: RunPhase, message: string): RunEvent {
  const evt = appendRunEvent(entry.state, phase, message);
  broadcastEvent(entry, evt, entry.state);
  return evt;
}

/** Project rows exist only with a database; a failed project write must not fail the run. */
async function syncProjectRow(
  runId: string,
  patch: Parameters<typeof updateProjectByRunId>[1],
): Promise<void> {
  if (!isDatabaseConfigured()) return;
  await updateProjectByRunId(runId, patch).catch((err) => {
    logStructured("warn", "project.update_failed", {
      runId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/** Durable save plus project status, used when a transition ends. */
async function persistFinalState(entry: StoredRun): Promise<void> {
  await savePersistedRunState(entry.state);
  entry.projectPhase = entry.state.phase;
  await syncProjectRow(entry.state.id, { status: entry.state.phase });
}

/** Launcher `.catch`: the run must end in FAILED with an event, persisted, and not stay busy (H8). */
async function failTransitionFromError(entry: StoredRun, err: unknown, what: string): Promise<void> {
  const reason = redactConnectionSecrets(err instanceof Error ? err.message : String(err)).slice(0, 500);
  logStructured("error", "run.transition_crashed", { runId: entry.state.id, what, error: reason });
  try {
    entry.state.error = `${what} failed: ${reason}`;
    entry.state.finishedAt = Date.now();
    emitRunEvent(entry, "FAILED", entry.state.error);
    await persistFinalState(entry);
  } catch {
    // Persisting is best effort here; the busy flag is cleared below either way.
  } finally {
    entry.transitionBusy = false;
  }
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
    if (chunk.channel === "reset") {
      // The model call starts over: deliver what is pending, then tell the UI to drop it.
      flush();
      runEventBus.publish(runId, { kind: "token", chunk: { ...chunk } } satisfies BusEnvelope);
      return;
    }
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

type HarnessRunnerLike = Pick<HarnessRunner, "run" | "iterate" | "replan">;

let createRunner: () => HarnessRunnerLike = () =>
  new HarnessRunner(new MultiModelRouter(), sandboxProvider);

/** Test hook: replace the harness runner the routes launch. Returns a restore function. */
export function setHarnessRunnerFactoryForTests(factory: () => HarnessRunnerLike): () => void {
  const prev = createRunner;
  createRunner = factory;
  return () => {
    createRunner = prev;
  };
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
  const tokens = createTokenCoalescer(entry.state.id);

  void Promise.resolve()
    .then(() =>
      createRunner().run({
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
      }),
    )
    .then(async ({ state, sandbox, server }) => {
      tokens.flush();
      if (entry.abortController !== ac) {
        // Superseded by a newer transition: keep the sandbox handle, touch nothing else.
        if (sandbox && !entry.sandbox) entry.sandbox = sandbox;
        return;
      }
      entry.state = state;
      // On a failed build the harness keeps the sandbox alive and returns it, so /iterate works from FAILED (H3).
      if (sandbox) entry.sandbox = sandbox;
      if (server) entry.server = server;
      if (state.phase === "READY" || state.phase === "FAILED") {
        entry.pendingEnvVars = undefined;
        entry.pendingAssets = undefined;
        entry.pendingSupabaseToken = undefined;
        entry.pendingDbPassword = undefined;
      }
      try {
        await persistFinalState(entry);
      } finally {
        entry.transitionBusy = false;
      }
    })
    .catch((err) => {
      tokens.flush();
      // Cancelled (the cancel route already recorded FAILED) or superseded by a newer transition.
      if (ac.signal.aborted || entry.abortController !== ac) return;
      return failTransitionFromError(entry, err, "Build");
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
    requirePlanApproval?: boolean;
    intent?: IterateIntent;
    runtimeEnv?: Record<string, string>;
  },
) {
  const sandbox = entry.sandbox;
  if (!sandbox) {
    void failTransitionFromError(entry, new Error("the workspace sandbox is not available"), "Follow-up");
    return;
  }
  entry.abortController?.abort();
  const ac = new AbortController();
  entry.abortController = ac;
  const tokens = createTokenCoalescer(entry.state.id);

  void Promise.resolve()
    .then(() =>
      createRunner().iterate({
        state: entry.state,
        sandbox,
        followUpPrompt: params.followUpPrompt,
        clarificationAnswers: params.clarificationAnswers,
        confirmDestructive: params.confirmDestructive,
        planApproved: params.planApproved,
        interactiveMode: params.interactiveMode ?? true,
        supabaseToken: params.supabaseToken,
        requirePlanApproval: params.requirePlanApproval,
        intent: params.intent,
        runtimeEnv: params.runtimeEnv,
        // The preview keeps running until the turn actually changes files (an "ask" turn never does).
        onBeforeMutation: async () => {
          const server = entry.server;
          entry.server = undefined;
          await server?.stop().catch(() => {});
        },
        signal: ac.signal,
        onEvent: (evt, state) => {
          tokens.flush();
          broadcastEvent(entry, evt, state);
        },
        onStreamChunk: (chunk) => tokens.push(chunk),
      }),
    )
    .then(async ({ state, server }) => {
      tokens.flush();
      if (entry.abortController !== ac) return;
      entry.state = state;
      if (server) entry.server = server;
      if (state.phase === "READY" || state.phase === "FAILED") {
        entry.pendingFollowUpPrompt = undefined;
        entry.pendingTurnRequirePlanApproval = undefined;
        entry.pendingEnvVars = undefined;
        entry.pendingDbPassword = undefined;
        entry.pendingAssets = undefined;
        if (state.phase === "READY") {
          state.pendingFollowUpMode = undefined;
          state.pendingFollowUpPrompt = undefined;
        }
      }
      try {
        await persistFinalState(entry);
      } finally {
        entry.transitionBusy = false;
      }
    })
    .catch((err) => {
      tokens.flush();
      if (ac.signal.aborted || entry.abortController !== ac) return;
      return failTransitionFromError(entry, err, "Follow-up");
    });
}

/**
 * Resolves the run's merged runtime env (Supabase env overridden by user secrets) without
 * requiring a live sandbox. Platform-only provisioning keys are stripped when returning `exportEnv`.
 */
async function resolveRunRuntimeEnv(
  entry: StoredRun,
  opts: { supabaseToken?: string; warnEvent?: string },
): Promise<{ userEnv: Record<string, string>; runtimeEnv: Record<string, string> }> {
  const runId = entry.state.id;
  const secrets = await loadEncryptedRunSecrets(runId).catch(() => undefined);
  const userEnv = { ...(secrets?.envVars ?? entry.pendingEnvVars ?? {}) };
  const dbPassword = secrets?.dbPassword ?? entry.pendingDbPassword;

  let supabaseEnv: Record<string, string> = {};
  const projectRef = entry.state.supabaseProjectId;
  if (opts.supabaseToken && projectRef && isValidSupabaseProjectRef(projectRef)) {
    try {
      supabaseEnv = await fetchSupabaseRuntimeEnv({
        token: opts.supabaseToken,
        projectRef,
        dbPassword,
      });
    } catch (err) {
      logStructured("warn", opts.warnEvent ?? "run.rehydrate_supabase_env_failed", {
        runId,
        error: redactConnectionSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  }
  // User-entered values (for example a custom DATABASE_URL) win over the fetched ones.
  const runtimeEnv = { ...supabaseEnv, ...userEnv };
  return { userEnv, runtimeEnv };
}

const MISSING_DEPS_CHECK_SCRIPT =
  'const fs=require("fs"),p=require("path"),pkg=JSON.parse(fs.readFileSync("package.json","utf8"));' +
  'const deps={...(pkg.dependencies||{}),...(pkg.devDependencies||{})};' +
  'const missing=Object.keys(deps).filter(k=>!fs.existsSync(p.join("node_modules",k,"package.json")));' +
  'if(missing.length){console.log(missing.join("\\n"));process.exit(1);}';

/**
 * Installs any packages declared in the restored snapshot's `package.json` that are absent
 * from the base container image's `node_modules`. Skips instantly when everything is present.
 */
async function syncMissingSnapshotDeps(
  sandbox: SandboxInstance,
  onStatus?: (msg: string) => void,
): Promise<string[]> {
  let pkgText: string;
  try {
    pkgText = await sandbox.readFile("package.json");
  } catch {
    return [];
  }
  if (!pkgText.trim()) return [];

  const check = await sandbox.execArgv(["node", "-e", MISSING_DEPS_CHECK_SCRIPT], {
    timeoutMs: 15_000,
  });
  if (check.exitCode === 0) return [];

  const missing = check.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (missing.length === 0) return [];

  onStatus?.(`Installing missing packages (${missing.join(", ")})...`);
  let install = await sandbox.execArgv(
    ["npm", "install", "--include=dev", "--no-audit", "--no-fund", "--ignore-scripts"],
    { timeoutMs: 120_000 },
  );
  if (install.exitCode !== 0) {
    const combined = `${install.stdout}\n${install.stderr}`;
    if (/\bERESOLVE\b|unable to resolve dependency tree|peer\s+react/i.test(combined)) {
      install = await sandbox.execArgv(
        [
          "npm",
          "install",
          "--include=dev",
          "--no-audit",
          "--no-fund",
          "--ignore-scripts",
          "--legacy-peer-deps",
        ],
        { timeoutMs: 120_000 },
      );
    }
  }
  if (install.exitCode !== 0) {
    const tail = `${install.stdout}\n${install.stderr}`.trim().slice(-600);
    throw new Error(`Failed to install snapshot dependencies (${missing.join(", ")}): ${tail}`);
  }
  return missing;
}

function buildHasPrismaGenerate(pkgText: string | null): boolean {
  if (!pkgText) return false;
  try {
    const pkg = JSON.parse(pkgText) as { scripts?: Record<string, string> };
    return Boolean(pkg.scripts?.build && /\bprisma\s+generate\b/.test(pkg.scripts.build));
  } catch {
    return false;
  }
}

/**
 * Makes sure the run has a live sandbox for a follow-up (H1 / H9 / E1). A live handle is kept as is.
 * Otherwise a new sandbox is booted and the snapshot restored (the new sandbox is destroyed if the
 * restore fails), then the Supabase runtime env is fetched and written with the user's secrets.
 * Missing npm dependencies from the snapshot's package.json are installed automatically so builds
 * and follow-ups don't fail on a fresh container image.
 */
export async function ensureLiveSandbox(
  entry: StoredRun,
  opts: { supabaseToken?: string; onStatus?: (msg: string) => void },
): Promise<{ rehydrated: boolean; runtimeEnv?: Record<string, string> }> {
  const runId = entry.state.id;
  if (entry.sandbox) {
    const alive = sandboxProvider.isAlive
      ? await sandboxProvider.isAlive(entry.sandbox).catch(() => false)
      : true;
    if (alive) return { rehydrated: false };
    logStructured("warn", "run.sandbox_gone", { runId });
    entry.sandbox = undefined;
    entry.server = undefined;
    entry.state.previewUrl = undefined;
  }

  const snapFiles = await loadSnapshotFiles(runId).catch(() => undefined);
  if (!snapFiles || snapFiles.length === 0) {
    throw new SandboxUnavailableError(
      "The workspace for this run is gone and no saved snapshot exists, so it cannot be changed. Start a new project.",
    );
  }

  const secrets = await loadEncryptedRunSecrets(runId).catch(() => undefined);
  const userEnvSeed = { ...(secrets?.envVars ?? entry.pendingEnvVars ?? {}) };

  const booted = await sandboxProvider.boot(runId, userEnvSeed);
  let runtimeEnv: Record<string, string>;
  try {
    await restoreSnapshotToSandbox(runId, booted);
    const resolved = await resolveRunRuntimeEnv(entry, {
      supabaseToken: opts.supabaseToken,
      warnEvent: "run.rehydrate_supabase_env_failed",
    });
    runtimeEnv = resolved.runtimeEnv;
    const sandboxEnv = stripPlatformOnlyProvisioningSecrets(runtimeEnv);
    if (Object.keys(sandboxEnv).length > 0) {
      await booted.writeEnvFiles(sandboxEnv);
    }
    await syncMissingSnapshotDeps(booted, opts.onStatus);
  } catch (err) {
    await booted.destroy().catch(() => {});
    entry.state.sandboxState = "DESTROYED";
    throw err;
  }

  entry.sandbox = booted;
  entry.server = undefined;
  entry.state.workDir = booted.workDir;
  entry.state.sandboxState = "RUNNING";
  entry.state.envKeys = Array.from(new Set([...entry.state.envKeys, ...Object.keys(runtimeEnv)]));
  return { rehydrated: true, runtimeEnv };
}

export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

/** `run-<uuid v4>`: unguessable, and also the public preview hostname label. */
export function newRunId(): string {
  return `run-${crypto.randomUUID()}`;
}

/** Validates asset file names up front so a bad name is a 400, not a stuck QUEUED run (H8). */
export function sanitizeUploadedAssets(
  assets: UploadedAsset[] | undefined,
): { ok: true; assets: UploadedAsset[] | undefined } | { ok: false; error: string } {
  if (!assets) return { ok: true, assets: undefined };
  const out: UploadedAsset[] = [];
  for (const a of assets) {
    try {
      out.push({ ...a, filename: sanitizeAssetFilename(a.filename) });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Invalid asset file name" };
    }
  }
  return { ok: true, assets: out };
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
  let runId: string;
  if (params.existingRunId) {
    runId = params.existingRunId;
    const existing = runStore.get(runId);
    if (existing && existing.state.ownerEmail !== params.ownerEmail) {
      throw new Error(`Run ${runId} belongs to another owner`);
    }
  } else {
    // A freshly generated id must never pick up an existing entry (S12).
    runId = newRunId();
    while (runStore.has(runId) || loadingRuns.has(runId)) runId = newRunId();
  }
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
 * Local idle-sandbox reaper: always saves a snapshot before destroying; pushes only to a
 * repository the user already published (see `pushIdleSnapshotToPublishedRepo`).
 */
export async function sweepIdleSandboxes(opts: { idleTtlMs?: number } = {}): Promise<void> {
  const now = Date.now();
  const ttl = opts.idleTtlMs ?? IDLE_SANDBOX_TTL_MS;
  for (const [runId, entry] of runStore.entries()) {
    if (entry.sandbox && entry.sandbox.provider === "local") {
      const sandbox = entry.sandbox;
      const idleMs = now - sandbox.lastActivityAt;
      if (idleMs > ttl && !entry.transitionBusy) {
        entry.transitionBusy = true;
        try {
          const snap = await captureSandboxSnapshot(
            runId,
            sandbox,
            entry.state.checkpoints[entry.state.checkpoints.length - 1],
          );
          const files = (await loadSnapshotFiles(runId)) ?? [];
          const pushRes = await pushIdleSnapshotToPublishedRepo({
            state: entry.state,
            files: files.map((f) => ({ path: f.path, content: f.content, encoding: f.encoding })),
          });
          await entry.server?.stop().catch(() => {});
          await sandbox.destroy().catch(() => {});
          entry.sandbox = undefined;
          entry.server = undefined;
          entry.state.workDir = undefined;
          entry.state.previewUrl = undefined;
          entry.state.sandboxState = "DESTROYED";
          appendRunEvent(
            entry.state,
            entry.state.phase,
            pushRes.pushed
              ? `Idle sandbox saved (${snap.fileCount} files), pushed to ${pushRes.repoUrl}, and destroyed to reclaim memory.`
              : `Idle sandbox saved (${snap.fileCount} files) and safely destroyed to reclaim memory.`,
          );
          await savePersistedRunState(entry.state);
        } catch (err) {
          logStructured("warn", "run.idle_sweep_failed", {
            runId,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          entry.transitionBusy = false;
        }
      }
    }

    // Evict finished entries with no listeners and no live sandbox to prevent memory leaks
    if (
      !entry.sandbox &&
      !entry.server &&
      !entry.transitionBusy &&
      entry.activeStreams === 0 &&
      now - (entry.state.lastActivityAt ?? entry.state.startedAt) > RUN_CACHE_TTL_MS
    ) {
      runStore.delete(runId);
    }
  }
}

/** Heartbeat for runs with a transition in flight, so other workers' reconcile leaves them alone (H9). */
export async function heartbeatActiveRuns(): Promise<number> {
  let touched = 0;
  for (const entry of runStore.values()) {
    if (!entry.transitionBusy) continue;
    entry.state.lastActivityAt = Date.now();
    await touchRunActivity(entry.state.id);
    touched += 1;
  }
  return touched;
}

/**
 * Starts the background jobs: heartbeat every 30 s, stale-run reconcile now and every minute, and
 * the idle sandbox reaper every minute. Returns a stop function. Called by index.ts only.
 */
export function startRunMaintenance(): () => void {
  const reconcile = () =>
    void reconcileStaleActiveRunIds()
      .then((failedIds) => {
        for (const runId of failedIds) {
          const entry = runStore.get(runId);
          if (entry) {
            entry.abortController?.abort();
            entry.transitionBusy = false;
            entry.state.error = STALE_RUN_ERROR;
            entry.state.finishedAt = Date.now();
            entry.projectPhase = "FAILED";
            emitRunEvent(entry, "FAILED", STALE_RUN_ERROR);
          } else {
            runEventBus.publish(runId, {
              kind: "phase",
              phase: "FAILED",
              event: {
                id: `${runId}-stale`,
                timestamp: new Date().toISOString(),
                phase: "FAILED",
                message: STALE_RUN_ERROR,
              },
            } satisfies BusEnvelope);
          }
        }
      })
      .catch((err) => {
        logStructured("warn", "run.reconcile_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  reconcile();
  const timers = [
    setInterval(() => void heartbeatActiveRuns().catch(() => {}), RUN_HEARTBEAT_MS),
    setInterval(reconcile, STALE_RECONCILE_MS),
    setInterval(() => void sweepIdleSandboxes().catch(() => {}), 60_000),
  ];
  for (const t of timers) (t as { unref?: () => void }).unref?.();
  return () => {
    for (const t of timers) clearInterval(t);
  };
}

export const runsRoute = new Hono();

async function resolveRunSupabaseToken(
  c: Context,
  runId: string,
  ownerEmail: string,
): Promise<string | undefined> {
  const projectToken = await resolveProjectSupabaseTokenForRun(runId, ownerEmail);
  return projectToken.hasProject ? projectToken.token : await getValidSupabaseToken(c);
}

function sandboxErrorResponse(c: Context, err: unknown) {
  const message = redactConnectionSecrets(err instanceof Error ? err.message : String(err));
  if (err instanceof SandboxUnavailableError) {
    return c.json({ error: message, code: "SANDBOX_UNAVAILABLE" }, 409);
  }
  return c.json({ error: `Could not restore the workspace: ${message}`, code: "SANDBOX_RESTORE_FAILED" }, 503);
}

/**
 * Resumes a follow-up that paused (clarification, confirmation, plan approval). The sandbox may
 * have been reaped while the run waited, so it is restored first. Throws when that fails.
 */
async function resumePausedFollowUp(
  entry: StoredRun,
  params: {
    followUpPrompt: string;
    clarificationAnswers?: Record<string, string>;
    confirmDestructive?: boolean;
    planApproved?: boolean;
    supabaseToken?: string;
  },
): Promise<void> {
  const { runtimeEnv } = await ensureLiveSandbox(entry, { supabaseToken: params.supabaseToken });
  launchIterateExecution(entry, {
    followUpPrompt: params.followUpPrompt,
    clarificationAnswers: params.clarificationAnswers,
    confirmDestructive: params.confirmDestructive,
    planApproved: params.planApproved,
    interactiveMode: true,
    supabaseToken: params.supabaseToken,
    requirePlanApproval: entry.pendingTurnRequirePlanApproval,
    runtimeEnv,
  });
}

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
          code: "PROJECT_LIMIT_REACHED",
        },
        403,
      );
    }
  }

  const body = await c.req.json().catch(() => null);
  const parsed = CreateRunSchema.safeParse(body);
  if (!parsed.success) {
    return zodErrorResponse(c, parsed.error);
  }
  const assets = sanitizeUploadedAssets(parsed.data.assets);
  if (!assets.ok) {
    return c.json({ error: assets.error }, 400);
  }

  const capped = await creditCapResponse(c, session.googleUser.email);
  if (capped) return capped;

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
    assets: assets.assets,
    requirePlanApproval: parsed.data.requirePlanApproval ?? true,
    requireDbSetup: parsed.data.requireDbSetup ?? false,
    interactiveMode: parsed.data.interactiveMode ?? true,
  });

  return c.json({ runId, status: "QUEUED" }, 202);
});

/**
 * Callback invoked by remote VPS Firecracker idle reaper BEFORE destroying an idle VM.
 * Always saves the snapshot; pushes only to a repository the user already published, after the
 * pre-push scan passes. Never creates a repository (S4).
 */
runsRoute.post("/:id/pre-destroy-backup", async (c) => {
  if (!isValidSandboxSecret(c.req.header("X-Sandbox-Secret"))) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = PreDestroyBackupSchema.safeParse(body);
  if (!parsed.success) {
    return zodErrorResponse(c, parsed.error);
  }

  const entry = runStore.get(id);
  const persisted = entry ? undefined : await loadPersistedRunState(id);
  const state = entry?.state ?? persisted;
  if (!state) {
    return c.json({ error: "Run not found" }, 404);
  }

  // Persist snapshot bundle in Postgres (env files and `.git` never stored)
  const files = parsed.data.files.filter((f) => isSnapshotPathAllowed(f.path));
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

  const pushRes = await pushIdleSnapshotToPublishedRepo({
    state,
    files: files.map((f) => ({ path: f.path, content: f.content, encoding: f.encoding })),
  });

  const message = pushRes.pushed
    ? `Idle Firecracker VM backed up (${files.length} files) and pushed to ${pushRes.repoUrl} before destruction.`
    : `Idle Firecracker VM snapshot saved (${files.length} files) before destruction.`;
  if (entry) {
    entry.sandbox = undefined;
    entry.server = undefined;
    entry.state.workDir = undefined;
    entry.state.previewUrl = undefined;
    entry.state.sandboxState = "DESTROYED";
    emitRunEvent(entry, entry.state.phase, message);
  } else if (persisted) {
    persisted.sandboxState = "DESTROYED";
    persisted.workDir = undefined;
    persisted.previewUrl = undefined;
    appendRunEvent(persisted, persisted.phase, message);
    await savePersistedRunState(persisted);
  }

  return c.json({
    ok: true,
    pushedToGithub: pushRes.pushed,
    repoUrl: pushRes.repoUrl,
    pushSkippedReason: pushRes.skippedReason,
  });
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
    return zodErrorResponse(c, parsed.error);
  }

  if (parsed.data.mode === "none") {
    return c.json(
      { error: "Database connection is mandatory for every project. Connect Supabase or enter a Postgres URL." },
      400,
    );
  }

  const submittedDbPass = parsed.data.dbPassword?.trim();

  const prevSecrets = await loadEncryptedRunSecrets(id);
  const mergedEnv: Record<string, string> = {
    ...(prevSecrets?.envVars ?? entry.pendingEnvVars ?? {}),
  };
  const removedKeys = new Set<string>();

  let finalDbPass: string | undefined =
    submittedDbPass || prevSecrets?.dbPassword || entry.pendingDbPassword;

  const supabaseToken = await resolveRunSupabaseToken(c, id, session.googleUser.email);

  if (parsed.data.mode === "custom" || parsed.data.customDatabaseUrl?.trim()) {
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
        { error: "Select or create a Supabase project, or paste a custom Postgres URL." },
        400,
      );
    }
    if (!isValidSupabaseProjectRef(projectId)) {
      return c.json({ error: SUPABASE_REF_MESSAGE }, 400);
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
  // Union with keys provisioned earlier (E4); only keys this request removed are dropped.
  entry.state.envKeys = Array.from(
    new Set([...entry.state.envKeys, ...Object.keys(mergedEnv)]),
  ).filter((k) => !removedKeys.has(k));
  entry.state.dbSetupCompleted = true;
  await savePersistedRunState(entry.state);
  await syncProjectRow(id, {
    envKeys: entry.state.envKeys,
    supabaseProjectId: entry.state.supabaseProjectId,
    supabaseProjectName: entry.state.supabaseProjectName,
    status: "QUEUED",
  });
  entry.projectPhase = "QUEUED";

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

  // Reconcile or another worker may have finished/failed this run in Postgres while cached.
  if (
    !entry.transitionBusy &&
    ACTIVE_CRASH_PHASES.includes(entry.state.phase) &&
    isDatabaseConfigured()
  ) {
    const fresh = await loadPersistedRunState(entry.state.id).catch(() => undefined);
    if (fresh && fresh.phase !== entry.state.phase) {
      entry.state = fresh;
      entry.projectPhase = fresh.phase;
    }
  }

  if (entry.state.phase === "READY" && entry.sandbox && !entry.server && !entry.transitionBusy) {
    if (!entry.startingServerPromise) {
      entry.startingServerPromise = (async () => {
        try {
          const alive = entry.state.previewUrl
            ? await fetch(`${entry.state.previewUrl}/api/health`, {
                signal: AbortSignal.timeout(PREVIEW_PROBE_TIMEOUT_MS),
              })
                .then((r) => r.ok)
                .catch(() => false)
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
    // Do not hold the request for a slow `next start`; the client polls and picks up previewUrl later.
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      entry.startingServerPromise,
      new Promise<void>((resolve) => {
        waitTimer = setTimeout(resolve, PREVIEW_START_WAIT_MS);
      }),
    ]);
    if (waitTimer) clearTimeout(waitTimer);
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
  entry.server = undefined;
  entry.state.confirmDestructive = false;
  entry.state.error = "Cancelled by user.";
  entry.state.finishedAt = Date.now();
  emitRunEvent(entry, "FAILED", entry.state.error);
  await persistFinalState(entry).catch(() => {});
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
    return zodErrorResponse(c, parsed.error);
  }

  if (!parsed.data.confirmed) {
    entry.state.pendingConfirmation = undefined;
    entry.state.pendingFollowUpMode = undefined;
    entry.state.pendingFollowUpPrompt = undefined;
    entry.state.confirmDestructive = false;
    entry.state.error = "Destructive operation cancelled by user.";
    entry.state.finishedAt = Date.now();
    emitRunEvent(entry, "FAILED", entry.state.error);
    await persistFinalState(entry).catch(() => {});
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
  // Single use: valid for the turn this confirmation resumes; the harness clears it when that turn
  // ends and /iterate resets it for every new turn (S5).
  entry.state.confirmDestructive = true;
  entry.state.pendingConfirmation = undefined;
  entry.state.phase = "PLAN";
  await savePersistedRunState(entry.state);

  const supabaseToken = await resolveRunSupabaseToken(c, entry.state.id, session.googleUser.email);
  const followUp = entry.state.pendingFollowUpPrompt || entry.pendingFollowUpPrompt;
  if (followUp) {
    try {
      await resumePausedFollowUp(entry, {
        followUpPrompt: followUp,
        clarificationAnswers: entry.state.clarificationAnswers,
        confirmDestructive: true,
        planApproved: entry.state.planApproved,
        supabaseToken,
      });
    } catch (err) {
      await failTransitionFromError(entry, err, "Follow-up");
      return sandboxErrorResponse(c, err);
    }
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
    return zodErrorResponse(c, parsed.error);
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

  const assetCheck = sanitizeUploadedAssets(parsed.data.assets);
  if (!assetCheck.ok) {
    return c.json({ error: assetCheck.error }, 400);
  }
  const sanitizedAssets = assetCheck.assets ?? [];

  const existingSecrets = await loadEncryptedRunSecrets(id);
  const mergedEnv: Record<string, string> = {
    ...(existingSecrets?.envVars ?? entry.pendingEnvVars ?? {}),
  };
  const mergedDbPass =
    submittedDbPass || existingSecrets?.dbPassword || entry.pendingDbPassword;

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

  const cleanSiteName = parsed.data.siteName?.trim() || sanitizedAnswers.site_name?.trim().slice(0, 60);
  if (cleanSiteName) {
    sanitizedAnswers.site_name = cleanSiteName;
    entry.siteNameProvided = true;
    if (entry.state.appSpec) {
      entry.state.appSpec.appName = cleanSiteName;
    }
  }

  entry.pendingEnvVars = mergedEnv;
  entry.pendingDbPassword = mergedDbPass;
  // Never shrink: keys provisioned by the harness (Supabase URL/keys) are not in the user secrets (E4).
  entry.state.envKeys = Array.from(new Set([...entry.state.envKeys, ...Object.keys(mergedEnv)]));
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
      assetPaths.add(`public/assets/${a.filename}`);
    }
    if (entry.sandbox) {
      await syncUploadedAssetsToSandboxAndStorage({
        sandbox: entry.sandbox,
        assets: sanitizedAssets,
        runId: entry.state.id,
        env: mergedEnv,
      });
    }
    entry.state.assets = Array.from(assetPaths);
  }

  await savePersistedRunState(entry.state);
  await syncProjectRow(id, {
    name: cleanSiteName || undefined,
    design: entry.state.design,
    envKeys: entry.state.envKeys,
    assets: entry.state.assets,
    status: "PLAN",
  });
  entry.projectPhase = "PLAN";

  const supabaseToken = await resolveRunSupabaseToken(c, entry.state.id, session.googleUser.email);

  if (entry.state.pendingFollowUpMode && entry.state.pendingFollowUpPrompt) {
    try {
      await resumePausedFollowUp(entry, {
        followUpPrompt: entry.state.pendingFollowUpPrompt,
        clarificationAnswers: sanitizedAnswers,
        confirmDestructive: entry.state.confirmDestructive,
        planApproved: entry.state.planApproved,
        supabaseToken,
      });
    } catch (err) {
      await failTransitionFromError(entry, err, "Follow-up");
      return sandboxErrorResponse(c, err);
    }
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
      const sandboxEnv = stripPlatformOnlyProvisioningSecrets(mergedEnv);
      if (Object.keys(sandboxEnv).length > 0) {
        await entry.sandbox.writeEnvFiles(sandboxEnv);
      }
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
    return zodErrorResponse(c, parsed.error);
  }

  if (!parsed.data.approved) {
    entry.state.error = "Build cancelled by user during plan review.";
    entry.state.finishedAt = Date.now();
    entry.state.pendingFollowUpMode = undefined;
    entry.state.pendingFollowUpPrompt = undefined;
    entry.state.confirmDestructive = false;
    emitRunEvent(entry, "FAILED", entry.state.error);
    await persistFinalState(entry).catch(() => {});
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
  const supabaseToken = await resolveRunSupabaseToken(c, entry.state.id, session.googleUser.email);

  if (entry.state.pendingFollowUpMode && entry.state.pendingFollowUpPrompt) {
    const googleClientId = applied.mergedEnv[SUPABASE_GOOGLE_CLIENT_ID_KEY]?.trim();
    const googleClientSecret = applied.mergedEnv[SUPABASE_GOOGLE_CLIENT_SECRET_KEY]?.trim();
    if (
      googleClientId &&
      googleClientSecret &&
      entry.state.supabaseProjectId &&
      supabaseToken &&
      (parsed.data.envVars?.[SUPABASE_GOOGLE_CLIENT_ID_KEY] ||
        parsed.data.envVars?.[SUPABASE_GOOGLE_CLIENT_SECRET_KEY])
    ) {
      try {
        await configureSupabaseGoogleOAuth({
          token: supabaseToken,
          projectRef: entry.state.supabaseProjectId,
          clientId: googleClientId,
          clientSecret: googleClientSecret,
        });
        emitRunEvent(entry, "PLAN", "Enabled Google OAuth on Supabase project via Management API.");
      } catch (oauthErr) {
        emitRunEvent(
          entry,
          "PLAN",
          `Warning: Failed to auto-configure Supabase Google OAuth (${redactConnectionSecrets(oauthErr instanceof Error ? oauthErr.message : String(oauthErr))}).`,
        );
      }
    }
    try {
      await resumePausedFollowUp(entry, {
        followUpPrompt: entry.state.pendingFollowUpPrompt,
        clarificationAnswers: entry.state.clarificationAnswers,
        confirmDestructive: entry.state.confirmDestructive,
        planApproved: true,
        supabaseToken,
      });
    } catch (err) {
      await failTransitionFromError(entry, err, "Follow-up");
      return sandboxErrorResponse(c, err);
    }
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
    return zodErrorResponse(c, parsed.error);
  }

  const capped = await creditCapResponse(c, session.googleUser.email);
  if (capped) return capped;

  entry.transitionBusy = true;
  entry.state.phase = "PLAN";
  await savePersistedRunState(entry.state);

  entry.abortController?.abort();
  const ac = new AbortController();
  entry.abortController = ac;
  const tokens = createTokenCoalescer(entry.state.id);
  void Promise.resolve()
    .then(() =>
      createRunner().replan({
        state: entry.state,
        feedback: parsed.data.feedback,
        sandbox: entry.sandbox,
        signal: ac.signal,
        onEvent: (evt, state) => {
          tokens.flush();
          broadcastEvent(entry, evt, state);
        },
        onStreamChunk: (chunk) => tokens.push(chunk),
      }),
    )
    .then(async (state) => {
      tokens.flush();
      if (entry.abortController !== ac) return;
      entry.state = state;
      try {
        await persistFinalState(entry);
      } finally {
        entry.transitionBusy = false;
      }
    })
    .catch(async (err) => {
      tokens.flush();
      if (ac.signal.aborted || entry.abortController !== ac) return;
      // The previous plan is still valid: go back to review instead of failing the run (MD5).
      try {
        const reason = redactConnectionSecrets(err instanceof Error ? err.message : String(err));
        emitRunEvent(
          entry,
          "AWAITING_PLAN_APPROVAL",
          `Plan revision failed: ${reason.slice(0, 300)}. The previous plan is still available for review.`,
        );
        await persistFinalState(entry);
      } catch {
        // best effort
      } finally {
        entry.transitionBusy = false;
      }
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
    return zodErrorResponse(c, parsed.error);
  }

  const capped = await creditCapResponse(c, session.googleUser.email);
  if (capped) return capped;

  entry.transitionBusy = true;
  const supabaseToken = await resolveRunSupabaseToken(c, entry.state.id, session.googleUser.email);

  // Reuse a live sandbox, or restore the snapshot into a new one (with the Supabase runtime env).
  let rehydrated = false;
  let runtimeEnv: Record<string, string> | undefined;
  try {
    ({ rehydrated, runtimeEnv } = await ensureLiveSandbox(entry, { supabaseToken }));
  } catch (err) {
    entry.transitionBusy = false;
    await savePersistedRunState(entry.state).catch(() => {});
    return sandboxErrorResponse(c, err);
  }

  entry.pendingFollowUpPrompt = parsed.data.prompt;
  entry.pendingTurnRequirePlanApproval = parsed.data.requirePlanApproval;
  entry.state.pendingFollowUpPrompt = parsed.data.prompt;
  entry.state.pendingFollowUpMode = true;
  entry.state.planApproved = false;
  entry.state.clarificationAnswers = undefined;
  entry.state.clarifyingQuestions = undefined;
  // A destructive confirmation never carries over into a new turn (S5).
  entry.state.confirmDestructive = false;
  entry.state.phase = "PREFLIGHT";
  await savePersistedRunState(entry.state);

  launchIterateExecution(entry, {
    followUpPrompt: parsed.data.prompt,
    confirmDestructive: false,
    interactiveMode: true,
    supabaseToken,
    requirePlanApproval: parsed.data.requirePlanApproval,
    intent: parsed.data.mode ?? "auto",
    runtimeEnv,
  });

  return c.json({ ok: true, status: "ITERATING", rehydrated }, 202);
});

runsRoute.post("/:id/retry", async (c) => {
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
  if (entry.state.phase !== "FAILED") {
    return c.json({ error: "Only failed builds can be resumed." }, 400);
  }

  const capped = await creditCapResponse(c, session.googleUser.email);
  if (capped) return capped;

  entry.transitionBusy = true;
  const supabaseToken = await resolveRunSupabaseToken(c, entry.state.id, session.googleUser.email);
  const secrets = await loadEncryptedRunSecrets(entry.state.id);
  const envVars = secrets?.envVars ?? entry.pendingEnvVars ?? {};
  const dbPass = secrets?.dbPassword ?? entry.pendingDbPassword;

  const hasSnapshot =
    !entry.sandbox && Boolean(await loadSnapshotMetadata(id).catch(() => undefined));
  if (entry.sandbox || hasSnapshot) {
    let rehydrated = false;
    let runtimeEnv: Record<string, string> | undefined;
    try {
      ({ rehydrated, runtimeEnv } = await ensureLiveSandbox(entry, { supabaseToken }));
    } catch (err) {
      entry.transitionBusy = false;
      await savePersistedRunState(entry.state).catch(() => {});
      return sandboxErrorResponse(c, err);
    }

    const plannedRoutes = entry.state.appSpec?.routes?.length
      ? ` Implement all planned routes (replacing src/app/page.tsx if still the base template): ${entry.state.appSpec.routes.join(", ")}.`
      : "";
    const resumePrompt =
      entry.state.pendingFollowUpPrompt ||
      entry.pendingFollowUpPrompt ||
      `Resume and complete building the app for: "${entry.state.prompt}".${plannedRoutes} Fix any remaining TypeScript or build errors and verify the app runs cleanly.`;
    entry.state.error = undefined;
    entry.state.finishedAt = undefined;
    entry.state.confirmDestructive = false;
    if (entry.state.appSpec) entry.state.planApproved = true;
    entry.state.phase = "GENERATE_CODE";
    await savePersistedRunState(entry.state);

    launchIterateExecution(entry, {
      followUpPrompt: resumePrompt,
      clarificationAnswers: entry.state.clarificationAnswers,
      confirmDestructive: false,
      planApproved: Boolean(entry.state.appSpec),
      interactiveMode: true,
      supabaseToken,
      requirePlanApproval: false,
      intent: entry.state.appSpec ? "feature" : "edit",
      runtimeEnv,
    });

    return c.json({ ok: true, status: "RESUMING", rehydrated }, 202);
  }

  entry.state.error = undefined;
  entry.state.finishedAt = undefined;
  entry.state.phase = entry.state.appSpec && entry.state.planApproved ? "PROVISION_DB" : "PLAN";
  await savePersistedRunState(entry.state);

  launchRunExecution(entry, {
    prompt: entry.state.prompt,
    design: entry.state.design,
    envVars,
    assets: entry.pendingAssets,
    supabaseProjectId: entry.state.supabaseProjectId,
    supabaseProjectName: entry.state.supabaseProjectName,
    supabaseDbPassword: dbPass,
    supabaseToken: supabaseToken ?? entry.pendingSupabaseToken,
    clarificationAnswers: entry.state.clarificationAnswers,
    confirmDestructive: false,
    requirePlanApproval: false,
    requireDbSetup: false,
    dbSetupCompleted: entry.state.dbSetupCompleted ?? true,
    siteNameProvided: entry.siteNameProvided,
    planApproved: Boolean(entry.state.appSpec && entry.state.planApproved),
  });

  return c.json({ ok: true, status: "RESUMING", rehydrated: false }, 202);
});

runsRoute.post("/:id/migrate", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const entry = await getOrLoadRun(c.req.param("id"), session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }
  if (entry.transitionBusy) {
    return c.json(
      { error: "A build or follow-up is running. Wait for it to finish before applying migrations." },
      409,
    );
  }

  const body = await c.req.json().catch(() => ({}));
  const parsed = MigrateSchema.safeParse(body ?? {});
  if (!parsed.success) {
    return zodErrorResponse(c, parsed.error);
  }
  const allowDestructive = parsed.data.allowDestructive === true;
  if (allowDestructive && (parsed.data.confirmationPhrase ?? "").trim() !== MIGRATE_DESTRUCTIVE_PHRASE) {
    return c.json(
      {
        error: `Destructive migrations can delete data. Type "${MIGRATE_DESTRUCTIVE_PHRASE}" exactly to proceed.`,
        code: "CONFIRMATION_REQUIRED",
      },
      400,
    );
  }

  entry.transitionBusy = true;
  try {
    const supabaseToken = await resolveRunSupabaseToken(c, entry.state.id, session.googleUser.email);
    try {
      await ensureLiveSandbox(entry, { supabaseToken });
    } catch (err) {
      return sandboxErrorResponse(c, err);
    }
    const sandbox = entry.sandbox!;

    const files = await sandbox.listFiles();
    const hasPrismaSchema = files.includes("prisma/schema.prisma");
    // Follow-ups write numbered migrations (001_init.sql, 002_<slug>.sql, ...) and the harness
    // runs only the newest file per turn, so a manual retry re-applies the newest file.
    const latestMigration = files
      .filter((p) => /^supabase\/migrations\/\d{3}_[^/]+\.sql$/.test(p))
      .sort()
      .pop();
    const sql = latestMigration ? await sandbox.readFile(latestMigration).catch(() => "") : "";

    if (!hasPrismaSchema && !sql.trim()) {
      return c.json({ error: "No prisma/schema.prisma or SQL migration found in sandbox" }, 404);
    }

    try {
      if (hasPrismaSchema) {
        const pushArgv = allowDestructive
          ? ["npx", "prisma", "db", "push", "--accept-data-loss"]
          : ["npx", "prisma", "db", "push"];
        const pushRes = await sandbox.execArgv(pushArgv, { timeoutMs: 60_000 });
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
  } finally {
    entry.transitionBusy = false;
  }
});

/** Sequence number of an event id `${runId}-${n}`; undefined when it does not have that shape. */
function eventSequence(eventId: string | undefined, runId: string): number | undefined {
  if (!eventId || !eventId.startsWith(`${runId}-`)) return undefined;
  const n = Number(eventId.slice(runId.length + 1));
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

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
  const lastEventHeader = c.req.header("Last-Event-ID") ?? c.req.query("lastEventId");

  const response = streamSSE(c, async (stream) => {
    const history = entry.state.events;
    const seqOf = (evt: RunEvent, index: number) => eventSequence(evt.id, runId) ?? index + 1;
    const maxSeq = history.reduce((m, evt, i) => Math.max(m, seqOf(evt, i)), 0);
    // A client id beyond what this server knows (events lost in a crash) must not hide new events.
    let lastSent = Math.min(eventSequence(lastEventHeader, runId) ?? 0, maxSeq);

    let settled = false;
    let replaying = true;
    const buffered: string[] = [];
    let chain: Promise<void> = Promise.resolve();
    let resolveDone: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let unsubscribe: (() => void) | undefined;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      if (heartbeat) clearInterval(heartbeat);
      entry.activeStreams = Math.max(0, entry.activeStreams - 1);
      resolveDone();
    };

    // All writes go through one chain so replayed, live and heartbeat writes never interleave.
    const enqueue = (fn: () => Promise<unknown>) => {
      chain = chain
        .then(async () => {
          if (!settled) await fn();
        })
        .catch(() => cleanup());
      return chain;
    };

    const writePhaseEvent = async (evt: RunEvent, seq: number) => {
      if (seq <= lastSent) return;
      lastSent = seq;
      const id = evt.id ?? `${runId}-${seq}`;
      // The id is also in the payload: the client de-duplicates stream events against refreshed state.
      await stream.writeSSE({ id, event: evt.phase, data: JSON.stringify({ ...evt, id }) });
    };

    const writeDone = async (phase: RunPhase, previewUrl?: string) => {
      await stream.writeSSE({
        event: "DONE",
        data: JSON.stringify({ phase, previewUrl }),
      });
    };

    const handleLive = (rawPayload: string) =>
      enqueue(async () => {
        const msg = JSON.parse(rawPayload) as BusEnvelope;
        if (msg.kind === "token") {
          await stream.writeSSE({ event: "TOKEN", data: JSON.stringify(msg.chunk) });
          return;
        }
        if (msg.kind === "phase") {
          await writePhaseEvent(msg.event, eventSequence(msg.event.id, runId) ?? lastSent + 1);
          if (msg.phase === "READY" || msg.phase === "FAILED") {
            await writeDone(msg.phase, msg.previewUrl);
            cleanup();
          }
        }
      });

    entry.activeStreams += 1;
    stream.onAbort(cleanup);
    // Subscribe before replaying so nothing published in between is lost; duplicates are skipped by id.
    unsubscribe = runEventBus.subscribe(runId, (raw) => {
      if (replaying) buffered.push(raw);
      else void handleLive(raw);
    });

    history.forEach((evt, i) => {
      void enqueue(() => writePhaseEvent(evt, seqOf(evt, i)));
    });

    const phaseNow = entry.state.phase;
    if ((phaseNow === "READY" || phaseNow === "FAILED") && !entry.transitionBusy) {
      void enqueue(async () => {
        await writeDone(phaseNow, entry.state.previewUrl);
        cleanup();
      });
    } else {
      replaying = false;
      for (const raw of buffered.splice(0)) void handleLive(raw);
      heartbeat = setInterval(() => {
        void enqueue(async () => {
          if (
            !entry.transitionBusy &&
            ACTIVE_CRASH_PHASES.includes(entry.state.phase) &&
            isDatabaseConfigured()
          ) {
            const fresh = await loadPersistedRunState(runId).catch(() => undefined);
            if (fresh && fresh.phase !== entry.state.phase) {
              entry.state = fresh;
              entry.projectPhase = fresh.phase;
              if (fresh.phase === "READY" || fresh.phase === "FAILED") {
                const lastEvt = fresh.events[fresh.events.length - 1];
                if (lastEvt) {
                  await writePhaseEvent(lastEvt, eventSequence(lastEvt.id, runId) ?? lastSent + 1);
                }
                await writeDone(fresh.phase, fresh.previewUrl);
                cleanup();
                return;
              }
            }
          }
          await stream.write(": ping\n\n");
        });
      }, streamHeartbeatMs);
    }

    await chain;
    await done;
  });
  // `no-transform` stops proxies (the Next.js `/api` rewrite) from compressing and buffering events.
  // Set on the context too: middleware that rebuilds the response re-applies the context headers.
  for (const [name, value] of [
    ["Cache-Control", "no-cache, no-transform"],
    ["X-Accel-Buffering", "no"],
  ] as const) {
    c.header(name, value);
    response.headers.set(name, value);
  }
  return response;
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
    return zodErrorResponse(c, parsed.error);
  }

  const targetHash = parsed.data.commitHash;
  const sandbox = entry.sandbox;
  entry.transitionBusy = true;
  const startedAtMs = Date.now();

  try {
    await entry.server?.stop().catch(() => {});
    entry.server = undefined;

    await sandbox.gitRollback(targetHash);
    const files = await sandbox.listFiles();
    if (files.includes("prisma/schema.prisma")) {
      await sandbox.execArgv(["npx", "prisma", "generate"], { timeoutMs: 60_000 });
    }
    const buildRes = await sandbox.execArgv(["npm", "run", "build"], { timeoutMs: 120_000 });

    if (buildRes.exitCode !== 0) {
      const errMsg = redactConnectionSecrets(`${buildRes.stdout}\n${buildRes.stderr}`.trim()).slice(0, 500);
      entry.state.error = `Rolled back to ${targetHash.slice(0, 7)}, but build failed: ${errMsg}`;
      entry.state.previewUrl = undefined;
      await captureSandboxSnapshot(id, sandbox, targetHash).catch(() => {});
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
      emitRunEvent(entry, "FAILED", entry.state.error);
      return c.json({ ok: true, commitHash: targetHash, rebuilt: false, error: errMsg });
    }

    entry.server = await sandbox.startServer();
    entry.state.previewUrl = entry.server.previewUrl;
    entry.state.error = undefined;
    entry.state.finishedAt = Date.now();

    const snap = await captureSandboxSnapshot(id, sandbox, targetHash).catch(() => undefined);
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
    emitRunEvent(
      entry,
      "READY",
      `Rolled back workspace to checkpoint ${targetHash.slice(0, 7)} and restarted preview.`,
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
    await persistFinalState(entry).catch(() => {});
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

  // Slim by default (no prompts, messages, tool args/output); the database query skips them too.
  const spans = await listTraceSpans(id);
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

runsRoute.get("/:id/env-export", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }

  const supabaseToken = await resolveRunSupabaseToken(c, id, session.googleUser.email);
  const { runtimeEnv } = await resolveRunRuntimeEnv(entry, {
    supabaseToken,
    warnEvent: "run.env_export_supabase_failed",
  });
  const exportEnv = stripPlatformOnlyProvisioningSecrets(runtimeEnv);
  delete exportEnv.SUPABASE_DB_PASSWORD;

  const content = serializeEnvFile(exportEnv);
  if (!content) {
    return c.json({ error: "No environment variables configured for this project yet." }, 404);
  }

  return c.body(content, 200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Disposition": 'attachment; filename=".env.local"',
    "Cache-Control": "no-store, private",
    "X-Content-Type-Options": "nosniff",
  });
});

runsRoute.post("/:id/wake", async (c) => {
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

  entry.transitionBusy = true;
  const supabaseToken = await resolveRunSupabaseToken(c, id, session.googleUser.email);
  void (async () => {
    try {
      entry.state.error = undefined;
      entry.state.previewUrl = undefined;
      emitRunEvent(entry, "BOOT_SANDBOX", "Waking preview sandbox...");
      const { rehydrated } = await ensureLiveSandbox(entry, {
        supabaseToken,
        onStatus: (msg) => emitRunEvent(entry, "BOOT_SANDBOX", msg),
      });
      if (!entry.sandbox) {
        throw new Error("Sandbox failed to boot");
      }
      if (!rehydrated) {
        await syncMissingSnapshotDeps(entry.sandbox, (msg) =>
          emitRunEvent(entry, "BOOT_SANDBOX", msg),
        );
      }

      const pkgText = await entry.sandbox.readFile("package.json").catch(() => null);
      if (!buildHasPrismaGenerate(pkgText)) {
        const schema = await entry.sandbox.readFile("prisma/schema.prisma").catch(() => null);
        if (schema) {
          emitRunEvent(entry, "BOOT_SANDBOX", "Generating Prisma client...");
          await entry.sandbox.execArgv(["npx", "prisma", "generate"], { timeoutMs: 60_000 });
        }
      }

      emitRunEvent(entry, "BOOT_SANDBOX", "Building preview bundle...");
      const buildRes = await entry.sandbox.execArgv(["npm", "run", "build"], {
        timeoutMs: 120_000,
        env: { NEXTAI_SKIP_BUILD_TYPECHECK: "1" },
      });
      if (buildRes.exitCode !== 0) {
        const tail = `${buildRes.stdout}\n${buildRes.stderr}`.trim().slice(-600);
        throw new Error(`Build failed while waking preview: ${tail || `exit ${buildRes.exitCode}`}`);
      }

      emitRunEvent(entry, "BOOT_SANDBOX", "Starting live preview server...");
      entry.server = await entry.sandbox.startServer();
      entry.state.previewUrl = entry.server.previewUrl;
      entry.state.sandboxState = "RUNNING";
      entry.state.error = undefined;
      emitRunEvent(entry, "READY", `Live preview is awake at ${entry.state.previewUrl}.`);
      await persistFinalState(entry);
    } catch (err) {
      const msg = redactConnectionSecrets(err instanceof Error ? err.message : String(err));
      // Tear down the failed sandbox so an orphaned task with dead :3000 doesn't stay billing.
      const broken = entry.sandbox;
      entry.sandbox = undefined;
      entry.server = undefined;
      entry.state.previewUrl = undefined;
      entry.state.sandboxState = "DESTROYED";
      entry.state.error = `Wake preview failed: ${msg}`;
      await broken?.destroy().catch(() => {});
      emitRunEvent(entry, "FAILED", entry.state.error);
      await persistFinalState(entry).catch(() => {});
    } finally {
      entry.transitionBusy = false;
    }
  })();

  return c.json({ ok: true, status: "WAKING" }, 202);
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
    return c.json({ files: files.filter(isSnapshotPathAllowed), source: "sandbox" });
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
  if (!isSnapshotPathAllowed(path)) {
    return c.json({ error: "This file cannot be viewed." }, 403);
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

/** Reads every publishable file from a live sandbox (text in one batch, binaries one by one). */
export async function collectSandboxFilesForPublish(sandbox: SandboxInstance): Promise<{
  files: RepoFilePayload[];
  textFiles: Array<{ path: string; content: string }>;
}> {
  const paths = (await sandbox.listFiles()).filter(isSnapshotPathAllowed);
  const binaryPaths = paths.filter((p) => BINARY_EXT_RE.test(p));
  const textPaths = paths.filter((p) => !BINARY_EXT_RE.test(p));
  const files: RepoFilePayload[] = [];
  const textFiles: Array<{ path: string; content: string }> = [];

  const texts = await sandbox.readFiles(textPaths);
  for (const t of texts) {
    if (t.content === null) continue;
    textFiles.push({ path: t.path, content: t.content });
    files.push({ path: t.path, content: t.content, encoding: "utf-8" });
  }
  for (const path of binaryPaths) {
    const buf = await sandbox.readFileBuffer(path).catch(() => undefined);
    if (buf) files.push({ path, content: buf.toString("base64"), encoding: "base64" });
  }
  return { files, textFiles };
}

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
  if (entry.transitionBusy) {
    return c.json({ error: "Run transition already in progress" }, 409);
  }
  if (!session.githubToken) {
    return c.json({ error: "GitHub not connected" }, 401);
  }

  const body = await c.req.json().catch(() => ({}));
  const parsed = PublishSchema.safeParse(body ?? {});
  if (!parsed.success) {
    return zodErrorResponse(c, parsed.error);
  }
  const project = await getProjectByRunId(id).catch(() => undefined);
  const repoName =
    parsed.data.repoName ||
    project?.githubRepoName ||
    `${(entry.state.appSpec?.appName ?? "nextai-app").replace(/[^A-Za-z0-9._-]+/g, "-")}-${id.slice(-4)}`;
  // All generated repositories are private-only.

  let files: RepoFilePayload[] = [];
  let textFilesForScan: Array<{ path: string; content: string }> = [];

  if (entry.sandbox) {
    // Capture durable snapshot before publishing & destroying sandbox
    await captureSandboxSnapshot(
      id,
      entry.sandbox,
      entry.state.checkpoints[entry.state.checkpoints.length - 1],
    ).catch(() => {});
    ({ files, textFiles: textFilesForScan } = await collectSandboxFilesForPublish(entry.sandbox));
  } else {
    const snapFiles: SnapshotFileEntry[] | undefined = await loadSnapshotFiles(id);
    if (!snapFiles || snapFiles.length === 0) {
      return c.json({ error: "Run sandbox and snapshot not found" }, 404);
    }
    for (const f of snapFiles) {
      if (!isSnapshotPathAllowed(f.path)) continue;
      if (f.encoding === "utf-8") {
        textFilesForScan.push({ path: f.path, content: f.content });
      }
      files.push({ path: f.path, content: f.content, encoding: f.encoding });
    }
  }

  const violations = scanFilesBeforePush(entry.state, textFilesForScan);
  if (violations.length > 0) {
    return c.json(
      {
        error: `Pre-push guardrail failed: ${violations.length} issue(s) must be fixed before publishing.`,
        details: violations,
        violations,
      },
      400,
    );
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
        });

    const vercelDeployUrl = buildVercelCloneUrl(repoUrl, repoName, entry.state.envKeys);

    await updateProjectByRunId(id, {
      repoUrl,
      vercelDeployUrl,
      githubVisibility: "private",
      status: "DEPLOYED",
    });
    entry.projectPhase = "DEPLOYED";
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
