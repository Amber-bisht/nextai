import { Hono } from "hono";
import { cors } from "hono/cors";
import { runsRoute } from "./routes/runs";
import { authRoute } from "./routes/auth";
import { supabaseRoute } from "./routes/supabase";
import { projectsRoute } from "./routes/projects";
import { getPrisma, isDatabaseConfigured } from "./infra/db";

const app = new Hono();

const webOrigin = process.env.WEB_ORIGIN ?? "http://localhost:3000";

app.use(
  "*",
  cors({
    origin: webOrigin,
    credentials: true,
  }),
);

app.get("/health", async (c) => {
  let dbOk = false;
  if (isDatabaseConfigured()) {
    try {
      await getPrisma().$queryRaw`SELECT 1`;
      dbOk = true;
    } catch {
      dbOk = false;
    }
  }
  return c.json({
    ok: true,
    service: "next-amber-api",
    database: dbOk ? "postgresql" : "unconfigured_or_error",
    sandboxProvider: process.env.SANDBOX_PROVIDER ?? "local",
    timestamp: new Date().toISOString(),
  });
});

app.route("/api/auth", authRoute);
app.route("/api/supabase", supabaseRoute);
app.route("/api/projects", projectsRoute);
app.route("/api/runs", runsRoute);

const port = Number(process.env.PORT ?? 4000);
console.log(`[next-amber-api] listening on http://localhost:${port}`);

export default {
  port,
  fetch: app.fetch,
};
