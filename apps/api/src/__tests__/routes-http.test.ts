import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { createApp, DEFAULT_MAX_REQUEST_BODY_BYTES, getMaxRequestBodyBytes } from "../app";
import { resetCreditStateForTests } from "../infra/credits";
import { setPrismaClientForTests } from "../infra/db";
import { getValidProjectSupabaseToken, saveProjectSupabaseAuth } from "../infra/projects";
import { checkGoogleProfile, getGithubOAuthScopes } from "../routes/auth";
import { formatZodError } from "../routes/http";
import { CreateProjectSchema, newProjectId } from "../routes/projects";
import { listCachedRuns, newRunId, setHarnessRunnerFactoryForTests, startHarnessRun } from "../routes/runs";
import { jsonRequest, loginCookie } from "./routes-fakes";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "DATABASE_URL",
  "RATE_LIMIT_WRITES_PER_MIN",
  "MAX_REQUEST_BODY_BYTES",
  "DAILY_CREDIT_CAP",
  "ADMIN_EMAILS",
  "GITHUB_OAUTH_SCOPES",
  "GITHUB_CLIENT_ID",
  "SUPABASE_CLIENT_ID",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "SILENT_STRUCTURED_LOGS",
];
let restoreRunner: () => void = () => {};

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  delete process.env.DATABASE_URL;
  process.env.SILENT_STRUCTURED_LOGS = "1";
  // No test here may start a real model run.
  restoreRunner = setHarnessRunnerFactoryForTests(() => ({
    run: async () => {
      throw new Error("runner disabled in tests");
    },
    iterate: async () => {
      throw new Error("runner disabled in tests");
    },
    replan: async () => {
      throw new Error("runner disabled in tests");
    },
  }));
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (k === "DATABASE_URL" || k === "SILENT_STRUCTURED_LOGS") continue;
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetCreditStateForTests();
});

afterAll(() => {
  restoreRunner();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("error format", () => {
  test("a zod failure is one readable string plus details", async () => {
    const { app } = createApp();
    const cookie = await loginCookie("zod-user@example.com");
    const res = await app.request("/api/runs", jsonRequest("POST", cookie, { prompt: "hi" }));
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: unknown; details?: unknown };
    expect(typeof json.error).toBe("string");
    expect(json.error as string).toContain("prompt");
    expect(json.details).toBeDefined();
  });

  test("formatZodError joins paths and messages", () => {
    const parsed = z.object({ a: z.string(), b: z.object({ c: z.number() }) }).safeParse({ a: 1, b: { c: "x" } });
    expect(parsed.success).toBe(false);
    const msg = formatZodError(parsed.error!);
    expect(msg).toContain("a: ");
    expect(msg).toContain("b.c: ");
  });

  test("an invalid Supabase project ref is a readable 400 (E6)", async () => {
    const { app } = createApp();
    const cookie = await loginCookie("ref-user@example.com");
    const res = await app.request(
      "/api/runs",
      jsonRequest("POST", cookie, { prompt: "Build a todo app", supabaseProjectId: "../../v1/projects" }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("20-character project ref");

    const projRes = await app.request(
      "/api/projects",
      jsonRequest("POST", cookie, { prompt: "Build a todo app", supabaseProjectId: "abc" }),
    );
    expect(projRes.status).toBe(400);
    expect(((await projRes.json()) as { error: string }).error).toContain("20-character project ref");
  });

  test("answers are capped in count and length (E5)", async () => {
    const tooMany = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`q${i}`, "a"]));
    const { app } = createApp();
    const cookie = await loginCookie("answers-user@example.com");
    const runId = await startHarnessRun({
      ownerEmail: "answers-user@example.com",
      prompt: "Build a todo app",
      deferExecution: true,
    });
    const entry = listCachedRuns().find((e) => e.state.id === runId)!;
    entry.state.phase = "AWAITING_CLARIFICATION";
    const res = await app.request(`/api/runs/${runId}/resume`, jsonRequest("POST", cookie, { answers: tooMany }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("At most 30 answers");

    const longValue = await app.request(
      `/api/runs/${runId}/resume`,
      jsonRequest("POST", cookie, { answers: { q: "x".repeat(2001) } }),
    );
    expect(longValue.status).toBe(400);
  });
});

describe("body limit", () => {
  test("default allows five 3 MB base64 assets", () => {
    delete process.env.MAX_REQUEST_BODY_BYTES;
    expect(getMaxRequestBodyBytes()).toBe(DEFAULT_MAX_REQUEST_BODY_BYTES);
    expect(DEFAULT_MAX_REQUEST_BODY_BYTES).toBeGreaterThan(5 * 3_000_000 + 100_000);
  });

  test("bodies over MAX_REQUEST_BODY_BYTES get 413 with a readable error", async () => {
    process.env.MAX_REQUEST_BODY_BYTES = "2000";
    const { app } = createApp();
    const cookie = await loginCookie("big-body@example.com");
    const body = JSON.stringify({ prompt: "x".repeat(5000) });
    const res = await app.request("/api/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, "Content-Length": String(body.length) },
      body,
    });
    expect(res.status).toBe(413);
    const json = (await res.json()) as { error: string; code: string };
    expect(json.code).toBe("PAYLOAD_TOO_LARGE");
    expect(typeof json.error).toBe("string");

    const small = await app.request("/api/runs", jsonRequest("POST", cookie, { prompt: "hi" }));
    expect(small.status).toBe(400);
  });
});

describe("write rate limit (S9)", () => {
  test("per user: the request over the limit gets 429 RATE_LIMITED with Retry-After; GETs and other users are not affected", async () => {
    process.env.RATE_LIMIT_WRITES_PER_MIN = "2";
    const { app } = createApp();
    const alice = await loginCookie("alice-rl@example.com");
    const bob = await loginCookie("bob-rl@example.com");

    for (let i = 0; i < 2; i++) {
      const res = await app.request("/api/runs", jsonRequest("POST", alice, { prompt: "x" }));
      expect(res.status).toBe(400);
    }
    const limited = await app.request("/api/runs", jsonRequest("POST", alice, { prompt: "x" }));
    expect(limited.status).toBe(429);
    const json = (await limited.json()) as { error: string; code: string };
    expect(json.code).toBe("RATE_LIMITED");
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);

    const get = await app.request("/api/auth/status", { headers: { Cookie: alice } });
    expect(get.status).toBe(200);
    const bobRes = await app.request("/api/runs", jsonRequest("POST", bob, { prompt: "x" }));
    expect(bobRes.status).toBe(400);
  });
});

describe("daily credit cap (S9)", () => {
  test("create, iterate and replan answer 429 CREDIT_CAP_REACHED once the cap is used", async () => {
    process.env.DAILY_CREDIT_CAP = "1";
    const email = "capped@example.com";
    // Created before the stand-in database so the run lives only in memory.
    const runId = await startHarnessRun({ ownerEmail: email, prompt: "Build a todo app", deferExecution: true });
    const entry = listCachedRuns().find((e) => e.state.id === runId)!;

    // The cap is enforced from the usage table (no database → no cap), so use a stand-in client.
    const sessions = new Map<string, { id: string; data: string; expiresAt: Date }>();
    process.env.DATABASE_URL = "postgresql://fake:fake@127.0.0.1:1/fake";
    setPrismaClientForTests({
      userSession: {
        upsert: async (args: { where: { id: string }; create: { id: string; data: string; expiresAt: Date } }) => {
          sessions.set(args.where.id, args.create);
          return args.create;
        },
        findUnique: async (args: { where: { id: string } }) => sessions.get(args.where.id) ?? null,
      },
      project: { count: async () => 0 },
      usageEvent: { aggregate: async () => ({ _sum: { credits: 5 } }) },
      harnessRun: { findUnique: async () => null },
    });
    try {
      const { app } = createApp();
      const cookie = await loginCookie(email);

      const create = await app.request("/api/runs", jsonRequest("POST", cookie, { prompt: "Build a todo app" }));
      expect(create.status).toBe(429);
      const createJson = (await create.json()) as { code: string; error: string };
      expect(createJson.code).toBe("CREDIT_CAP_REACHED");
      expect(createJson.error).toContain("Daily credit cap reached");

      entry.state.phase = "READY";
      const iterate = await app.request(`/api/runs/${runId}/iterate`, jsonRequest("POST", cookie, { prompt: "Add a footer" }));
      expect(iterate.status).toBe(429);
      expect(entry.transitionBusy).toBeFalsy();

      entry.state.phase = "AWAITING_PLAN_APPROVAL";
      const replan = await app.request(`/api/runs/${runId}/replan`, jsonRequest("POST", cookie, { feedback: "More pages" }));
      expect(replan.status).toBe(429);
      expect(((await replan.json()) as { code: string }).code).toBe("CREDIT_CAP_REACHED");
    } finally {
      setPrismaClientForTests(undefined);
      delete process.env.DATABASE_URL;
    }
  });
});

describe("ids (S12)", () => {
  test("run and project ids are full uuids", () => {
    const runId = newRunId();
    expect(runId.startsWith("run-")).toBe(true);
    expect(UUID_RE.test(runId.slice(4))).toBe(true);
    // The VPS agent's run id pattern
    expect(/^run-[a-z0-9-]{8,64}$/i.test(runId)).toBe(true);
    const projId = newProjectId();
    expect(UUID_RE.test(projId.slice(5))).toBe(true);
  });

  test("startHarnessRun never attaches a generated id to an existing entry, and refuses another owner's id", async () => {
    const before = new Set(listCachedRuns().map((e) => e.state.id));
    const ids = new Set<string>();
    for (let i = 0; i < 5; i++) {
      ids.add(await startHarnessRun({ ownerEmail: "ids@example.com", prompt: "Build a todo app", deferExecution: true }));
    }
    expect(ids.size).toBe(5);
    for (const id of ids) expect(before.has(id)).toBe(false);

    const existing = Array.from(ids)[0]!;
    await expect(
      startHarnessRun({ existingRunId: existing, ownerEmail: "intruder@example.com", prompt: "x", deferExecution: true }),
    ).rejects.toThrow("another owner");
  });

  test("project creation defaults to a private GitHub repo and rejects public", () => {
    const parsed = CreateProjectSchema.parse({ prompt: "Build a todo app" });
    expect(parsed.githubVisibility).toBe("private");
    expect(
      CreateProjectSchema.safeParse({ prompt: "Build a todo app", githubVisibility: "public" }).success,
    ).toBe(false);
    expect("confirmDestructive" in CreateProjectSchema.parse({ prompt: "Build a todo app", confirmDestructive: true })).toBe(
      false,
    );
  });
});

describe("runs without an owner (S14)", () => {
  test("are not readable through the user routes", async () => {
    const { app } = createApp();
    const runId = await startHarnessRun({ prompt: "Ownerless app", deferExecution: true });
    const cookie = await loginCookie("anyone@example.com");
    const res = await app.request(`/api/runs/${runId}`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(404);
  });
});

describe("auth", () => {
  test("status and /me report isAdmin from ADMIN_EMAILS", async () => {
    process.env.ADMIN_EMAILS = "boss@example.com";
    const { app } = createApp();
    const boss = await loginCookie("boss@example.com");
    const user = await loginCookie("user@example.com");
    const bossStatus = (await (await app.request("/api/auth/status", { headers: { Cookie: boss } })).json()) as {
      isAdmin: boolean;
    };
    const userMe = (await (await app.request("/api/auth/me", { headers: { Cookie: user } })).json()) as {
      isAdmin: boolean;
    };
    const anon = (await (await app.request("/api/auth/status")).json()) as { isAdmin: boolean };
    expect(bossStatus.isAdmin).toBe(true);
    expect(userMe.isAdmin).toBe(false);
    expect(anon.isAdmin).toBe(false);
  });

  test("GitHub OAuth scope comes from GITHUB_OAUTH_SCOPES (default repo read:user)", async () => {
    delete process.env.GITHUB_OAUTH_SCOPES;
    expect(getGithubOAuthScopes()).toBe("repo read:user");
    process.env.GITHUB_OAUTH_SCOPES = "public_repo,read:user";
    expect(getGithubOAuthScopes()).toBe("public_repo read:user");

    process.env.GITHUB_CLIENT_ID = "test-client";
    const { app } = createApp();
    const res = await app.request("/api/auth/github");
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).searchParams.get("scope")).toBe("public_repo read:user");
  });

  test("Google profiles need verified_email", () => {
    expect(checkGoogleProfile({ email: "a@example.com", verified_email: true })).toEqual({ ok: true, email: "a@example.com" });
    expect(checkGoogleProfile({ email: "a@example.com", verified_email: false })).toEqual({
      ok: false,
      code: "google_unverified_email",
    });
    expect(checkGoogleProfile({ email: "a@example.com" })).toEqual({ ok: false, code: "google_unverified_email" });
    expect(checkGoogleProfile({})).toEqual({ ok: false, code: "google_profile" });
  });

  async function googleCallback(profile: Record<string, unknown>) {
    process.env.GOOGLE_CLIENT_ID = "gid";
    process.env.GOOGLE_CLIENT_SECRET = "gsecret";
    const { app } = createApp();
    const start = await app.request("/api/auth/google");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const stateCookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
      }
      return new Response(JSON.stringify(profile), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const res = await app.request(`/api/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: stateCookie },
      });
      return res;
    } finally {
      globalThis.fetch = prevFetch;
    }
  }

  test("Google callback refuses an unverified email with a readable auth_error", async () => {
    const res = await googleCallback({ id: "1", email: "u@example.com", verified_email: false });
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("auth_error")).toBe("google_unverified_email");
    expect(loc.searchParams.get("auth_message")).toContain("not verified");
    expect(res.headers.get("set-cookie") ?? "").not.toContain("nextai_session=");
  });

  test("Google callback redirects with auth_error when saving the session fails", async () => {
    process.env.DATABASE_URL = "postgresql://fake:fake@127.0.0.1:1/fake";
    setPrismaClientForTests({
      userSession: {
        upsert: async () => {
          throw new Error("db down");
        },
        findUnique: async () => null,
      },
    });
    try {
      const res = await googleCallback({ id: "1", email: "u@example.com", verified_email: true });
      expect(res.status).toBe(302);
      const loc = new URL(res.headers.get("location")!);
      expect(loc.searchParams.get("auth_error")).toBe("session_unavailable");
      expect(loc.searchParams.get("auth_message")).toContain("could not be saved");
    } finally {
      setPrismaClientForTests(undefined);
      delete process.env.DATABASE_URL;
    }
  });

  test("Google callback signs in a verified account", async () => {
    const res = await googleCallback({ id: "1", email: "ok@example.com", verified_email: true });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://localhost:3000/dashboard");
    expect(res.headers.get("set-cookie") ?? "").toContain("nextai_session=");
  });
});

describe("Per-project Supabase & mandatory DB setup", () => {
  test("GET /api/auth/supabase requires a valid owned projectId", async () => {
    process.env.SUPABASE_CLIENT_ID = "supa-client";
    const { app } = createApp();
    const cookie = await loginCookie("owner@example.com");
    const res = await app.request("/api/auth/supabase", {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("auth_error")).toBe("supabase_project");
  });

  test("GET /api/supabase/projects requires projectId query param", async () => {
    const { app } = createApp();
    const cookie = await loginCookie("owner@example.com");
    const res = await app.request("/api/supabase/projects", {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("projectId");
  });

  test("POST /api/runs/:id/db-config rejects mode=none because DB setup is mandatory", async () => {
    const { app } = createApp();
    const cookie = await loginCookie("owner@example.com");
    const runId = await startHarnessRun({
      ownerEmail: "owner@example.com",
      prompt: "Build a CRM portal with auth",
      requireDbSetup: true,
      dbSetupCompleted: false,
      deferExecution: true,
    });
    const res = await app.request(
      `/api/runs/${runId}/db-config`,
      jsonRequest("POST", cookie, { mode: "none" }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("mandatory");
  });

  test("saveProjectSupabaseAuth & getValidProjectSupabaseToken isolate tokens per project", async () => {
    process.env.DATABASE_URL = "postgresql://fake:fake@127.0.0.1:1/fake";
    const store = new Map<string, { id: string; ownerEmail: string; encryptedSupabaseAuth: string | null }>();
    store.set("proj-a", { id: "proj-a", ownerEmail: "owner@example.com", encryptedSupabaseAuth: null });
    store.set("proj-b", { id: "proj-b", ownerEmail: "owner@example.com", encryptedSupabaseAuth: null });

    setPrismaClientForTests({
      project: {
        findUnique: async ({ where }: { where: { id: string } }) => store.get(where.id) ?? null,
        update: async ({
          where,
          data,
        }: {
          where: { id: string };
          data: { encryptedSupabaseAuth: string };
        }) => {
          const row = store.get(where.id);
          if (!row) throw new Error("not found");
          row.encryptedSupabaseAuth = data.encryptedSupabaseAuth;
          return row;
        },
      },
    });

    try {
      const savedA = await saveProjectSupabaseAuth("proj-a", "owner@example.com", {
        supabaseToken: "sbp_token_project_a",
      });
      expect(savedA).toBe(true);
      expect(await getValidProjectSupabaseToken("proj-a", "owner@example.com")).toBe(
        "sbp_token_project_a",
      );
      expect(await getValidProjectSupabaseToken("proj-b", "owner@example.com")).toBeUndefined();
      expect(await getValidProjectSupabaseToken("proj-a", "other@example.com")).toBeUndefined();
    } finally {
      setPrismaClientForTests(undefined);
      delete process.env.DATABASE_URL;
    }
  });
});
