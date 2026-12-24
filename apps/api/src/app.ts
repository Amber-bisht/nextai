import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { getPrisma, isDatabaseConfigured } from "./infra/db";
import { FargateSandboxProvider } from "./infra/fargate-sandbox";
import { logStructured } from "./infra/observability";
import { adminFargateRoute } from "./routes/admin-fargate";
import { authRoute } from "./routes/auth";
import { projectsRoute } from "./routes/projects";
import { createWriteRateLimiter } from "./routes/rate-limit";
import { runsRoute } from "./routes/runs";
import { sessionsRoute } from "./routes/sessions";
import { supabaseRoute } from "./routes/supabase";

/** Five 3 MB base64 assets plus the rest of the JSON body. */
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 20 * 1024 * 1024;
/** The VPS idle reaper posts a whole workspace snapshot. */
const PRE_DESTROY_BACKUP_MAX_BYTES = 100 * 1024 * 1024;

export function getMaxRequestBodyBytes(): number {
  const raw = Number(process.env.MAX_REQUEST_BODY_BYTES);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_REQUEST_BODY_BYTES;
}

function isPreDestroyBackupPath(path: string): boolean {
  return /^\/api\/runs\/[^/]+\/pre-destroy-backup\/?$/.test(path);
}

/**
 * Builds the HTTP app without starting timers or signal handlers (see index.ts), so tests can
 * import it and drive it with `app.request`.
 */
export function createApp(): { app: Hono; resetRateLimits: () => void } {
  const app = new Hono();

  // Fargate preview proxy: routes `<runId>.<FARGATE_PREVIEW_DOMAIN>` to the active task's :3000.
  app.use("*", async (c, next) => {
    const previewDomain = process.env.FARGATE_PREVIEW_DOMAIN?.trim().toLowerCase();
    const rawHost = (c.req.header("host") ?? "").split(":")[0]!.toLowerCase();
    if (previewDomain && rawHost.endsWith(`.${previewDomain}`)) {
      const sub = rawHost.slice(0, -(previewDomain.length + 1));
      if (/^run-[a-z0-9-]{8,64}$/i.test(sub)) {
        const target = await FargateSandboxProvider.getPreviewTarget(sub);
        if (!target) {
          return c.text("Preview not found or sandbox stopped. Send a follow-up or retry to wake it.", 404);
        }
        const url = new URL(c.req.url);
        const upstreamUrl = `${target}${url.pathname}${url.search}`;
        const headers = new Headers(c.req.raw.headers);
        headers.delete("host");
        headers.set("accept-encoding", "identity");
        const hasBody = c.req.method !== "GET" && c.req.method !== "HEAD";
        try {
          const res = await fetch(upstreamUrl, {
            method: c.req.method,
            headers,
            body: hasBody ? c.req.raw.body : undefined,
            redirect: "manual",
            signal: AbortSignal.timeout(15_000),
          });
          const resHeaders = new Headers(res.headers);
          resHeaders.delete("content-encoding");
          resHeaders.delete("content-length");
          // Prevent Cloudflare from pinning ephemeral sandbox chunks for 1 year (`immutable`).
          resHeaders.set("cache-control", "private, no-store");
          return new Response(res.body, { status: res.status, headers: resHeaders });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return c.text(`Preview upstream unreachable (${target}): ${msg}`, 502);
        }
      }
    }
    return next();
  });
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

  app.use("/api/*", async (c, next) => {
    const maxSize = isPreDestroyBackupPath(c.req.path)
      ? PRE_DESTROY_BACKUP_MAX_BYTES
      : getMaxRequestBodyBytes();
    return bodyLimit({
      maxSize,
      onError: (ctx) =>
        ctx.json(
          {
            error: `Request body is too large (limit ${(maxSize / (1024 * 1024)).toFixed(1)} MB).`,
            code: "PAYLOAD_TOO_LARGE",
          },
          413,
        ),
    })(c, next);
  });

  const rateLimiter = createWriteRateLimiter({
    // Authenticated by the sandbox secret, called by our own VPS agent.
    skip: (c) => isPreDestroyBackupPath(c.req.path),
  });
  app.use("/api/*", rateLimiter.middleware);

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
      service: "nextai-api",
      database: dbOk ? "postgresql" : "unconfigured_or_error",
      sandboxProvider: process.env.SANDBOX_PROVIDER ?? "local",
      timestamp: new Date().toISOString(),
    });
  });

  app.route("/api/auth", authRoute);
  app.route("/api/admin", adminFargateRoute);
  app.route("/api/supabase", supabaseRoute);
  app.route("/api/projects", projectsRoute);
  app.route("/api/runs", runsRoute);
  app.route("/api/sessions", sessionsRoute);

  app.notFound((c) => c.json({ error: "Not found" }, 404));
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return c.json({ error: err.message || "Request failed" }, err.status);
    }
    logStructured("error", "api.unhandled_error", {
      path: c.req.path,
      method: c.req.method,
      error: err instanceof Error ? err.message : String(err),
    });
    return c.json({ error: "Internal server error" }, 500);
  });

  return { app, resetRateLimits: rateLimiter.reset };
}
