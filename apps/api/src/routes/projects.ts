import { Hono } from "hono";
import { z } from "zod";
import { sanitizeEnvVars } from "../harness/guardrails";
import { DesignPreferencesSchema, suggestSiteName } from "../harness/preflight";
import { getAccountUsageSummary, MAX_PROJECTS_PER_ACCOUNT } from "../infra/credits";
import {
  createProjectWithQuota,
  deleteProjectForUser,
  getProjectById,
  listProjectsForUser,
  ProjectQuotaExceededError,
} from "../infra/projects";
import { getSession, getValidSupabaseToken } from "../infra/session";
import { cancelAndDestroyRun, startHarnessRun } from "./runs";

export const projectsRoute = new Hono();

const UploadedAssetSchema = z.object({
  filename: z.string().min(1).max(120),
  base64: z.string().min(1).max(3_000_000),
  mimeType: z.string().optional(),
});

const CreateProjectSchema = z.object({
  name: z.string().min(2).max(60).optional(),
  prompt: z.string().min(3).max(4000),
  design: DesignPreferencesSchema.optional(),
  envVars: z.record(z.string(), z.string()).optional(),
  assets: z.array(UploadedAssetSchema).max(5).optional(),
  confirmDestructive: z.boolean().optional(),
  requirePlanApproval: z.boolean().default(true),
  requireDbSetup: z.boolean().default(true),
  supabaseProjectId: z.string().optional(),
  supabaseProjectName: z.string().optional(),
  supabaseDbPassword: z.string().max(128).optional(),
  githubRepoName: z.string().optional(),
  githubVisibility: z.enum(["public", "private"]).default("public"),
});

projectsRoute.get("/", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const [projects, usage] = await Promise.all([
    listProjectsForUser(session.googleUser.email),
    getAccountUsageSummary(session.googleUser.email),
  ]);
  return c.json({
    projects,
    quota: { used: projects.length, max: MAX_PROJECTS_PER_ACCOUNT },
    usage,
  });
});

projectsRoute.get("/:id", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const project = await getProjectById(c.req.param("id"));
  if (!project || project.ownerEmail !== session.googleUser.email) {
    return c.json({ error: "Project not found" }, 404);
  }
  return c.json({ project });
});

projectsRoute.post("/", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = CreateProjectSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  let cleanEnv: Record<string, string> = {};
  try {
    cleanEnv = sanitizeEnvVars(parsed.data.envVars);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Invalid envVars" }, 400);
  }

  const dbPass = parsed.data.supabaseDbPassword?.trim() || cleanEnv.SUPABASE_DB_PASSWORD;
  delete cleanEnv.SUPABASE_DB_PASSWORD;

  const explicitName = parsed.data.name?.trim();
  const siteNameProvided = Boolean(explicitName);
  const projectName = explicitName || suggestSiteName(parsed.data.prompt);
  const dbSetupCompleted = Boolean(
    !parsed.data.requireDbSetup || parsed.data.supabaseProjectId || cleanEnv.DATABASE_URL,
  );
  const supabaseToken = await getValidSupabaseToken(c);

  const runId = await startHarnessRun({
    ownerEmail: session.googleUser.email,
    prompt: parsed.data.prompt,
    design: parsed.data.design,
    envVars: cleanEnv,
    assets: parsed.data.assets,
    confirmDestructive: parsed.data.confirmDestructive,
    requirePlanApproval: parsed.data.requirePlanApproval,
    requireDbSetup: parsed.data.requireDbSetup,
    dbSetupCompleted,
    siteNameProvided,
    supabaseProjectId: parsed.data.supabaseProjectId,
    supabaseProjectName: parsed.data.supabaseProjectName,
    supabaseDbPassword: dbPass,
    supabaseToken,
    interactiveMode: true,
    deferExecution: true,
  });

  const projectId = `proj-${crypto.randomUUID().slice(0, 8)}`;
  const record = {
    id: projectId,
    ownerEmail: session.googleUser.email,
    name: projectName,
    prompt: parsed.data.prompt,
    runId,
    design: parsed.data.design,
    envKeys: Object.keys(cleanEnv),
    assets: (parsed.data.assets ?? []).map((a) => a.filename),
    supabaseProjectId: parsed.data.supabaseProjectId,
    supabaseProjectName: parsed.data.supabaseProjectName,
    githubRepoName: parsed.data.githubRepoName,
    githubVisibility: parsed.data.githubVisibility,
    status: parsed.data.requireDbSetup && !dbSetupCompleted ? "AWAITING_DB_SETUP" : "QUEUED",
    creditsUsed: 0,
    createdAt: new Date().toISOString(),
  };

  try {
    await createProjectWithQuota(record);
  } catch (err) {
    await cancelAndDestroyRun(runId).catch(() => {});
    if (err instanceof ProjectQuotaExceededError) {
      return c.json({ error: err.message, code: "PROJECT_LIMIT_REACHED", maxProjects: MAX_PROJECTS_PER_ACCOUNT }, 403);
    }
    throw err;
  }

  // Launch run only after quota reservation succeeded
  await startHarnessRun({
    existingRunId: runId,
    ownerEmail: session.googleUser.email,
    prompt: parsed.data.prompt,
    design: parsed.data.design,
    envVars: cleanEnv,
    assets: parsed.data.assets,
    confirmDestructive: parsed.data.confirmDestructive,
    requirePlanApproval: parsed.data.requirePlanApproval,
    requireDbSetup: parsed.data.requireDbSetup,
    dbSetupCompleted,
    siteNameProvided,
    supabaseProjectId: parsed.data.supabaseProjectId,
    supabaseProjectName: parsed.data.supabaseProjectName,
    supabaseDbPassword: dbPass,
    supabaseToken,
    interactiveMode: true,
  });

  return c.json({ project: record, runId }, 201);
});

projectsRoute.delete("/:id", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  if (c.req.query("confirmed") !== "true") {
    return c.json({ error: "Deleting a project requires ?confirmed=true" }, 400);
  }
  const deleted = await deleteProjectForUser(c.req.param("id"), session.googleUser.email);
  if (!deleted) {
    return c.json({ error: "Project not found" }, 404);
  }
  await cancelAndDestroyRun(deleted.runId).catch(() => {});
  return c.json({ ok: true, deletedId: deleted.id });
});
