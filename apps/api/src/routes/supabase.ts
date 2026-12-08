import { Hono } from "hono";
import { z } from "zod";
import { getSession, getValidSupabaseToken } from "../infra/session";
import { zodErrorResponse } from "./http";
import {
  createSupabaseProject,
  listSupabaseOrgs,
  listSupabaseProjects,
} from "../infra/supabase";

export const supabaseRoute = new Hono();

supabaseRoute.get("/projects", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const token = await getValidSupabaseToken(c);
  if (!token) {
    return c.json({ error: "Supabase not connected" }, 401);
  }
  try {
    const projects = await listSupabaseProjects(token);
    return c.json({ projects });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : "Failed to load Supabase projects" },
      502,
    );
  }
});

supabaseRoute.get("/orgs", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const token = await getValidSupabaseToken(c);
  if (!token) {
    return c.json({ error: "Supabase not connected" }, 401);
  }
  try {
    const orgs = await listSupabaseOrgs(token);
    return c.json({ orgs });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : "Failed to load Supabase organizations" },
      502,
    );
  }
});

const CreateProjectSchema = z.object({
  name: z.string().min(3).max(40),
  organization_id: z.string().min(1).max(100),
  region: z.string().max(50).optional(),
  db_pass: z.string().min(8).max(72).optional(),
});

supabaseRoute.post("/projects", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const token = await getValidSupabaseToken(c);
  if (!token) {
    return c.json({ error: "Supabase not connected" }, 401);
  }
  const body = await c.req.json().catch(() => null);
  const parsed = CreateProjectSchema.safeParse(body);
  if (!parsed.success) {
    return zodErrorResponse(c, parsed.error);
  }

  try {
    const dbPass = parsed.data.db_pass?.trim() || crypto.randomUUID().replace(/-/g, "") + "A1!";
    const project = await createSupabaseProject(token, {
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
