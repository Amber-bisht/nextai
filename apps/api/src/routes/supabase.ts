import { Hono } from "hono";
import { z } from "zod";
import { getSession } from "../infra/session";
import {
  createSupabaseProject,
  listSupabaseOrgs,
  listSupabaseProjects,
} from "../infra/supabase";

export const supabaseRoute = new Hono();

supabaseRoute.get("/projects", async (c) => {
  const session = await getSession(c);
  if (!session.supabaseToken) {
    return c.json({ error: "Supabase not connected" }, 401);
  }
  const projects = await listSupabaseProjects(session.supabaseToken);
  return c.json({ projects });
});

supabaseRoute.get("/orgs", async (c) => {
  const session = await getSession(c);
  if (!session.supabaseToken) {
    return c.json({ error: "Supabase not connected" }, 401);
  }
  const orgs = await listSupabaseOrgs(session.supabaseToken);
  return c.json({ orgs });
});

const CreateProjectSchema = z.object({
  name: z.string().min(3).max(40),
  organization_id: z.string().min(1),
  region: z.string().optional(),
});

supabaseRoute.post("/projects", async (c) => {
  const session = await getSession(c);
  if (!session.supabaseToken) {
    return c.json({ error: "Supabase not connected" }, 401);
  }
  const body = await c.req.json().catch(() => null);
  const parsed = CreateProjectSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  const dbPass = crypto.randomUUID().replace(/-/g, "") + "A1!";
  const project = await createSupabaseProject(session.supabaseToken, {
    ...parsed.data,
    db_pass: dbPass,
  });
  return c.json({ project }, 201);
});
