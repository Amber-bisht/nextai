import { Hono, type Context } from "hono";
import { z } from "zod";
import { getProjectById, getValidProjectSupabaseToken } from "../infra/projects";
import { getSession } from "../infra/session";
import {
  createSupabaseProject,
  listSupabaseOrgs,
  listSupabaseProjects,
} from "../infra/supabase";
import { zodErrorResponse } from "./http";

export const supabaseRoute = new Hono();

async function resolveProjectToken(
  c: Context,
  projectId: string | undefined,
): Promise<{ token: string } | { error: Response }> {
  const session = await getSession(c);
  if (!session.googleUser) {
    return { error: c.json({ error: "Unauthorized" }, 401) };
  }
  const cleanId = projectId?.trim();
  if (!cleanId) {
    return { error: c.json({ error: "projectId is required" }, 400) };
  }
  const project = await getProjectById(cleanId);
  if (!project || project.ownerEmail !== session.googleUser.email) {
    return { error: c.json({ error: "Project not found" }, 404) };
  }
  const token = await getValidProjectSupabaseToken(cleanId, session.googleUser.email);
  if (!token) {
    return { error: c.json({ error: "Supabase not connected for this project" }, 401) };
  }
  return { token };
}

supabaseRoute.get("/projects", async (c) => {
  const auth = await resolveProjectToken(c, c.req.query("projectId"));
  if ("error" in auth) return auth.error;
  try {
    const projects = await listSupabaseProjects(auth.token);
    return c.json({ projects });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : "Failed to load Supabase projects" },
      502,
    );
  }
});

supabaseRoute.get("/orgs", async (c) => {
  const auth = await resolveProjectToken(c, c.req.query("projectId"));
  if ("error" in auth) return auth.error;
  try {
    const orgs = await listSupabaseOrgs(auth.token);
    return c.json({ orgs });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : "Failed to load Supabase organizations" },
      502,
    );
  }
});

const CreateProjectSchema = z.object({
  projectId: z.string().trim().min(1),
  name: z.string().min(3).max(40),
  organization_id: z.string().min(1).max(100),
  region: z.string().max(50).optional(),
  db_pass: z.string().min(8).max(72).optional(),
});

supabaseRoute.post("/projects", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreateProjectSchema.safeParse(body);
  if (!parsed.success) {
    return zodErrorResponse(c, parsed.error);
  }
  const auth = await resolveProjectToken(c, parsed.data.projectId);
  if ("error" in auth) return auth.error;

  try {
    const dbPass = parsed.data.db_pass?.trim() || crypto.randomUUID().replace(/-/g, "") + "A1!";
    const project = await createSupabaseProject(auth.token, {
      name: parsed.data.name,
      organization_id: parsed.data.organization_id,
      region: parsed.data.region,
      db_pass: dbPass,
    });
    return c.json({ project }, 201);
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : "Failed to create Supabase project" },
      502,
    );
  }
});
