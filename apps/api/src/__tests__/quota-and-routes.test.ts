import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApp } from "../app";
import { ProjectQuotaExceededError } from "../infra/projects";
import { listCachedRuns, startHarnessRun } from "../routes/runs";
import { jsonRequest, loginCookie } from "./routes-fakes";

const SECRET = "test-sandbox-secret-0123456789";
let prevDb: string | undefined;
let prevSecret: string | undefined;

beforeAll(() => {
  prevDb = process.env.DATABASE_URL;
  prevSecret = process.env.SANDBOX_VPS_SECRET;
  delete process.env.DATABASE_URL;
  process.env.SANDBOX_VPS_SECRET = SECRET;
});

afterAll(() => {
  if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
  if (prevSecret === undefined) delete process.env.SANDBOX_VPS_SECRET;
  else process.env.SANDBOX_VPS_SECRET = prevSecret;
});

describe("Quotas, CSRF & Route Security (real app)", () => {
  test("ProjectQuotaExceededError explains the limit and how to free a slot", () => {
    const err = new ProjectQuotaExceededError(3);
    expect(err.message).toContain("3 max active projects per account");
    expect(err.message).toContain("Delete an existing project");
  });

  test("CSRF Origin & text/plain protection blocks cross-site POSTs", async () => {
    const { app } = createApp();
    const evilOriginRes = await app.request("/api/projects", {
      method: "POST",
      headers: {
        Origin: "https://evil.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prompt: "hello world" }),
    });
    expect(evilOriginRes.status).toBe(403);
    expect(((await evilOriginRes.json()) as { error: string }).error).toBe("Forbidden origin");

    const textPlainRes = await app.request("/api/projects", {
      method: "POST",
      headers: {
        Origin: "http://localhost:3000",
        "Content-Type": "text/plain",
      },
      body: JSON.stringify({ prompt: "hello world" }),
    });
    expect(textPlainRes.status).toBe(415);

    // Same-origin JSON passes the CSRF layer and reaches auth (401, not 403/415).
    const sameOrigin = await app.request("/api/projects", {
      method: "POST",
      headers: { Origin: "http://localhost:3000", "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "hello world" }),
    });
    expect(sameOrigin.status).toBe(401);
  });

  test("pre-destroy backup rejects a missing or wrong secret and accepts the configured one", async () => {
    const { app } = createApp();
    const unauthProj = await app.request("/api/projects");
    expect(unauthProj.status).toBe(401);

    const noSecret = await app.request(
      "/api/runs/run-1/pre-destroy-backup",
      jsonRequest("POST", undefined, { files: [] }),
    );
    expect(noSecret.status).toBe(401);

    const badBackup = await app.request(
      "/api/runs/run-1/pre-destroy-backup",
      jsonRequest("POST", undefined, { files: [] }, { "X-Sandbox-Secret": "wrong-secret" }),
    );
    expect(badBackup.status).toBe(401);

    // Accepted secret: an unknown run is a 404 (auth passed).
    const unknownRun = await app.request(
      "/api/runs/run-does-not-exist/pre-destroy-backup",
      jsonRequest("POST", undefined, { files: [] }, { "X-Sandbox-Secret": SECRET }),
    );
    expect(unknownRun.status).toBe(404);

    // Accepted secret on a known run: snapshot kept, sandbox marked destroyed, nothing pushed
    // because the project was never published.
    const runId = await startHarnessRun({
      ownerEmail: "backup-owner@example.com",
      prompt: "Backup test app",
      deferExecution: true,
    });
    const ok = await app.request(
      `/api/runs/${runId}/pre-destroy-backup`,
      jsonRequest(
        "POST",
        undefined,
        {
          files: [
            { path: "src/app/page.tsx", encoding: "utf-8", content: "export default function P() { return null; }" },
            { path: ".gitignore", encoding: "utf-8", content: "node_modules\n" },
          ],
        },
        { "X-Sandbox-Secret": SECRET },
      ),
    );
    expect(ok.status).toBe(200);
    const okJson = (await ok.json()) as { ok: boolean; pushedToGithub: boolean; pushSkippedReason?: string };
    expect(okJson.ok).toBe(true);
    expect(okJson.pushedToGithub).toBe(false);
    expect(okJson.pushSkippedReason).toBe("no_published_repo");
    const entry = listCachedRuns().find((e) => e.state.id === runId)!;
    expect(entry.state.sandboxState).toBe("DESTROYED");
    expect(entry.state.events.at(-1)?.message).toContain("snapshot saved (2 files)");
  });

  test("Session cookie round-trips through the real app without DATABASE_URL", async () => {
    const { app } = createApp();
    const cookie = await loginCookie("quota-test@example.com");
    // Resume on an unknown run returns 404 (meaning session auth passed)
    const resumeRes = await app.request(
      "/api/runs/run-missing/resume",
      jsonRequest("POST", cookie, { answers: {} }),
    );
    expect(resumeRes.status).toBe(404);

    const status = await app.request("/api/auth/status", { headers: { Cookie: cookie } });
    const statusJson = (await status.json()) as { authenticated: boolean; isAdmin: boolean };
    expect(statusJson.authenticated).toBe(true);
    expect(statusJson.isAdmin).toBe(false);
  });

  test("unknown paths and unhandled errors use the { error: string } shape", async () => {
    const { app } = createApp();
    const res = await app.request("/api/nope");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe("Not found");
  });
});
