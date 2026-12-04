import { Hono } from "hono";
import { cors } from "hono/cors";
import { closePrisma, getPrisma, isDatabaseConfigured } from "./infra/db";
import { logStructured, runEventBus } from "./infra/observability";
import { reconcileStaleActiveRuns } from "./infra/runs-store";
import { authRoute } from "./routes/auth";
import { projectsRoute } from "./routes/projects";
import { runsRoute, shutdownAllActiveSandboxes } from "./routes/runs";
import { sessionsRoute } from "./routes/sessions";
import { supabaseRoute } from "./routes/supabase";

const app = new Hono();

const webOrigin = process.env.WEB_ORIGIN ?? "http://localhost:3000";

app.use(
  "*",
  cors({
    origin: webOrigin,
    credentials: true,
  }),
);

// CSRF defense on cookie-authenticated mutations when Origin header is present
app.use("/api/*", async (c, next) => {
  const method = c.req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const origin = c.req.header("origin");
    if (origin && origin !== webOrigin) {
      return c.json({ error: "Forbidden origin" }, 403);
    }
    const contentType = c.req.header("content-type");
    if (contentType && contentType.startsWith("text/plain")) {
      return c.json({ error: "Unsupported Content-Type" }, 415);
    }
  }
  await next();
});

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
app.route("/api/sessions", sessionsRoute);

// Reconcile any runs left active by a previous crash/restart
void reconcileStaleActiveRuns().catch(() => {});

async function gracefulShutdown() {
  logStructured("info", "api.shutdown");
  runEventBus.close();
  await shutdownAllActiveSandboxes().catch(() => {});
  await closePrisma().catch(() => {});
  process.exit(0);
}

process.on("SIGINT", () => void gracefulShutdown());
process.on("SIGTERM", () => void gracefulShutdown());

const port = Number(process.env.PORT ?? 4000);
logStructured("info", "api.listening", {
  port,
  sandboxProvider: process.env.SANDBOX_PROVIDER ?? "local",
  redisFanout: Boolean(process.env.REDIS_URL),
});

export default {
  port,
  fetch: app.fetch,
};
