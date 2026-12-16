import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { redactTelemetryText, truncateBoundedText } from "../harness/guardrails";
import { setGeminiCliRunnerForTests } from "../harness/gemini-cli";
import { MultiModelRouter, resetRouterStateForTests, type RouterAttemptRecord, type RouterCompletionResult } from "../harness/router";
import { HarnessRunner } from "../harness/state-machine";
import { clearMemoryTracesForRun, listTraceSpans, stripHeavyTracePayloads } from "../infra/observability";
import { LocalSandboxProvider } from "../infra/sandbox";
import { saveSession } from "../infra/session";
import { runsRoute, startHarnessRun, type StoredRun } from "../routes/runs";
import { sessionsRoute } from "../routes/sessions";

describe("Session Inspector (/api/sessions & telemetry capture)", () => {
  test("redactTelemetryText scrubs Bearer tokens, API keys, Postgres passwords, and inline env secrets", () => {
    const sample = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
      "nvidia key nvapi-supersecret1234567890",
      "groq key gsk_testsecret9876543210",
      "stripe sk_live_51ABCDEF1234567890",
      "STRIPE_SECRET_KEY=sk_test_1234567890abcd",
      "postgresql://postgres:secretPass!123@db.example.supabase.co:5432/postgres",
      "const safe = process.env.STRIPE_SECRET_KEY;",
    ].join("\n");

    const redacted = redactTelemetryText(sample);
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiIs");
    expect(redacted).not.toContain("nvapi-supersecret1234567890");
    expect(redacted).not.toContain("gsk_testsecret9876543210");
    expect(redacted).not.toContain("51ABCDEF1234567890");
    expect(redacted).not.toContain("sk_test_1234567890abcd");
    expect(redacted).not.toContain("secretPass!123");
    expect(redacted).toContain("Bearer ***REDACTED***");
    expect(redacted).toContain("process.env.STRIPE_SECRET_KEY");

    const bounded = truncateBoundedText("abcdefghij", 4);
    expect(bounded.truncated).toBe(true);
    expect(bounded.text).toContain("abcd");
    expect(bounded.text).toContain("truncated 6 chars");
  });

  test("MultiModelRouter captures gemini-cli fallback attempt chain and TTFT latency", async () => {
    const prevChain = process.env.MODEL_TRIAGE_CHAIN;
    const prevGeminiCli = process.env.USE_GEMINI_CLI;
    process.env.USE_GEMINI_CLI = "1";
    process.env.MODEL_TRIAGE_CHAIN = "gemini-4-hydrogen-high,gemini-4-hydrogen-medium";
    resetRouterStateForTests();

    let callNum = 0;
    setGeminiCliRunnerForTests(async () => {
      callNum += 1;
      if (callNum === 1) {
        return { exitCode: 1, stdout: "", stderr: "429 rate limit exceeded" };
      }
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            response: '{"questions":[]}',
            usage: { input_tokens: 120, output_tokens: 15, total_tokens: 135 },
          },
        }),
      };
    });

    try {
      const router = new MultiModelRouter();
      const res = await router.chatCompletion({
        role: "triage",
        messages: [{ role: "user", content: "Check telemetry fallback" }],
      });

      expect(res.provider).toBe("gemini-cli");
      expect(res.model).toBe("gemini-4-hydrogen-medium");
      expect(res.usage?.totalTokens).toBe(135);
      expect(res.durationMs).toBeGreaterThanOrEqual(0);
      expect(res.attempts?.length).toBe(2);
      expect(res.attempts?.[0]?.provider).toBe("gemini-cli");
      expect(res.attempts?.[0]?.model).toBe("gemini-4-hydrogen-high");
      expect(res.attempts?.[0]?.status).toBe("NETWORK_ERROR");
      expect(res.attempts?.[1]?.provider).toBe("gemini-cli");
      expect(res.attempts?.[1]?.status).toBe("OK");
    } finally {
      setGeminiCliRunnerForTests(null);
      if (prevChain === undefined) delete process.env.MODEL_TRIAGE_CHAIN;
      else process.env.MODEL_TRIAGE_CHAIN = prevChain;
      if (prevGeminiCli === undefined) delete process.env.USE_GEMINI_CLI;
      else process.env.USE_GEMINI_CLI = prevGeminiCli;
      resetRouterStateForTests();
    }
  });

  test("/api/sessions is scoped: owner and admins read prompts, models, diffs & code after hibernation; other users get 404; .env.local blocked", async () => {
    const prevDb = process.env.DATABASE_URL;
    const prevSilent = process.env.SILENT_STRUCTURED_LOGS;
    const prevAdmins = process.env.ADMIN_EMAILS;
    delete process.env.DATABASE_URL;
    process.env.SILENT_STRUCTURED_LOGS = "1";
    process.env.ADMIN_EMAILS = "Admin@Example.com, ops@example.com";

    class TelemetryMockRouter extends MultiModelRouter {
      private coderStep = 0;

      override async generateJSON<T>(params: {
        role: "planner" | "coder" | "triage" | "fixer";
      }): Promise<{
        data: T;
        provider: "gemini-cli";
        model: string;
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
        ttftMs: number;
        attempts: RouterAttemptRecord[];
        rawText: string;
      }> {
        const spec = {
          appName: "session-inspect-app",
          summary: "Session inspector verification app",
          routes: ["/"],
          apiRoutes: ["/api/health"],
          dbTables: [],
          prismaSchema: "",
          storageBuckets: [],
          sqlMigration: "",
          envSpecs: [],
          packages: [],
          implementationPlan: ["Create minimal home page"],
        };
        return {
          data: spec as T,
          provider: "gemini-cli",
          model: "mock-planner-v1",
          promptTokens: 200,
          completionTokens: 80,
          totalTokens: 280,
          ttftMs: 42,
          attempts: [
            {
              provider: "gemini-cli",
              model: "mock-fallback-0",
              keyIndex: 1,
              status: "HTTP_ERROR",
              httpStatus: 429,
              durationMs: 18,
              error: "429 too many requests",
            },
            {
              provider: "gemini-cli",
              model: "mock-planner-v1",
              keyIndex: 1,
              status: "OK",
              httpStatus: 200,
              durationMs: 65,
              ttftMs: 42,
            },
          ],
          rawText: JSON.stringify(spec),
        };
      }

      override async chatCompletion(): Promise<RouterCompletionResult> {
        this.coderStep += 1;
        if (this.coderStep === 1) {
          return {
            provider: "gemini-cli",
            model: "mock-coder-v1",
            ttftMs: 31,
            usage: { promptTokens: 400, completionTokens: 120, totalTokens: 520 },
            attempts: [
              {
                provider: "gemini-cli",
                model: "mock-coder-v1",
                keyIndex: 1,
                status: "OK",
                httpStatus: 200,
                durationMs: 90,
                ttftMs: 31,
              },
            ],
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tc1",
                  type: "function",
                  function: {
                    name: "writeFile",
                    arguments: JSON.stringify({
                      path: "src/app/page.tsx",
                      content:
                        'export default function Home() { return <main><h1>Inspector OK</h1></main>; }\n',
                    }),
                  },
                },
              ],
            },
          };
        }
        return {
          provider: "gemini-cli",
          model: "mock-coder-v1",
          ttftMs: 12,
          usage: { promptTokens: 450, completionTokens: 25, totalTokens: 475 },
          attempts: [
            {
              provider: "gemini-cli",
              model: "mock-coder-v1",
              keyIndex: 1,
              status: "OK",
              httpStatus: 200,
              durationMs: 35,
              ttftMs: 12,
            },
          ],
          message: { role: "assistant", content: "Implemented home page cleanly." },
        };
      }
    }

    const app = new Hono();
    app.get("/login-owner", async (c) => {
      await saveSession(c, {
        googleUser: { id: "u-a", email: "owner@example.com", name: "Owner User" },
      });
      return c.json({ ok: true });
    });
    app.get("/login-viewer", async (c) => {
      await saveSession(c, {
        googleUser: { id: "u-b", email: "viewer@example.com", name: "Viewer User" },
      });
      return c.json({ ok: true });
    });
    app.get("/login-admin", async (c) => {
      await saveSession(c, {
        googleUser: { id: "u-c", email: "admin@example.com", name: "Admin User" },
      });
      return c.json({ ok: true });
    });
    app.route("/api/runs", runsRoute);
    app.route("/api/sessions", sessionsRoute);

    const runId = `run-sess-${crypto.randomUUID().slice(0, 8)}`;
    const sandboxProvider = new LocalSandboxProvider();

    try {
      // Seed run entry owned by owner@example.com via startHarnessRun so it is discoverable in runStore
      await startHarnessRun({
        existingRunId: runId,
        ownerEmail: "owner@example.com",
        prompt: "Build Acme Session Inspector App nvapi-secretShouldBeRedacted999",
        envVars: { STRIPE_SECRET_KEY: "sk_test_never_leak_me" },
        requirePlanApproval: false,
        deferExecution: true,
      });

      const runner = new HarnessRunner(new TelemetryMockRouter(), sandboxProvider, {
        maxRepairRetries: 0,
      });
      const result = await runner.run({
        runId,
        ownerEmail: "owner@example.com",
        prompt: "Build Acme Session Inspector App nvapi-secretShouldBeRedacted999",
        envVars: { STRIPE_SECRET_KEY: "sk_test_never_leak_me" },
        requirePlanApproval: false,
        keepServerAlive: false,
      });
      expect(result.state.phase).toBe("READY");

      // Sync executed state into runStore entry & destroy sandbox to simulate post-hibernation viewing
      const ownerLogin = await app.request("/login-owner");
      const ownerCookie = ownerLogin.headers.get("set-cookie")!.split(";")[0]!;
      const viewerLogin = await app.request("/login-viewer");
      const viewerCookie = viewerLogin.headers.get("set-cookie")!.split(";")[0]!;
      const adminLogin = await app.request("/login-admin");
      const adminCookie = adminLogin.headers.get("set-cookie")!.split(";")[0]!;

      // Wait—startHarnessRun created its own StoredRun in runStore; update its state snapshot for HTTP route test
      const { loadRunEntryAnyOwner } = await import("../routes/runs");
      const cached: StoredRun | undefined = await loadRunEntryAnyOwner(runId);
      expect(cached).toBeDefined();
      cached!.state = { ...result.state, sandboxState: "DESTROYED" };
      await result.sandbox?.destroy().catch(() => {});
      cached!.sandbox = undefined;

      // 1. Unauthenticated access rejected with 401
      const unauth = await app.request("/api/sessions");
      expect(unauth.status).toBe(401);

      // 2. Another signed-in, non-admin user cannot see or open the owner's run (S1)
      const viewerList = await app.request(`/api/sessions?q=${runId}`, {
        headers: { Cookie: viewerCookie },
      });
      expect(viewerList.status).toBe(200);
      const viewerListJson = (await viewerList.json()) as { sessions: Array<{ id: string }>; isAdmin: boolean };
      expect(viewerListJson.isAdmin).toBe(false);
      expect(viewerListJson.sessions.some((s) => s.id === runId)).toBe(false);
      for (const path of [
        `/api/sessions/${runId}`,
        `/api/sessions/${runId}/diff`,
        `/api/sessions/${runId}/file?path=${encodeURIComponent("src/app/page.tsx")}`,
        `/api/runs/${runId}`,
        `/api/runs/${runId}/traces`,
      ]) {
        const denied = await app.request(path, { headers: { Cookie: viewerCookie } });
        expect(denied.status).toBe(404);
        expect(await denied.text()).not.toContain("Inspector OK");
      }

      // 2b. The owner sees their own run in the list; an admin sees it too
      const ownerList = await app.request(`/api/sessions?q=${runId}`, {
        headers: { Cookie: ownerCookie },
      });
      expect(((await ownerList.json()) as { sessions: Array<{ id: string }> }).sessions.some((s) => s.id === runId)).toBe(true);
      const ownerDetail = await app.request(`/api/sessions/${runId}`, { headers: { Cookie: ownerCookie } });
      expect(ownerDetail.status).toBe(200);

      const listRes = await app.request(`/api/sessions?q=${runId}`, {
        headers: { Cookie: adminCookie },
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        sessions: Array<{ id: string; ownerEmail?: string; models: string[]; llmCalls: number }>;
      };
      expect(listJson.sessions.some((s) => s.id === runId && s.ownerEmail === "owner@example.com")).toBe(
        true,
      );
      const listed = listJson.sessions.find((s) => s.id === runId)!;
      expect(listed.models).toContain("gemini-cli/mock-planner-v1");
      expect(listed.models).toContain("gemini-cli/mock-coder-v1");
      expect(listed.llmCalls).toBe(3);

      // 3. Full detail inspector returns deduplicated systemPrompts, prompts/responses, tool args, model breakdown, snapshot diffs & files
      const detailRes = await app.request(`/api/sessions/${runId}`, {
        headers: { Cookie: adminCookie },
      });
      expect(detailRes.status).toBe(200);
      const detailText = await detailRes.text();
      expect(detailText).not.toContain("sk_test_never_leak_me");
      expect(detailText).not.toContain("nvapi-secretShouldBeRedacted999");

      const detail = JSON.parse(detailText) as {
        session: { id: string; envKeys: string[] };
        systemPrompts: Record<string, string>;
        modelBreakdown: Array<{
          role: string;
          model: string;
          calls: number;
          fallbacks: number;
          avgTtftMs: number | null;
        }>;
        spans: Array<{
          kind: string;
          name: string;
          attributes?: Record<string, unknown>;
        }>;
        files: string[];
        fileSource: string;
        diffs: Array<{ files: Array<{ path: string }> }>;
        diffSource: string;
      };

      expect(detail.session.envKeys).toEqual(["STRIPE_SECRET_KEY"]);
      expect(Object.keys(detail.systemPrompts).length).toBeGreaterThanOrEqual(2);
      expect(detail.modelBreakdown.some((m) => m.role === "planner" && m.fallbacks === 1)).toBe(true);
      expect(detail.modelBreakdown.some((m) => m.role === "coder" && m.calls === 2)).toBe(true);

      const writeToolSpan = detail.spans.find(
        (s) => s.kind === "TOOL_CALL" && s.name === "writeFile",
      );
      expect(typeof writeToolSpan?.attributes?.toolArgs).toBe("string");
      expect(String(writeToolSpan?.attributes?.toolArgs)).toContain("Inspector OK");

      expect(detail.fileSource).toBe("snapshot");
      expect(detail.files).toContain("src/app/page.tsx");
      expect(detail.diffSource).toBe("snapshot");
      expect(detail.diffs[0]?.files.some((f) => f.path === "src/app/page.tsx")).toBe(true);

      // 4. Snapshot file viewer reads code after VM destruction and strictly blocks .env.local
      const fileRes = await app.request(
        `/api/sessions/${runId}/file?path=${encodeURIComponent("src/app/page.tsx")}`,
        { headers: { Cookie: adminCookie } },
      );
      expect(fileRes.status).toBe(200);
      const fileJson = (await fileRes.json()) as { content: string };
      expect(fileJson.content).toContain("Inspector OK");

      const blockedEnvRes = await app.request(
        `/api/sessions/${runId}/file?path=${encodeURIComponent(".env.local")}`,
        { headers: { Cookie: adminCookie } },
      );
      expect(blockedEnvRes.status).toBe(403);

      // 5. Existing owner /api/runs/:id/traces stays lightweight (heavy prompt payloads stripped)
      const lightweightTraces = await app.request(`/api/runs/${runId}/traces`, {
        headers: { Cookie: ownerCookie },
      });
      expect(lightweightTraces.status).toBe(200);
      const lightJson = (await lightweightTraces.json()) as {
        spans: Array<{ attributes?: Record<string, unknown> }>;
      };
      for (const sp of lightJson.spans) {
        expect(sp.attributes?.messages).toBeUndefined();
        expect(sp.attributes?.systemPrompt).toBeUndefined();
        expect(sp.attributes?.toolOutput).toBeUndefined();
      }
      expect(stripHeavyTracePayloads(await listTraceSpans(runId)).every((s) => !s.attributes?.toolArgs)).toBe(
        true,
      );
    } finally {
      clearMemoryTracesForRun(runId);
      if (prevSilent === undefined) delete process.env.SILENT_STRUCTURED_LOGS;
      else process.env.SILENT_STRUCTURED_LOGS = prevSilent;
      if (prevAdmins === undefined) delete process.env.ADMIN_EMAILS;
      else process.env.ADMIN_EMAILS = prevAdmins;
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
    }
  }, 60_000);
});
