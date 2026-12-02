import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { MAX_PROJECTS_PER_ACCOUNT } from "../infra/credits";
import { ProjectQuotaExceededError } from "../infra/projects";
import { saveSession } from "../infra/session";
import { projectsRoute } from "../routes/projects";
import { runsRoute } from "../routes/runs";

function buildTestApp() {
  const app = new Hono();
  const webOrigin = "http://localhost:3000";

  app.use("/api/*", async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const origin = c.req.header("origin");
      if (origin && origin !== webOrigin) {
        return c.json({ error: "Forbidden origin" }, 403);
      }
      const ct = c.req.header("content-type");
      if (ct && ct.startsWith("text/plain")) {
        return c.json({ error: "Unsupported Content-Type" }, 415);
      }
    }
    await next();
  });

  app.get("/test-login", async (c) => {
    await saveSession(c, {
      googleUser: { id: "u1", email: "quota-test@example.com", name: "Tester" },
    });
    return c.json({ ok: true });
  });

  app.route("/api/projects", projectsRoute);
  app.route("/api/runs", runsRoute);
  return app;
}

describe("Quotas, CSRF & Route Security", () => {
  test("MAX_PROJECTS_PER_ACCOUNT is hardcoded to 5 and ProjectQuotaExceededError formats cleanly", () => {
    expect(MAX_PROJECTS_PER_ACCOUNT).toBe(5);
    const err = new ProjectQuotaExceededError();
    expect(err.message).toContain("5 max active projects per account");
  });

  test("CSRF Origin & text/plain protection blocks cross-site POSTs", async () => {
    const app = buildTestApp();
    const evilOriginRes = await app.request("/api/projects", {
      method: "POST",
      headers: {
        Origin: "https://evil.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prompt: "hello world" }),
    });
    expect(evilOriginRes.status).toBe(403);

    const textPlainRes = await app.request("/api/projects", {
      method: "POST",
      headers: {
        Origin: "http://localhost:3000",
        "Content-Type": "text/plain",
      },
      body: JSON.stringify({ prompt: "hello world" }),
    });
    expect(textPlainRes.status).toBe(415);
  });

  test("Authenticated endpoints reject unauthenticated calls and invalid pre-destroy secret", async () => {
    const app = buildTestApp();
    const unauthProj = await app.request("/api/projects");
    expect(unauthProj.status).toBe(401);

    const badBackup = await app.request("/api/runs/run-1/pre-destroy-backup", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Sandbox-Secret": "wrong-secret",
      },
      body: JSON.stringify({ files: [] }),
    });
    expect(badBackup.status).toBe(401);
  });

  test("Session cookie round-trips securely without DATABASE_URL", async () => {
    const prevDb = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const app = buildTestApp();
      const loginRes = await app.request("/test-login");
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get("set-cookie");
      expect(cookie).toBeTruthy();

      const cookiePair = cookie!.split(";")[0]!;
      // Resume on unknown run returns 404 (meaning session auth passed!)
      const resumeRes = await app.request("/api/runs/run-missing/resume", {
        method: "POST",
        headers: {
          Cookie: cookiePair,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ answers: {} }),
      });
      expect(resumeRes.status).toBe(404);
    } finally {
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
    }
  });
});
