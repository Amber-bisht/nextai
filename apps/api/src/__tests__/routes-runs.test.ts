import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApp } from "../app";
import { appendRunEvent, type RunState, type StreamChunkEvent } from "../harness/state-machine";
import { setPrismaClientForTests } from "../infra/db";
import { runEventBus } from "../infra/observability";
import { captureSandboxSnapshot, isSnapshotPathAllowed } from "../infra/snapshots";
import {
  collectSandboxFilesForPublish,
  listCachedRuns,
  MIGRATE_DESTRUCTIVE_PHRASE,
  pushIdleSnapshotToPublishedRepo,
  setHarnessRunnerFactoryForTests,
  setSandboxProviderForTests,
  setStreamHeartbeatMsForTests,
  startHarnessRun,
  type StoredRun,
} from "../routes/runs";
import { FakeSandbox, FakeSandboxProvider, jsonRequest, loginCookie } from "./routes-fakes";

type IterateParams = Parameters<import("../harness/state-machine").HarnessRunner["iterate"]>[0];

const OWNER = "routes-owner@example.com";
const SUPABASE_REF = "abcdefghijklmnopqrst";
const provider = new FakeSandboxProvider();
const iterateCalls: IterateParams[] = [];
let runFails = false;
let iterateImpl: (p: IterateParams) => Promise<{ state: RunState }> = async (p) => {
  appendRunEvent(p.state, "READY", "done");
  return { state: p.state };
};
let restoreRunner: () => void = () => {};
let prevProvider: ReturnType<typeof setSandboxProviderForTests> | undefined;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const k of ["DATABASE_URL", "SILENT_STRUCTURED_LOGS", "RATE_LIMIT_WRITES_PER_MIN"]) savedEnv[k] = process.env[k];
  delete process.env.DATABASE_URL;
  process.env.SILENT_STRUCTURED_LOGS = "1";
  process.env.RATE_LIMIT_WRITES_PER_MIN = "0";
  prevProvider = setSandboxProviderForTests(provider);
  restoreRunner = setHarnessRunnerFactoryForTests(() => ({
    run: async () => {
      if (runFails) throw new Error("bad asset name");
      throw new Error("run not expected");
    },
    iterate: async (p) => {
      iterateCalls.push(p);
      return iterateImpl(p);
    },
    replan: async (p) => p.state,
  }));
});

afterAll(() => {
  restoreRunner();
  if (prevProvider) setSandboxProviderForTests(prevProvider);
  setStreamHeartbeatMsForTests(15_000);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function seedRun(opts: { phase?: RunState["phase"]; sandbox?: FakeSandbox } = {}): Promise<StoredRun> {
  const runId = await startHarnessRun({ ownerEmail: OWNER, prompt: "Build a todo app", deferExecution: true });
  const entry = listCachedRuns().find((e) => e.state.id === runId)!;
  entry.state.phase = opts.phase ?? "READY";
  if (opts.sandbox) {
    entry.sandbox = opts.sandbox;
    entry.state.sandboxState = "RUNNING";
  }
  return entry;
}

async function waitFor(cond: () => boolean, ms = 2000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("/iterate", () => {
  test("ignores a client confirmDestructive, resets the stored one, forwards mode and plan review, keeps the preview until mutation", async () => {
    const { app } = createApp();
    const cookie = await loginCookie(OWNER);
    const sandbox = new FakeSandbox("sb-live");
    const entry = await seedRun({ sandbox });
    entry.state.confirmDestructive = true;
    const server = await sandbox.startServer();
    entry.server = server;
    iterateCalls.length = 0;

    let release: () => void = () => {};
    iterateImpl = (p) =>
      new Promise((resolve) => {
        release = () => {
          appendRunEvent(p.state, "READY", "Answered");
          resolve({ state: p.state });
        };
      });

    const res = await app.request(
      `/api/runs/${entry.state.id}/iterate`,
      jsonRequest("POST", cookie, {
        prompt: "What does the footer do?",
        confirmDestructive: true,
        mode: "ask",
        requirePlanApproval: true,
      }),
    );
    expect(res.status).toBe(202);
    await waitFor(() => iterateCalls.length === 1);
    const call = iterateCalls[0]!;
    expect(call.confirmDestructive).toBe(false);
    expect(entry.state.confirmDestructive).toBe(false);
    expect(call.intent).toBe("ask");
    expect(call.requirePlanApproval).toBe(true);
    expect(call.runtimeEnv).toBeUndefined();
    // The preview is still running while the turn has not changed anything.
    expect(sandbox.serverStops).toBe(0);
    expect(entry.server).toBe(server);

    // A second request while busy is refused.
    const busy = await app.request(
      `/api/runs/${entry.state.id}/iterate`,
      jsonRequest("POST", cookie, { prompt: "Another change" }),
    );
    expect(busy.status).toBe(409);

    await call.onBeforeMutation!();
    expect(sandbox.serverStops).toBe(1);
    expect(entry.server).toBeUndefined();

    release();
    await waitFor(() => !entry.transitionBusy);
    expect(entry.state.phase).toBe("READY");
    iterateImpl = async (p) => {
      appendRunEvent(p.state, "READY", "done");
      return { state: p.state };
    };
  });

  test("works from FAILED with a dead sandbox: boots, restores the snapshot, writes Supabase + user env and passes it as runtimeEnv", async () => {
    const { app } = createApp();
    const cookie = await loginCookie(OWNER, { supabaseToken: "sbp_test_token" });
    const original = new FakeSandbox("sb-original", "/fake/original", {
      "package.json": "{}",
      "AGENTS.md": "rules",
      "src/app/page.tsx": "export default function P() { return null; }",
    });
    const entry = await seedRun({ phase: "FAILED", sandbox: original });
    await captureSandboxSnapshot(entry.state.id, original);
    original.alive = false;
    entry.state.supabaseProjectId = SUPABASE_REF;
    entry.state.envKeys = ["STRIPE_SECRET_KEY"];
    entry.pendingEnvVars = { STRIPE_SECRET_KEY: "sk_test_x" };
    entry.pendingDbPassword = "db-pass";
    iterateCalls.length = 0;

    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith(`/projects/${SUPABASE_REF}/api-keys`)) {
        return Response.json([
          { name: "anon", api_key: "anon-key" },
          { name: "service_role", api_key: "service-key" },
        ]);
      }
      if (url.endsWith(`/projects/${SUPABASE_REF}/config/database/pooler`)) {
        return Response.json([{ db_host: "aws-0-eu-west-1.pooler.supabase.com", db_name: "postgres" }]);
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    try {
      const bootedBefore = provider.booted.length;
      const res = await app.request(
        `/api/runs/${entry.state.id}/iterate`,
        jsonRequest("POST", cookie, { prompt: "Fix the build error" }),
      );
      expect(res.status).toBe(202);
      expect(((await res.json()) as { rehydrated: boolean }).rehydrated).toBe(true);
      await waitFor(() => iterateCalls.length === 1);

      const booted = provider.booted[bootedBefore]!;
      expect(entry.sandbox).toBe(booted);
      expect(booted.files.get("AGENTS.md")).toBe("rules");
      expect(booted.files.get("package.json")).toBe("{}");
      const written = booted.envWrites.at(-1)!;
      expect(written.NEXT_PUBLIC_SUPABASE_URL).toBe(`https://${SUPABASE_REF}.supabase.co`);
      expect(written.NEXT_PUBLIC_SUPABASE_ANON_KEY).toBe("anon-key");
      expect(written.DATABASE_URL).toContain("sslmode=require");
      expect(written.STRIPE_SECRET_KEY).toBe("sk_test_x");
      expect(iterateCalls[0]!.runtimeEnv).toEqual(written);
      expect(entry.state.envKeys).toContain("STRIPE_SECRET_KEY");
      expect(entry.state.envKeys).toContain("NEXT_PUBLIC_SUPABASE_URL");
      await waitFor(() => !entry.transitionBusy);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("a failed restore destroys the new sandbox and answers 503; no snapshot answers 409", async () => {
    const { app } = createApp();
    const cookie = await loginCookie(OWNER);
    const original = new FakeSandbox("sb-orig2", "/fake/orig2", { "src/a.ts": "export {}" });
    const entry = await seedRun({ phase: "READY", sandbox: original });
    await captureSandboxSnapshot(entry.state.id, original);
    original.alive = false;

    provider.failNextBootWrites = true;
    const bootedBefore = provider.booted.length;
    const res = await app.request(
      `/api/runs/${entry.state.id}/iterate`,
      jsonRequest("POST", cookie, { prompt: "Add a footer" }),
    );
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe("SANDBOX_RESTORE_FAILED");
    expect(provider.booted[bootedBefore]!.destroyed).toBe(true);
    expect(entry.sandbox).toBeUndefined();
    expect(entry.transitionBusy).toBe(false);

    const noSnap = await seedRun({ phase: "READY" });
    const res2 = await app.request(
      `/api/runs/${noSnap.state.id}/iterate`,
      jsonRequest("POST", cookie, { prompt: "Add a footer" }),
    );
    expect(res2.status).toBe(409);
    const json2 = (await res2.json()) as { error: string; code: string };
    expect(json2.code).toBe("SANDBOX_UNAVAILABLE");
    expect(typeof json2.error).toBe("string");
  });

  test("a crashing follow-up ends in FAILED with an event and clears the busy flag (H8)", async () => {
    const { app } = createApp();
    const cookie = await loginCookie(OWNER);
    const entry = await seedRun({ sandbox: new FakeSandbox("sb-crash") });
    iterateImpl = async () => {
      throw new Error("boom");
    };
    const res = await app.request(
      `/api/runs/${entry.state.id}/iterate`,
      jsonRequest("POST", cookie, { prompt: "Add a footer" }),
    );
    expect(res.status).toBe(202);
    await waitFor(() => entry.state.phase === "FAILED" && !entry.transitionBusy);
    expect(entry.state.events.at(-1)?.message).toContain("boom");
    iterateImpl = async (p) => {
      appendRunEvent(p.state, "READY", "done");
      return { state: p.state };
    };
  });

  test("a crashing build launcher records FAILED instead of leaving the run QUEUED (H8)", async () => {
    runFails = true;
    try {
      const runId = await startHarnessRun({ ownerEmail: OWNER, prompt: "Build a todo app" });
      const entry = listCachedRuns().find((e) => e.state.id === runId)!;
      await waitFor(() => entry.state.phase === "FAILED" && !entry.transitionBusy);
      expect(entry.state.error).toContain("bad asset name");
      expect(entry.state.events.at(-1)?.id).toBe(`${runId}-1`);
    } finally {
      runFails = false;
    }
  });
});

describe("/resume", () => {
  test("never shrinks envKeys (E4)", async () => {
    const { app } = createApp();
    const cookie = await loginCookie(OWNER);
    const entry = await seedRun({ phase: "AWAITING_CLARIFICATION", sandbox: new FakeSandbox("sb-resume") });
    entry.state.envKeys = ["NEXT_PUBLIC_SUPABASE_URL", "DATABASE_URL"];
    entry.pendingEnvVars = { STRIPE_SECRET_KEY: "sk_test_y" };
    entry.state.pendingFollowUpMode = true;
    entry.state.pendingFollowUpPrompt = "Add payments";
    iterateCalls.length = 0;

    const res = await app.request(
      `/api/runs/${entry.state.id}/resume`,
      jsonRequest("POST", cookie, { answers: { provider: "stripe" } }),
    );
    expect(res.status).toBe(200);
    expect(entry.state.envKeys).toEqual(
      expect.arrayContaining(["NEXT_PUBLIC_SUPABASE_URL", "DATABASE_URL", "STRIPE_SECRET_KEY"]),
    );
    await waitFor(() => iterateCalls.length === 1 && !entry.transitionBusy);
  });
});

describe("/migrate", () => {
  test("destructive needs the typed phrase and is refused while a transition runs", async () => {
    const { app } = createApp();
    const cookie = await loginCookie(OWNER);
    const sandbox = new FakeSandbox("sb-migrate", "/fake/migrate", { "prisma/schema.prisma": "model A { id Int @id }" });
    const entry = await seedRun({ sandbox });

    const noPhrase = await app.request(
      `/api/runs/${entry.state.id}/migrate`,
      jsonRequest("POST", cookie, { allowDestructive: true }),
    );
    expect(noPhrase.status).toBe(400);
    const noPhraseJson = (await noPhrase.json()) as { error: string; code: string };
    expect(noPhraseJson.code).toBe("CONFIRMATION_REQUIRED");
    expect(noPhraseJson.error).toContain(MIGRATE_DESTRUCTIVE_PHRASE);
    expect(sandbox.execCalls.length).toBe(0);

    entry.transitionBusy = true;
    const busy = await app.request(
      `/api/runs/${entry.state.id}/migrate`,
      jsonRequest("POST", cookie, { allowDestructive: true, confirmationPhrase: MIGRATE_DESTRUCTIVE_PHRASE }),
    );
    expect(busy.status).toBe(409);
    entry.transitionBusy = false;

    const safe = await app.request(`/api/runs/${entry.state.id}/migrate`, jsonRequest("POST", cookie, {}));
    expect(safe.status).toBe(200);
    expect(sandbox.execCalls.at(-1)).toEqual(["npx", "prisma", "db", "push"]);

    const ok = await app.request(
      `/api/runs/${entry.state.id}/migrate`,
      jsonRequest("POST", cookie, { allowDestructive: true, confirmationPhrase: MIGRATE_DESTRUCTIVE_PHRASE }),
    );
    expect(ok.status).toBe(200);
    expect(sandbox.execCalls.at(-1)).toEqual(["npx", "prisma", "db", "push", "--accept-data-loss"]);
    expect(entry.transitionBusy).toBe(false);
  });
});

async function readUntil(res: Response, predicate: (text: string) => boolean, ms = 3000): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + ms;
  try {
    while (!predicate(text)) {
      if (Date.now() > deadline) throw new Error(`stream timed out; got: ${text}`);
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((r) =>
          setTimeout(() => r({ done: true, value: undefined }), Math.max(1, deadline - Date.now())),
        ),
      ]);
      if (chunk.value) text += decoder.decode(chunk.value, { stream: true });
      if (chunk.done && !chunk.value) {
        if (predicate(text)) break;
        if (Date.now() > deadline) throw new Error(`stream ended; got: ${text}`);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text;
}

describe("/stream", () => {
  test("replays only events after Last-Event-ID", async () => {
    const { app } = createApp();
    const cookie = await loginCookie(OWNER);
    const entry = await seedRun({ phase: "QUEUED" });
    appendRunEvent(entry.state, "PREFLIGHT", "one");
    appendRunEvent(entry.state, "PLAN", "two");
    appendRunEvent(entry.state, "GENERATE_CODE", "three");
    appendRunEvent(entry.state, "READY", "four");
    const id = entry.state.id;

    const res = await app.request(`/api/runs/${id}/stream`, {
      headers: { Cookie: cookie, "Last-Event-ID": `${id}-2` },
    });
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    expect(res.headers.get("Cache-Control")).toBe("no-cache, no-transform");
    const text = await readUntil(res, (t) => t.includes("event: DONE"));
    expect(text).not.toContain(`id: ${id}-1\n`);
    expect(text).not.toContain(`id: ${id}-2\n`);
    expect(text).toContain(`id: ${id}-3\n`);
    expect(text).toContain(`id: ${id}-4\n`);
    expect(text).toContain(`"id":"${id}-4"`);

    const all = await app.request(`/api/runs/${id}/stream`, { headers: { Cookie: cookie } });
    const allText = await readUntil(all, (t) => t.includes("event: DONE"));
    expect(allText).toContain(`id: ${id}-1\n`);
  });

  test("sends heartbeats, live events and forwards reset tokens after flushing pending text", async () => {
    setStreamHeartbeatMsForTests(20);
    const { app } = createApp();
    const cookie = await loginCookie(OWNER);
    const entry = await seedRun({ phase: "AWAITING_PLAN_APPROVAL", sandbox: new FakeSandbox("sb-stream") });
    appendRunEvent(entry.state, "AWAITING_PLAN_APPROVAL", "review the plan");
    const id = entry.state.id;

    const res = await app.request(`/api/runs/${id}/stream`, { headers: { Cookie: cookie } });
    const withPing = await readUntil(res, (t) => t.includes(": ping"));
    expect(withPing).toContain(`id: ${id}-1\n`);

    // Live: a follow-up streams text, resets, and finishes.
    const live = await app.request(`/api/runs/${id}/stream`, { headers: { Cookie: cookie, "Last-Event-ID": `${id}-1` } });
    const tokens: StreamChunkEvent[] = [];
    const unsubscribe = runEventBus.subscribe(id, (raw) => {
      const msg = JSON.parse(raw) as { kind: string; chunk?: StreamChunkEvent };
      if (msg.kind === "token" && msg.chunk) tokens.push(msg.chunk);
    });
    entry.state.phase = "READY";
    iterateImpl = async (p) => {
      const base = { runId: id, phase: "GENERATE_CODE" as const, role: "coder" as const, timestamp: new Date().toISOString() };
      p.onStreamChunk?.({ ...base, channel: "content", delta: "partial " });
      p.onStreamChunk?.({ ...base, channel: "reset", delta: "" });
      p.onStreamChunk?.({ ...base, channel: "content", delta: "again" });
      appendRunEvent(p.state, "READY", "finished");
      p.onEvent?.(p.state.events.at(-1)!, p.state);
      return { state: p.state };
    };
    const iter = await app.request(`/api/runs/${id}/iterate`, jsonRequest("POST", cookie, { prompt: "Add a footer" }));
    expect(iter.status).toBe(202);
    const liveText = await readUntil(live, (t) => t.includes("event: DONE"));
    unsubscribe();
    expect(liveText).not.toContain(`id: ${id}-1\n`);
    expect(liveText).toContain("finished");
    expect(tokens.map((t) => t.channel)).toEqual(["content", "reset", "content"]);
    expect(tokens[0]!.delta).toBe("partial ");
    expect(liveText.indexOf('"channel":"reset"')).toBeGreaterThan(liveText.indexOf("partial "));
    await waitFor(() => !entry.transitionBusy);
    iterateImpl = async (p) => {
      appendRunEvent(p.state, "READY", "done");
      return { state: p.state };
    };
  });
});

describe("snapshot / publish filters (T2)", () => {
  test("keep .gitignore and .env.example, drop .git and env files", async () => {
    const sandbox = new FakeSandbox("sb-publish", "/fake/publish", {
      ".gitignore": "node_modules\n",
      ".github/workflows/ci.yml": "on: push",
      ".git/config": "[core]",
      ".env.local": "SECRET=1",
      ".env.example": "SECRET=",
      "src/app/page.tsx": "export default function P() { return null; }",
      "public/logo.png": "png-bytes",
    });
    const { files, textFiles } = await collectSandboxFilesForPublish(sandbox);
    const paths = files.map((f) => f.path).sort();
    expect(paths).toEqual([".env.example", ".github/workflows/ci.yml", ".gitignore", "public/logo.png", "src/app/page.tsx"]);
    expect(files.find((f) => f.path === "public/logo.png")!.encoding).toBe("base64");
    expect(textFiles.some((f) => f.path === ".gitignore")).toBe(true);
    expect(isSnapshotPathAllowed(".gitignore")).toBe(true);
    expect(isSnapshotPathAllowed(".git")).toBe(false);
  });
});

describe("idle auto-push (S4)", () => {
  function fakeProjectDb(repoUrl?: string) {
    process.env.DATABASE_URL = "postgresql://fake:fake@127.0.0.1:1/fake";
    setPrismaClientForTests({
      project: {
        findUnique: async () =>
          repoUrl === undefined
            ? null
            : {
                id: "proj-x",
                ownerEmail: OWNER,
                name: "x",
                prompt: "x",
                runId: "run-x",
                design: null,
                envKeys: [],
                assets: [],
                supabaseProjectId: null,
                supabaseProjectName: null,
                githubRepoName: null,
                githubVisibility: "private",
                repoUrl,
                vercelDeployUrl: null,
                status: "READY",
                creditsUsed: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
              },
      },
      workspaceSnapshot: { updateMany: async () => ({ count: 1 }) },
      userSession: { findMany: async () => [] },
    });
  }

  function cleanup() {
    setPrismaClientForTests(undefined);
    delete process.env.DATABASE_URL;
  }

  const state = (): RunState =>
    ({
      id: "run-x",
      ownerEmail: OWNER,
      prompt: "Build a todo app",
      phase: "READY",
      envKeys: [],
      assets: [],
      checkpoints: [],
      attempts: [],
      totalTokens: 0,
      startedAt: Date.now(),
      events: [],
    }) as RunState;

  test("never creates a repo when the project was not published", async () => {
    const calls: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response("{}", { status: 500 });
    }) as unknown as typeof fetch;
    fakeProjectDb(undefined);
    try {
      const res = await pushIdleSnapshotToPublishedRepo({
        state: state(),
        githubToken: "gho_test",
        files: [{ path: "src/a.ts", content: "export {}", encoding: "utf-8" }],
      });
      expect(res).toEqual({ pushed: false, skippedReason: "no_published_repo" });
      expect(calls).toEqual([]);
    } finally {
      globalThis.fetch = prevFetch;
      cleanup();
    }
  });

  test("scans before pushing to a published repo and skips on a secret", async () => {
    const calls: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response(JSON.stringify({ message: "nope" }), { status: 500 });
    }) as unknown as typeof fetch;
    fakeProjectDb("https://github.com/someone/app");
    try {
      const leaked = await pushIdleSnapshotToPublishedRepo({
        state: state(),
        githubToken: "gho_test",
        files: [
          {
            path: "src/lib/pay.ts",
            content: 'export const key = "sk_live_51ABCDEFGHIJKLMNOPQRSTUVWX1234567890abcd";\n',
            encoding: "utf-8",
          },
        ],
      });
      expect(leaked.pushed).toBe(false);
      expect(leaked.skippedReason).toBe("scan_failed");
      expect(calls).toEqual([]);

      const clean = await pushIdleSnapshotToPublishedRepo({
        state: state(),
        githubToken: "gho_test",
        files: [{ path: "src/a.ts", content: "export const a = 1;\n", encoding: "utf-8" }],
      });
      expect(clean.pushed).toBe(false);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((u) => u.includes("/repos/someone/app"))).toBe(true);
      expect(calls.some((u) => u.includes("/user/repos"))).toBe(false);
    } finally {
      globalThis.fetch = prevFetch;
      cleanup();
    }
  });
});

describe("/env-export", () => {
  test("requires auth and enforces ownership", async () => {
    const { app } = createApp();
    const otherCookie = await loginCookie("other-user@example.com");
    const entry = await seedRun();
    entry.pendingEnvVars = { API_KEY: "secret-123" };

    const unauth = await app.request(`/api/runs/${entry.state.id}/env-export`);
    expect(unauth.status).toBe(401);

    const forbidden = await app.request(`/api/runs/${entry.state.id}/env-export`, {
      headers: { cookie: otherCookie },
    });
    expect(forbidden.status).toBe(404);
  });

  test("returns 404 when no env vars are configured yet", async () => {
    const { app } = createApp();
    const cookie = await loginCookie(OWNER);
    const entry = await seedRun();
    entry.pendingEnvVars = undefined;

    const res = await app.request(`/api/runs/${entry.state.id}/env-export`, {
      headers: { cookie },
    });
    expect(res.status).toBe(404);
  });

  test("downloads formatted .env.local without platform-only provisioning secrets even when hibernated", async () => {
    const { app } = createApp();
    const cookie = await loginCookie(OWNER);
    const entry = await seedRun();
    entry.sandbox = undefined;
    entry.state.sandboxState = "DESTROYED";
    entry.pendingEnvVars = {
      DATABASE_URL: "postgresql://user:pass@db.example.com:5432/app",
      NEXT_PUBLIC_APP_NAME: "My Store App",
      SUPABASE_GOOGLE_CLIENT_ID: "platform-client-id",
      SUPABASE_GOOGLE_CLIENT_SECRET: "platform-client-secret",
      SUPABASE_DB_PASSWORD: "raw-db-password",
    };

    const res = await app.request(`/api/runs/${entry.state.id}/env-export`, {
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename=".env.local"');
    expect(res.headers.get("cache-control")).toBe("no-store, private");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const body = await res.text();
    expect(body).toContain("DATABASE_URL=postgresql://user:pass@db.example.com:5432/app\n");
    expect(body).toContain('NEXT_PUBLIC_APP_NAME="My Store App"\n');
    expect(body).not.toContain("SUPABASE_GOOGLE_CLIENT_ID");
    expect(body).not.toContain("SUPABASE_GOOGLE_CLIENT_SECRET");
    expect(body).not.toContain("SUPABASE_DB_PASSWORD");
    expect(body).not.toContain("platform-client-secret");
    expect(body).not.toContain("raw-db-password");
  });
});

describe("/wake", () => {
  test("installs missing snapshot deps, skips duplicate prisma generate, and emits READY over SSE", async () => {
    const { app } = createApp();
    const cookie = await loginCookie(OWNER);
    const entry = await seedRun({ phase: "READY" });
    const src = new FakeSandbox("sb-wake-src", "/fake/src", {
      "package.json": JSON.stringify({
        name: "app",
        scripts: { build: "prisma generate && next build" },
        dependencies: { stripe: "^23.4.0" },
      }),
    });
    await captureSandboxSnapshot(entry.state.id, src);

    const execEnvs: Array<{ argv: string[]; env?: Record<string, string> }> = [];
    const origBoot = provider.boot.bind(provider);
    provider.boot = async (runId, envVars) => {
      const sb = (await origBoot(runId, envVars)) as FakeSandbox;
      sb.execArgv = (async (argv: string[], opts?: { env?: Record<string, string> }) => {
        sb.execCalls.push(argv);
        execEnvs.push({ argv, env: opts?.env });
        if (argv[0] === "node" && argv[1] === "-e") {
          return { exitCode: 1, stdout: "stripe\n", stderr: "", durationMs: 1, timedOut: false };
        }
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false };
      }) as FakeSandbox["execArgv"];
      return sb;
    };

    try {
      const res = await app.request(`/api/runs/${entry.state.id}/wake`, {
        method: "POST",
        headers: { cookie },
      });
      expect(res.status).toBe(202);
      await waitFor(() => !entry.transitionBusy && entry.state.phase === "READY" && Boolean(entry.state.previewUrl));
      expect(entry.state.sandboxState).toBe("RUNNING");
      expect(execEnvs.some((e) => e.argv[0] === "npm" && e.argv[1] === "install" && e.argv.includes("--include=dev"))).toBe(true);
      expect(execEnvs.some((e) => e.argv[0] === "npx" && e.argv[1] === "prisma")).toBe(false);
      const buildCall = execEnvs.find((e) => e.argv[0] === "npm" && e.argv[1] === "run" && e.argv[2] === "build");
      expect(buildCall?.env?.NEXTAI_SKIP_BUILD_TYPECHECK).toBe("1");
    } finally {
      provider.boot = origBoot;
    }
  });

  test("destroys sandbox on build failure and reports error tail instead of Prisma banner head", async () => {
    const { app } = createApp();
    const cookie = await loginCookie(OWNER);
    const entry = await seedRun({ phase: "READY" });
    const src = new FakeSandbox("sb-wake-fail-src", "/fake/fail", {
      "package.json": JSON.stringify({
        name: "app",
        scripts: { build: "prisma generate && next build" },
      }),
    });
    await captureSandboxSnapshot(entry.state.id, src);

    let bootedSb: FakeSandbox | undefined;
    const origBoot = provider.boot.bind(provider);
    provider.boot = async (runId, envVars) => {
      const sb = (await origBoot(runId, envVars)) as FakeSandbox;
      bootedSb = sb;
      sb.execArgv = async (argv) => {
        sb.execCalls.push(argv);
        if (argv[0] === "npm" && argv[1] === "run" && argv[2] === "build") {
          return {
            exitCode: 1,
            stdout: "Prisma update available banner",
            stderr: `REAL ERROR: Can't resolve 'stripe' ${"x".repeat(700)}`,
            durationMs: 1,
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false };
      };
      return sb;
    };

    try {
      const res = await app.request(`/api/runs/${entry.state.id}/wake`, {
        method: "POST",
        headers: { cookie },
      });
      expect(res.status).toBe(202);
      await waitFor(() => !entry.transitionBusy && entry.state.phase === "FAILED");
      expect(bootedSb?.destroyed).toBe(true);
      expect(entry.state.sandboxState).toBe("DESTROYED");
      expect(entry.state.previewUrl).toBeUndefined();
      expect(entry.state.error).toContain("x".repeat(20));
      expect(entry.state.error).not.toContain("Prisma update available banner");
    } finally {
      provider.boot = origBoot;
    }
  });
});
