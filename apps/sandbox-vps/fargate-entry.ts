import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import { createGuestApp, readGuestToken } from "./guest/guest-agent";
import { SingleVpsPlaywrightRunner } from "./src/playwright-runner";

/**
 * Single-task AWS ECS Fargate entrypoint.
 * Reuses `guest-agent.ts` on :9090, adds in-container Playwright Gate 2 verification
 * at `POST /verify-runtime`, and exits cleanly after IDLE_TTL_MS of inactivity so an
 * idle task never keeps billing.
 */
const token = readGuestToken();
if (!token) {
  console.error("[fargate-sandbox] GUEST_AGENT_TOKEN is required; refusing all non-health requests.");
}

const port = Number(process.env.GUEST_AGENT_PORT ?? 9090);
const appPort = Number(process.env.APP_PORT ?? 3000);
const idleTtlMs = Math.max(60_000, Number(process.env.IDLE_TTL_MS ?? 15 * 60_000));
const localGuestUrl = `http://127.0.0.1:${port}`;
const localAppUrl = `http://127.0.0.1:${appPort}`;

let lastActivityAt = Date.now();
const touch = () => {
  lastActivityAt = Date.now();
};

function isAuthorized(authHeader?: string): boolean {
  if (!token || !authHeader?.startsWith("Bearer ")) return false;
  const a = Buffer.from(authHeader.slice(7), "utf8");
  const b = Buffer.from(token, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const guestApp = createGuestApp({ token });
const playwrightRunner = new SingleVpsPlaywrightRunner();
const app = new Hono();

app.get("/health", async (c) => {
  return c.json({
    ok: true,
    mode: "fargate",
    runId: process.env.RUN_ID ?? null,
    idleMs: Date.now() - lastActivityAt,
    idleTtlMs,
  });
});

app.use("*", async (c, next) => {
  if (c.req.path === "/health") return next();
  if (!isAuthorized(c.req.header("authorization"))) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  touch();
  return next();
});

async function callLocalGuest(path: string, body: Record<string, unknown>, timeoutMs = 30_000): Promise<void> {
  const res = await fetch(`${localGuestUrl}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`guest ${path} failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
}

app.post("/verify-runtime", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    routes?: unknown;
    apiRoutes?: unknown;
    captureScreenshots?: unknown;
  };
  const asStrings = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;

  await callLocalGuest("/server/start", { port: appPort }, 30_000);
  try {
    const result = await playwrightRunner.verify({
      baseUrl: localAppUrl,
      routes: asStrings(body.routes) ?? ["/"],
      apiRoutes: asStrings(body.apiRoutes),
      captureScreenshots: body.captureScreenshots !== false,
    });
    touch();
    return c.json(result);
  } finally {
    await callLocalGuest("/server/stop", {}, 15_000).catch(() => {});
  }
});

// Forward all standard workspace RPC routes (/exec, /files/*, /env, /git/*, /server/*, /snapshot) to guest-agent.
app.all("*", (c) => guestApp.fetch(c.req.raw));

const server = Bun.serve({
  port,
  hostname: "0.0.0.0",
  idleTimeout: 0,
  fetch: app.fetch,
});

const watchdog = setInterval(async () => {
  const idleFor = Date.now() - lastActivityAt;
  if (idleFor >= idleTtlMs) {
    console.log(`[fargate-sandbox] Idle for ${Math.round(idleFor / 1000)}s (ttl=${Math.round(idleTtlMs / 1000)}s); shutting down.`);
    clearInterval(watchdog);
    await playwrightRunner.close().catch(() => {});
    server.stop(true);
    process.exit(0);
  }
}, 30_000);

process.on("SIGTERM", async () => {
  clearInterval(watchdog);
  await playwrightRunner.close().catch(() => {});
  server.stop(true);
  process.exit(0);
});

console.log(
  `[fargate-sandbox] listening on :${port} (app=:${appPort}, idleTtl=${Math.round(idleTtlMs / 1000)}s)`,
);
