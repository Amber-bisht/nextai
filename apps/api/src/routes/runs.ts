import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { MultiModelRouter } from "../harness/router";
import {
  AppSpecSchema,
  HarnessRunner,
  type RunEvent,
  type RunState,
  type UploadedAsset,
} from "../harness/state-machine";
import { DesignPreferencesSchema, type DesignPreferences } from "../harness/preflight";
import {
  redactConnectionSecrets,
  sanitizeEnvVars,
  scanAntiLegacyAndSecrets,
} from "../harness/guardrails";
import { createSandboxProvider, type RunningServer, type SandboxInstance } from "../infra/sandbox";
import { getSession } from "../infra/session";
import {
  buildSupabasePostgresUrls,
  getSupabaseProject,
  runSupabaseSql,
  verifyPostgresConnection,
} from "../infra/supabase";
import { buildVercelCloneUrl, createRepoAndPush, type RepoFilePayload } from "../infra/github";
import { updateProjectByRunId } from "../infra/projects";
import {
  deletePersistedRunState,
  loadEncryptedRunSecrets,
  loadPersistedRunState,
  saveEncryptedRunSecrets,
  savePersistedRunState,
} from "../infra/runs-store";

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
  envVars: z.record(z.string()).optional(),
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
  envVars: z.record(z.string()).optional(),
});

const ConfirmSchema = z.object({
  confirmed: z.boolean(),
  confirmationPhrase: z.string().optional(),
});

const ApprovePlanSchema = z.object({
  approved: z.boolean(),
  appSpec: AppSpecSchema.optional(),
});

const ReplanSchema = z.object({
  feedback: z.string().min(2).max(2000),
});

const ResumeClarifySchema = z.object({
  answers: z.record(z.string()),
  envVars: z.record(z.string()).optional(),
  design: DesignPreferencesSchema.optional(),
  siteName: z.string().min(2).max(60).optional(),
  assets: z.array(UploadedAssetSchema).max(5).optional(),
});

const IterateSchema = z.object({
  prompt: z.string().min(3).max(4000),
  confirmDestructive: z.boolean().optional(),
});

const BINARY_EXT_RE = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|eot|pdf|zip|mp4|mp3)$/i;

interface StoredRun {
  state: RunState;
  sandbox?: SandboxInstance;
  server?: RunningServer;
  pendingEnvVars?: Record<string, string>;
  pendingAssets?: UploadedAsset[];
  pendingSupabaseToken?: string;
  pendingDbPassword?: string;
  pendingFollowUpPrompt?: string;
  siteNameProvided?: boolean;
  listeners: Set<(event: RunEvent, state: RunState) => void>;
}

const runStore = new Map<string, StoredRun>();
const sandboxProvider = createSandboxProvider();

async function getOrLoadRun(runId: string, ownerEmail: string): Promise<StoredRun | undefined> {
  let entry = runStore.get(runId);
  if (!entry) {
    const persisted = await loadPersistedRunState(runId);
    if (!persisted) return undefined;
    const encryptedSecrets = await loadEncryptedRunSecrets(runId);
    const rehydratedSandbox =
      persisted.workDir && sandboxProvider.rehydrate
        ? sandboxProvider.rehydrate(runId, persisted.workDir) ?? undefined
        : undefined;
    entry = {
      state: persisted,
      sandbox: rehydratedSandbox,
      pendingEnvVars: encryptedSecrets?.envVars,
      pendingDbPassword: encryptedSecrets?.dbPassword,
      pendingFollowUpPrompt: persisted.pendingFollowUpPrompt,
      listeners: new Set(),
    };
    runStore.set(runId, entry);
  } else if (!entry.pendingEnvVars && !entry.pendingDbPassword) {
    const encryptedSecrets = await loadEncryptedRunSecrets(runId);
    if (encryptedSecrets) {
      entry.pendingEnvVars = encryptedSecrets.envVars;
      entry.pendingDbPassword = encryptedSecrets.dbPassword;
    }
  }
  if (entry.state.ownerEmail && entry.state.ownerEmail !== ownerEmail) {
    return undefined;
  }
  return entry;
}

function broadcastEvent(entry: StoredRun, evt: RunEvent, state: RunState) {
  entry.state = state;
  void savePersistedRunState(state).catch(() => {});
  void updateProjectByRunId(state.id, { status: state.phase }).catch(() => {});
  for (const listener of entry.listeners) {
    listener(evt, state);
  }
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
  const runner = new HarnessRunner(new MultiModelRouter(), sandboxProvider);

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
      onEvent: (evt, state) => {
        broadcastEvent(entry, evt, state);
      },
    })
    .then(async ({ state, sandbox, server }) => {
      entry.state = state;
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
  },
) {
  if (!entry.sandbox) return;
  const runner = new HarnessRunner(new MultiModelRouter(), sandboxProvider);
  void runner
    .iterate({
      state: entry.state,
      sandbox: entry.sandbox,
      followUpPrompt: params.followUpPrompt,
      clarificationAnswers: params.clarificationAnswers,
      confirmDestructive: params.confirmDestructive,
      planApproved: params.planApproved,
      interactiveMode: params.interactiveMode ?? true,
      onEvent: (evt, state) => broadcastEvent(entry, evt, state),
    })
    .then(async ({ state, server }) => {
      entry.state = state;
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
    });
}

async function upsertSandboxEnvKeys(
  sandbox: SandboxInstance,
  extraEnv: Record<string, string>,
): Promise<void> {
  const entries = Object.entries(extraEnv);
  if (entries.length === 0) return;

  for (const filename of [".env", ".env.example"] as const) {
    const existing = await sandbox.readFile(filename).catch(() => "");
    const lines = existing ? existing.split(/\r?\n/) : [];
    const seen = new Set<string>();
    const nextLines = lines.map((line) => {
      const idx = line.indexOf("=");
      if (idx <= 0) return line;
      const key = line.slice(0, idx).trim();
      if (!(key in extraEnv)) return line;
      seen.add(key);
      return `${key}=${filename === ".env" ? JSON.stringify(extraEnv[key]) : ""}`;
    });
    for (const [key, val] of entries) {
      if (!seen.has(key)) {
        nextLines.push(`${key}=${filename === ".env" ? JSON.stringify(val) : ""}`);
      }
    }
    await sandbox.writeFile(filename, `${nextLines.filter((l, i, arr) => i < arr.length - 1 || l !== "").join("\n")}\n`);
  }
}

export async function startHarnessRun(params: {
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
  const runId = `run-${crypto.randomUUID().slice(0, 8)}`;
  const cleanEnv = sanitizeEnvVars(params.envVars);
  const dbPass = params.supabaseDbPassword?.trim() || cleanEnv.SUPABASE_DB_PASSWORD;
  delete cleanEnv.SUPABASE_DB_PASSWORD;

  const dbSetupCompleted =
    params.dbSetupCompleted ??
    Boolean(!params.requireDbSetup || params.supabaseProjectId || cleanEnv.DATABASE_URL);

  const initialState: RunState = {
    id: runId,
    ownerEmail: params.ownerEmail,
    prompt: params.prompt,
    phase: params.requireDbSetup && !dbSetupCompleted ? "AWAITING_DB_SETUP" : "QUEUED",
    design: params.design,
    envKeys: Object.keys(cleanEnv),
    assets: (params.assets ?? []).map((a) => `public/assets/${a.filename}`),
    confirmDestructive: params.confirmDestructive,
    requirePlanApproval: params.requirePlanApproval,
    requireDbSetup: params.requireDbSetup,
    dbSetupCompleted,
    supabaseProjectId: params.supabaseProjectId,
    supabaseProjectName: params.supabaseProjectName,
    checkpoints: [],
    attempts: [],
    totalTokens: 0,
    startedAt: Date.now(),
    events: [],
  };

  const entry: StoredRun = {
    state: initialState,
    pendingEnvVars: cleanEnv,
    pendingAssets: params.assets,
    pendingSupabaseToken: params.supabaseToken,
    pendingDbPassword: dbPass,
    siteNameProvided: params.siteNameProvided,
    listeners: new Set(),
  };
  runStore.set(runId, entry);
  await savePersistedRunState(initialState);
  if (Object.keys(cleanEnv).length > 0 || dbPass) {
    await saveEncryptedRunSecrets(runId, {
      envVars: cleanEnv,
      dbPassword: dbPass,
    });
  }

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

export const runsRoute = new Hono();

runsRoute.post("/", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = CreateRunSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  let cleanEnv: Record<string, string> = {};
  try {
    cleanEnv = sanitizeEnvVars(parsed.data.envVars);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Invalid envVars" }, 400);
  }

  const runId = await startHarnessRun({
    ownerEmail: session.googleUser.email,
    prompt: parsed.data.prompt,
    design: parsed.data.design,
    supabaseProjectId: parsed.data.supabaseProjectId,
    supabaseProjectName: parsed.data.supabaseProjectName,
    supabaseDbPassword: parsed.data.supabaseDbPassword,
    supabaseToken: session.supabaseToken,
    envVars: cleanEnv,
    assets: parsed.data.assets,
    confirmDestructive: parsed.data.confirmDestructive,
    requirePlanApproval: parsed.data.requirePlanApproval ?? true,
    requireDbSetup: parsed.data.requireDbSetup ?? false,
    interactiveMode: parsed.data.interactiveMode ?? true,
  });

  return c.json({ runId, status: "QUEUED" }, 202);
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
  if (entry.state.phase !== "AWAITING_DB_SETUP") {
    return c.json({ error: "Run is not awaiting database setup" }, 400);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = DbConfigSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  let extraEnv: Record<string, string> = {};
  try {
    extraEnv = sanitizeEnvVars(parsed.data.envVars);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Invalid envVars" }, 400);
  }

  const submittedDbPass =
    parsed.data.dbPassword?.trim() || extraEnv.SUPABASE_DB_PASSWORD?.trim();
  delete extraEnv.SUPABASE_DB_PASSWORD;

  const prevSecrets = await loadEncryptedRunSecrets(id);
  const mergedEnv: Record<string, string> = {
    ...(prevSecrets?.envVars ?? entry.pendingEnvVars ?? {}),
    ...extraEnv,
  };

  let finalDbPass: string | undefined =
    submittedDbPass || prevSecrets?.dbPassword || entry.pendingDbPassword;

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
      await verifyPostgresConnection(dbUrl);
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
    if (session.supabaseToken && finalDbPass) {
      try {
        const proj = await getSupabaseProject(session.supabaseToken, projectId).catch(() => null);
        if (proj?.status === "ACTIVE_HEALTHY" || parsed.data.mode === "existing") {
          const { DATABASE_URL } = await buildSupabasePostgresUrls({
            token: session.supabaseToken,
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
    supabaseToken: session.supabaseToken ?? entry.pendingSupabaseToken,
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

  // If API restarted and sandbox still exists for a READY run, restore live preview server
  if (entry.state.phase === "READY" && entry.sandbox && !entry.server) {
    try {
      const alive = entry.state.previewUrl
        ? await fetch(`${entry.state.previewUrl}/api/health`).then((r) => r.ok).catch(() => false)
        : false;
      if (!alive) {
        entry.server = await entry.sandbox.startServer();
        entry.state.previewUrl = entry.server.previewUrl;
        await savePersistedRunState(entry.state);
      }
    } catch {
      // Leave previewUrl absent if server cannot restart
    }
  }

  return c.json(entry.state);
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
  if (entry.state.phase !== "AWAITING_CONFIRMATION" || !entry.state.pendingConfirmation) {
    return c.json({ error: "Run is not awaiting destructive confirmation" }, 400);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = ConfirmSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  if (!parsed.data.confirmed) {
    entry.state.pendingConfirmation = undefined;
    entry.state.error = "Destructive operation cancelled by user.";
    entry.state.finishedAt = Date.now();
    broadcastEvent(
      entry,
      {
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

  entry.state.confirmDestructive = true;
  entry.state.pendingConfirmation = undefined;

  const followUp = entry.state.pendingFollowUpPrompt || entry.pendingFollowUpPrompt;
  if (followUp && entry.sandbox) {
    launchIterateExecution(entry, {
      followUpPrompt: followUp,
      clarificationAnswers: entry.state.clarificationAnswers,
      confirmDestructive: true,
      planApproved: entry.state.planApproved,
      interactiveMode: true,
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
    supabaseToken: session.supabaseToken ?? entry.pendingSupabaseToken,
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

  const existingSecrets = await loadEncryptedRunSecrets(id);
  const mergedEnv: Record<string, string> = {
    ...(existingSecrets?.envVars ?? entry.pendingEnvVars ?? {}),
    ...extraEnv,
  };
  const mergedDbPass =
    submittedDbPass || existingSecrets?.dbPassword || entry.pendingDbPassword;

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

  if (parsed.data.assets && parsed.data.assets.length > 0) {
    const byName = new Map<string, UploadedAsset>();
    for (const a of entry.pendingAssets ?? []) byName.set(a.filename, a);
    for (const a of parsed.data.assets) byName.set(a.filename, a);
    entry.pendingAssets = Array.from(byName.values());

    const assetPaths = new Set(entry.state.assets);
    for (const a of parsed.data.assets) {
      const targetPath = `public/assets/${a.filename}`;
      assetPaths.add(targetPath);
      if (entry.sandbox) {
        await entry.sandbox.writeFileBuffer(targetPath, Buffer.from(a.base64, "base64"));
      }
    }
    entry.state.assets = Array.from(assetPaths);
  }

  if (entry.sandbox && Object.keys(extraEnv).length > 0) {
    await upsertSandboxEnvKeys(entry.sandbox, extraEnv);
  }

  await savePersistedRunState(entry.state);
  await updateProjectByRunId(id, {
    name: cleanSiteName || undefined,
    design: entry.state.design,
    envKeys: entry.state.envKeys,
    assets: entry.state.assets,
  });

  if (entry.state.pendingFollowUpMode && entry.state.pendingFollowUpPrompt && entry.sandbox) {
    launchIterateExecution(entry, {
      followUpPrompt: entry.state.pendingFollowUpPrompt,
      clarificationAnswers: sanitizedAnswers,
      confirmDestructive: entry.state.confirmDestructive,
      planApproved: entry.state.planApproved,
      interactiveMode: true,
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
    supabaseToken: session.supabaseToken ?? entry.pendingSupabaseToken,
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
  if (entry.state.phase !== "AWAITING_PLAN_APPROVAL") {
    return c.json({ error: "Run is not awaiting plan approval" }, 400);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = ApprovePlanSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  if (!parsed.data.approved) {
    entry.state.error = "Build cancelled by user during plan review.";
    entry.state.finishedAt = Date.now();
    entry.state.pendingFollowUpMode = undefined;
    entry.state.pendingFollowUpPrompt = undefined;
    broadcastEvent(
      entry,
      {
        timestamp: new Date().toISOString(),
        phase: "FAILED",
        message: entry.state.error,
      },
      entry.state,
    );
    return c.json({ ok: true, state: entry.state });
  }

  if (parsed.data.appSpec) {
    entry.state.appSpec = parsed.data.appSpec;
  }
  entry.state.planApproved = true;
  await savePersistedRunState(entry.state);

  if (entry.state.pendingFollowUpMode && entry.state.pendingFollowUpPrompt && entry.sandbox) {
    launchIterateExecution(entry, {
      followUpPrompt: entry.state.pendingFollowUpPrompt,
      clarificationAnswers: entry.state.clarificationAnswers,
      confirmDestructive: entry.state.confirmDestructive,
      planApproved: true,
      interactiveMode: true,
    });
    return c.json({ ok: true, status: "PLAN_APPROVED" });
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
    supabaseToken: session.supabaseToken ?? entry.pendingSupabaseToken,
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
  if (entry.state.phase !== "AWAITING_PLAN_APPROVAL") {
    return c.json({ error: "Run is not awaiting plan approval" }, 400);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = ReplanSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  const runner = new HarnessRunner(new MultiModelRouter(), sandboxProvider);
  void runner
    .replan({
      state: entry.state,
      feedback: parsed.data.feedback,
      onEvent: (evt, state) => broadcastEvent(entry, evt, state),
    })
    .then(async (state) => {
      entry.state = state;
      await savePersistedRunState(state);
      await updateProjectByRunId(state.id, { status: state.phase });
    });

  return c.json({ ok: true, status: "REPLANNING" }, 202);
});

runsRoute.post("/:id/iterate", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const entry = await getOrLoadRun(c.req.param("id"), session.googleUser.email);
  if (!entry?.sandbox) {
    return c.json({ error: "Sandbox not available for iteration" }, 404);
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

  await entry.server?.stop().catch(() => {});
  entry.server = undefined;
  entry.pendingFollowUpPrompt = parsed.data.prompt;
  entry.state.pendingFollowUpPrompt = parsed.data.prompt;
  entry.state.pendingFollowUpMode = true;
  entry.state.planApproved = false;
  entry.state.clarificationAnswers = undefined;
  entry.state.clarifyingQuestions = undefined;

  launchIterateExecution(entry, {
    followUpPrompt: parsed.data.prompt,
    confirmDestructive: parsed.data.confirmDestructive,
    interactiveMode: true,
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

  try {
    if (hasPrismaSchema) {
      const pushCmd = allowDestructive
        ? "npx prisma db push --accept-data-loss"
        : "npx prisma db push";
      const pushRes = await entry.sandbox.exec(pushCmd, { timeoutMs: 60_000 });
      if (pushRes.exitCode !== 0) {
        throw new Error(
          redactConnectionSecrets(`${pushRes.stdout}\n${pushRes.stderr}`.trim()),
        );
      }
    }

    if (sql.trim() && session.supabaseToken && entry.state.supabaseProjectId) {
      await runSupabaseSql(session.supabaseToken, entry.state.supabaseProjectId, sql, {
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
  const entry = await getOrLoadRun(c.req.param("id"), session.googleUser.email);
  if (!entry) {
    return c.json({ error: "Run not found" }, 404);
  }

  return streamSSE(c, async (stream) => {
    for (const evt of entry.state.events) {
      await stream.writeSSE({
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

    await new Promise<void>((resolve) => {
      const listener = async (evt: RunEvent, state: RunState) => {
        await stream.writeSSE({
          event: evt.phase,
          data: JSON.stringify(evt),
        });
        if (state.phase === "READY" || state.phase === "FAILED") {
          await stream.writeSSE({
            event: "DONE",
            data: JSON.stringify({
              phase: state.phase,
              previewUrl: state.previewUrl,
            }),
          });
          entry.listeners.delete(listener);
          resolve();
        }
      };

      entry.listeners.add(listener);
      stream.onAbort(() => {
        entry.listeners.delete(listener);
        resolve();
      });
    });
  });
});

runsRoute.get("/:id/files", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const entry = await getOrLoadRun(c.req.param("id"), session.googleUser.email);
  if (!entry?.sandbox) {
    return c.json({ error: "Sandbox not available" }, 404);
  }
  const files = await entry.sandbox.listFiles();
  return c.json({ files });
});

runsRoute.get("/:id/file", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const entry = await getOrLoadRun(c.req.param("id"), session.googleUser.email);
  const path = c.req.query("path");
  if (!entry?.sandbox || !path) {
    return c.json({ error: "Sandbox or path not available" }, 404);
  }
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
});

runsRoute.post("/:id/publish", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const id = c.req.param("id");
  const entry = await getOrLoadRun(id, session.googleUser.email);
  if (!entry?.sandbox) {
    return c.json({ error: "Run or sandbox not found" }, 404);
  }

  if (!session.githubToken) {
    return c.json({ error: "GitHub not connected" }, 401);
  }

  const body = (await c.req.json().catch(() => ({}))) as { repoName?: string };
  const repoName =
    body.repoName?.trim() ||
    `${entry.state.appSpec?.appName ?? "next-amber-app"}-${id.slice(-4)}`;

  const paths = await entry.sandbox.listFiles();
  const safePaths = paths.filter(
    (p) => p === ".env.example" || (!p.startsWith(".env") && !p.startsWith(".git")),
  );

  const textFilesForScan: Array<{ path: string; content: string }> = [];
  const files: RepoFilePayload[] = await Promise.all(
    safePaths.map(async (path) => {
      if (BINARY_EXT_RE.test(path)) {
        const buf = await entry.sandbox!.readFileBuffer(path);
        return {
          path,
          content: buf.toString("base64"),
          encoding: "base64" as const,
        };
      }
      const content = await entry.sandbox!.readFile(path);
      textFilesForScan.push({ path, content });
      return {
        path,
        content,
        encoding: "utf-8" as const,
      };
    }),
  );

  // Final pre-push security scan on all text files
  const violations = scanAntiLegacyAndSecrets(textFilesForScan, {
    allowDestructiveSql: entry.state.confirmDestructive,
  });
  if (violations.length > 0) {
    return c.json({ error: "Pre-push guardrail failed", violations }, 400);
  }

  const { repoUrl, fullName } = await createRepoAndPush({
    token: session.githubToken,
    repoName,
    description: entry.state.appSpec?.summary,
    files,
  });

  const vercelDeployUrl = buildVercelCloneUrl(
    repoUrl,
    repoName,
    entry.state.envKeys,
  );

  await updateProjectByRunId(id, {
    repoUrl,
    vercelDeployUrl,
    status: "DEPLOYED",
  });

  // Tear down temporary sandbox immediately after pushing to user's GitHub
  await entry.server?.stop().catch(() => {});
  await entry.sandbox.destroy().catch(() => {});
  entry.sandbox = undefined;
  entry.server = undefined;
  entry.state.workDir = undefined;
  await savePersistedRunState(entry.state);

  return c.json({ repoUrl, fullName, vercelDeployUrl });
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

  await entry.server?.stop().catch(() => {});
  await entry.sandbox?.destroy().catch(() => {});
  runStore.delete(id);
  await deletePersistedRunState(id);
  return c.json({ ok: true });
});
