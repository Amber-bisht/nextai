import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { MultiModelRouter, type ChatMessage, type RouterCompletionResult } from "../harness/router";
import { compactLoopHistory, HarnessRunner } from "../harness/state-machine";
import { clearMemoryTracesForRun, listTraceSpans } from "../infra/observability";
import { LocalSandboxProvider } from "../infra/sandbox";
import { saveSession } from "../infra/session";
import { cancelAndDestroyRun, runsRoute, startHarnessRun } from "../routes/runs";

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
      }): Promise<{ data: T; provider: "nvidia"; model: string; totalTokens: number }> {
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
            provider: "nvidia",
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
          provider: "nvidia",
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
              provider: "nvidia",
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
            provider: "nvidia",
            model: "mock-coder",
            message: { role: "assistant", content: "Done." },
          };
        }

        // Fixer: first repair creates 2 Gate 0.5 violations (regression: 2 > 1!),
        // triggering rollback; second repair fixes cleanly!
        this.fixerCalls += 1;
        if (this.fixerCalls === 1) {
          return {
            provider: "nvidia",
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
            provider: "nvidia",
            model: "mock-fixer",
            message: { role: "assistant", content: "Patched 1" },
          };
        }
        if (this.fixerCalls === 3) {
          return {
            provider: "nvidia",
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
          provider: "nvidia",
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
});
