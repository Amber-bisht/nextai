import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { MultiModelRouter, type ChatMessage, type RouterCompletionResult } from "../harness/router";
import { compactLoopHistory, HarnessRunner } from "../harness/state-machine";
import { clearMemoryTracesForRun, listTraceSpans } from "../infra/observability";
import { LocalSandboxProvider } from "../infra/sandbox";
import { saveSession } from "../infra/session";
import { applyApprovedPlanSubmission, cancelAndDestroyRun, runsRoute, startHarnessRun, type StoredRun } from "../routes/runs";

describe("Reliability & Lifecycle Regression Fixes", () => {
  test("POST /cancel and /confirm reject persist FAILED phase and emit DONE on SSE", async () => {
    const prevDb = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;

    const app = new Hono();
    app.get("/test-login", async (c) => {
      await saveSession(c, {
        googleUser: { id: "u-rel", email: "rel@example.com", name: "Rel Tester" },
      });
      return c.json({ ok: true });
    });
    app.route("/api/runs", runsRoute);

    let queuedRunId = "";
    let confirmRunId = "";
    try {
      const login = await app.request("/test-login");
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

      // 1. Cancel a queued run -> must set phase=FAILED and close SSE with DONE
      queuedRunId = await startHarnessRun({
        ownerEmail: "rel@example.com",
        prompt: "Build a dashboard",
        deferExecution: true,
      });

      const cancelRes = await app.request(`/api/runs/${queuedRunId}/cancel`, {
        method: "POST",
        headers: { Cookie: cookie },
      });
      expect(cancelRes.status).toBe(200);

      const getCancelled = await app.request(`/api/runs/${queuedRunId}`, {
        headers: { Cookie: cookie },
      });
      const cancelledJson = (await getCancelled.json()) as { phase: string; error?: string };
      expect(cancelledJson.phase).toBe("FAILED");
      expect(cancelledJson.error).toContain("Cancelled by user");

      const sseCancel = await app.request(`/api/runs/${queuedRunId}/stream`, {
        headers: { Cookie: cookie },
      });
      const sseCancelText = await sseCancel.text();
      expect(sseCancelText).toContain("event: DONE");
      expect(sseCancelText).toContain('"phase":"FAILED"');

      // 2. Destructive prompt pauses at AWAITING_CONFIRMATION without LLM keys; rejecting sets phase=FAILED
      const createRes = await app.request("/api/runs", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Please delete all db tables immediately" }),
      });
      expect(createRes.status).toBe(202);
      const created = (await createRes.json()) as { runId: string };
      confirmRunId = created.runId;

      // Wait briefly for deterministic preflight pause
      for (let i = 0; i < 30; i++) {
        const check = await app.request(`/api/runs/${confirmRunId}`, {
          headers: { Cookie: cookie },
        });
        const snap = (await check.json()) as { phase: string };
        if (snap.phase === "AWAITING_CONFIRMATION") break;
        await Bun.sleep(20);
      }

      const rejectRes = await app.request(`/api/runs/${confirmRunId}/confirm`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ confirmed: false }),
      });
      expect(rejectRes.status).toBe(200);
      const rejectJson = (await rejectRes.json()) as { state: { phase: string } };
      expect(rejectJson.state.phase).toBe("FAILED");

      const getRejected = await app.request(`/api/runs/${confirmRunId}`, {
        headers: { Cookie: cookie },
      });
      const rejectedSnap = (await getRejected.json()) as { phase: string };
      expect(rejectedSnap.phase).toBe("FAILED");

      const sseReject = await app.request(`/api/runs/${confirmRunId}/stream`, {
        headers: { Cookie: cookie },
      });
      const sseRejectText = await sseReject.text();
      expect(sseRejectText).toContain("event: DONE");
    } finally {
      if (queuedRunId) await cancelAndDestroyRun(queuedRunId);
      if (confirmRunId) await cancelAndDestroyRun(confirmRunId);
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
    }
  });

  test("compactLoopHistory shrinks oversized older tool_calls arguments while keeping valid JSON", () => {
    const hugeArgs = JSON.stringify({
      path: "src/app/big/page.tsx",
      content: "x".repeat(5000),
    });
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "prompt" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "tc_1",
            type: "function",
            function: { name: "writeFile", arguments: hugeArgs },
          },
        ],
      },
      { role: "tool", tool_call_id: "tc_1", content: "y".repeat(1000) },
      // tail (last 6)
      { role: "assistant", content: "t1" },
      { role: "user", content: "t2" },
      { role: "assistant", content: "t3" },
      { role: "user", content: "t4" },
      { role: "assistant", content: "t5" },
      { role: "user", content: "t6" },
    ];

    const compacted = compactLoopHistory(messages, 1000);
    const middleAssistant = compacted[2]!;
    const parsedArgs = JSON.parse(middleAssistant.tool_calls![0]!.function.arguments) as {
      path?: string;
      _compactedChars?: number;
    };
    expect(parsedArgs.path).toBe("src/app/big/page.tsx");
    expect(parsedArgs._compactedChars).toBe(hugeArgs.length);
    expect(compacted[3]!.content!.length).toBeLessThan(400);
  });

  test("Phase spans flush without clobbering and gate-aware rollback fires on regression", async () => {
    const prevSilent = process.env.SILENT_STRUCTURED_LOGS;
    const prevDb = process.env.DATABASE_URL;
    process.env.SILENT_STRUCTURED_LOGS = "1";
    delete process.env.DATABASE_URL;

    class RegressionRouter extends MultiModelRouter {
      private coderCalls = 0;
      private fixerCalls = 0;
      private triageCalls = 0;

      override async generateJSON<T>(params: {
        role: "planner" | "coder" | "triage" | "fixer";
      }): Promise<{ data: T; provider: "gemini-cli"; model: string; totalTokens: number }> {
        if (params.role === "planner") {
          return {
            data: {
              appName: "regression-check",
              summary: "Regression rollback test app",
              routes: ["/"],
              apiRoutes: ["/api/health"],
              dbTables: [],
              prismaSchema: "",
              storageBuckets: [],
              sqlMigration: "",
              packages: [],
              implementationPlan: ["Write home page"],
            } as T,
            provider: "gemini-cli",
            model: "mock-planner",
            totalTokens: 20,
          };
        }
        this.triageCalls += 1;
        return {
          data: {
            rootCauseSummary: `Failure pass ${this.triageCalls}`,
            targetFiles: ["src/app/page.tsx"],
            minimalFixHint: "Fix page.tsx",
          } as T,
          provider: "gemini-cli",
          model: "mock-triage",
          totalTokens: 10,
        };
      }

      override async chatCompletion(params: {
        role: "planner" | "coder" | "triage" | "fixer";
      }): Promise<RouterCompletionResult> {
        if (params.role === "coder") {
          this.coderCalls += 1;
          if (this.coderCalls === 1) {
            // Attempt 0 will fail Gate 0.5 with 1 violation (no-next-router)
            return {
              provider: "gemini-cli",
              model: "mock-coder",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "c1",
                    type: "function",
                    function: {
                      name: "writeFile",
                      arguments: JSON.stringify({
                        path: "src/app/page.tsx",
                        content:
                          "import { useRouter } from 'next/router';\nexport default function Home() { void useRouter; return <main>Hello</main>; }\n",
                      }),
                    },
                  },
                ],
              },
            };
          }
          return {
            provider: "gemini-cli",
            model: "mock-coder",
            message: { role: "assistant", content: "Done." },
          };
        }

        // Fixer: first repair creates 2 Gate 0.5 violations (regression: 2 > 1!),
        // triggering rollback; second repair fixes cleanly!
        this.fixerCalls += 1;
        if (this.fixerCalls === 1) {
          return {
            provider: "gemini-cli",
            model: "mock-fixer",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "f1",
                  type: "function",
                  function: {
                    name: "writeFile",
                    arguments: JSON.stringify({
                      path: "src/app/page.tsx",
                      content:
                        "import { useRouter } from 'next/router';\nexport const getServerSideProps = async () => ({ props: {} });\nexport default function Home() { void useRouter; return <main>Bad</main>; }\n",
                    }),
                  },
                },
              ],
            },
          };
        }
        if (this.fixerCalls === 2) {
          return {
            provider: "gemini-cli",
            model: "mock-fixer",
            message: { role: "assistant", content: "Patched 1" },
          };
        }
        if (this.fixerCalls === 3) {
          return {
            provider: "gemini-cli",
            model: "mock-fixer",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "f2",
                  type: "function",
                  function: {
                    name: "writeFile",
                    arguments: JSON.stringify({
                      path: "src/app/page.tsx",
                      content:
                        'export default function Home() { return <main className="p-8"><h1>Fixed Clean App</h1><p>This app content is verified by Gate 2 runtime checks.</p></main>; }\n',
                    }),
                  },
                },
              ],
            },
          };
        }
        return {
          provider: "gemini-cli",
          model: "mock-fixer",
          message: { role: "assistant", content: "Fixed cleanly." },
        };
      }
    }

    const runId = `rel-trace-${Date.now()}`;
    const runner = new HarnessRunner(new RegressionRouter(), new LocalSandboxProvider(), {
      maxRepairRetries: 3,
    });
    const { state, sandbox, server } = await runner.run({
      runId,
      prompt: "Build a clean app",
      keepServerAlive: false,
    });

    try {
      expect(state.phase).toBe("READY");
      const spans = await listTraceSpans(runId);
      const phaseNames = spans.filter((s) => s.kind === "PHASE").map((s) => s.phase);
      expect(phaseNames).toContain("PREFLIGHT");
      expect(phaseNames).toContain("PLAN");
      expect(phaseNames).toContain("BOOT_SANDBOX");
      expect(phaseNames).toContain("GENERATE_CODE");
      expect(phaseNames).toContain("GATE_CHECK");
      expect(spans.some((s) => s.kind === "ROLLBACK")).toBe(true);
    } finally {
      clearMemoryTracesForRun(runId);
      await server?.stop().catch(() => {});
      await sandbox?.destroy().catch(() => {});
      if (prevSilent === undefined) delete process.env.SILENT_STRUCTURED_LOGS;
      else process.env.SILENT_STRUCTURED_LOGS = prevSilent;
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
    }
  }, 60_000);

  test("Fast-Build pauses at AWAITING_PLAN_APPROVAL on required envSpecs and plan approval validates + writes .env.local", async () => {
    const prevDb = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;

    class PlanEnvMockRouter extends MultiModelRouter {
      override async generateJSON<T>(params: {
        role: "planner" | "coder" | "triage" | "fixer";
      }): Promise<{ data: T; provider: "gemini-cli"; model: string; totalTokens: number }> {
        if (params.role === "planner") {
          return {
            data: {
              appName: "typed-env-saas",
              summary: "Webhook SaaS requiring webhook URL and secret",
              routes: ["/"],
              apiRoutes: ["/api/health", "/api/webhook"],
              dbTables: [],
              prismaSchema: "",
              storageBuckets: [],
              sqlMigration: "",
              envSpecs: [
                {
                  name: "WEBHOOK_TARGET_URL",
                  valueType: "url",
                  required: true,
                  description: "Destination webhook URL",
                  example: "https://hooks.example.com/events",
                },
                {
                  name: "STRIPE_SECRET_KEY",
                  valueType: "secret",
                  required: true,
                  description: "Stripe secret API key",
                },
                {
                  name: "ENABLE_SANDBOX_FALLBACK",
                  valueType: "boolean",
                  required: false,
                  description: "Enable mock fallback when Stripe is disabled",
                },
              ],
              packages: [],
              implementationPlan: ["Build webhook handler"],
            } as T,
            provider: "gemini-cli",
            model: "mock-planner",
            totalTokens: 20,
          };
        }
        return {
          data: { status: "CLEAR", summary: "ok", questions: [] } as T,
          provider: "gemini-cli",
          model: "mock-triage",
          totalTokens: 5,
        };
      }
    }

    const runId = `run-env-${crypto.randomUUID().slice(0, 8)}`;
    const sandboxProvider = new LocalSandboxProvider();
    let liveSandbox: Awaited<ReturnType<LocalSandboxProvider["boot"]>> | undefined;

    try {
      const runner = new HarnessRunner(new PlanEnvMockRouter(), sandboxProvider, {
        maxRepairRetries: 0,
      });

      // Even with requirePlanApproval: false (Fast Build), interactiveMode pauses because required envSpecs are unconfigured
      const fastPauseRes = await runner.run({
        runId,
        prompt: "Build AcmeFlow webhook hub with dark minimal layout",
        requirePlanApproval: false,
        interactiveMode: true,
        siteNameProvided: true,
        clarificationAnswers: { site_name: "AcmeFlow", brand_logo: "auto-generate-svg" },
        design: {
          themeMode: "dark",
          palettePreset: "modern-slate",
          styleMood: "minimal",
          fontStyle: "sans",
        },
      });

      expect(fastPauseRes.state.phase).toBe("AWAITING_PLAN_APPROVAL");
      expect(fastPauseRes.state.appSpec?.envSpecs?.map((s) => s.name)).toEqual([
        "WEBHOOK_TARGET_URL",
        "STRIPE_SECRET_KEY",
        "ENABLE_SANDBOX_FALLBACK",
      ]);

      // Non-DB integration secrets sent early to /resume are rejected cleanly with 400
      const app = new Hono();
      app.get("/test-login", async (c) => {
        await saveSession(c, {
          googleUser: { id: "u-env", email: "env@example.com", name: "Env Tester" },
        });
        return c.json({ ok: true });
      });
      app.route("/api/runs", runsRoute);
      const login = await app.request("/test-login");
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const createClarifyRes = await app.request("/api/runs", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Build a clean SaaS invoice portal" }),
      });
      expect(createClarifyRes.status).toBe(202);
      const { runId: clarifyId } = (await createClarifyRes.json()) as { runId: string };
      for (let i = 0; i < 40; i++) {
        const snapRes = await app.request(`/api/runs/${clarifyId}`, {
          headers: { Cookie: cookie },
        });
        const snap = (await snapRes.json()) as { phase: string };
        if (snap.phase === "AWAITING_CLARIFICATION") break;
        await Bun.sleep(25);
      }
      const earlyResumeRes = await app.request(`/api/runs/${clarifyId}/resume`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          answers: { site_name: "InvoiceHub" },
          envVars: { STRIPE_SECRET_KEY: "sk_test_too_early" },
        }),
      });
      expect(earlyResumeRes.status).toBe(400);
      const earlyErr = (await earlyResumeRes.json()) as { error?: string };
      expect(earlyErr.error).toContain("typed envSpecs");
      await cancelAndDestroyRun(clarifyId).catch(() => {});

      // Apply plan approval against an iterate sandbox; rejects bad types, then persists & syncs .env.local
      liveSandbox = await sandboxProvider.boot(`${runId}-iter`, {
        NEXT_PUBLIC_EXISTING: "keep-me",
      });
      const storedEntry: StoredRun = {
        state: fastPauseRes.state,
        sandbox: liveSandbox,
        activeStreams: 0,
      };

      const badUrl = await applyApprovedPlanSubmission({
        runId,
        entry: storedEntry,
        envVars: {
          WEBHOOK_TARGET_URL: "not-a-valid-url",
          STRIPE_SECRET_KEY: "sk_test_999",
        },
      });
      expect(badUrl.ok).toBe(false);
      if (!badUrl.ok) {
        expect(badUrl.error).toContain("valid URL");
      }

      // Attempt client tamper trying to inject undeclared key in appSpec.envSpecs must fail
      const tampered = await applyApprovedPlanSubmission({
        runId,
        entry: storedEntry,
        appSpec: {
          ...fastPauseRes.state.appSpec!,
          envSpecs: [
            ...fastPauseRes.state.appSpec!.envSpecs,
            { name: "MALICIOUS_EXTRA", valueType: "string", required: false, description: "" },
          ],
        },
        envVars: {
          WEBHOOK_TARGET_URL: "https://hooks.example.com/v1",
          STRIPE_SECRET_KEY: "sk_test_999",
          MALICIOUS_EXTRA: "injected",
        },
      });
      expect(tampered.ok).toBe(false);
      if (!tampered.ok) {
        expect(tampered.error).toContain("not declared");
      }

      const okRes = await applyApprovedPlanSubmission({
        runId,
        entry: storedEntry,
        envVars: {
          WEBHOOK_TARGET_URL: "https://hooks.example.com/v1",
          STRIPE_SECRET_KEY: "sk_test_999",
          ENABLE_SANDBOX_FALLBACK: "True",
        },
      });
      expect(okRes.ok).toBe(true);
      expect(storedEntry.state.planApproved).toBe(true);
      expect(storedEntry.state.envKeys).toEqual(
        expect.arrayContaining([
          "WEBHOOK_TARGET_URL",
          "STRIPE_SECRET_KEY",
          "ENABLE_SANDBOX_FALLBACK",
        ]),
      );

      const envLocal = readFileSync(join(liveSandbox.workDir, ".env.local"), "utf8");
      expect(envLocal).toContain("NEXT_PUBLIC_EXISTING=keep-me");
      expect(envLocal).toContain("WEBHOOK_TARGET_URL=https://hooks.example.com/v1");
      expect(envLocal).toContain("STRIPE_SECRET_KEY=sk_test_999");
      expect(envLocal).toContain("ENABLE_SANDBOX_FALLBACK=true");
    } finally {
      clearMemoryTracesForRun(runId);
      await liveSandbox?.destroy().catch(() => {});
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
    }
  }, 30_000);
});
