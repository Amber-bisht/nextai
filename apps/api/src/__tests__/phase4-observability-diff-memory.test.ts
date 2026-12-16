import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  parseDefaultModelFromModelsOutput,
  setGeminiCliRunnerForTests,
} from "../harness/gemini-cli";
import { MultiModelRouter, resetRouterStateForTests, type ChatMessage, type RouterCompletionResult, type StreamTokenChunk } from "../harness/router";
import { formatConversationMemoryBlock, HarnessRunner, type ConversationTurn, type StreamChunkEvent } from "../harness/state-machine";
import {
  clearMemoryTracesForRun,
  EventFanoutBus,
  flushTelemetry,
  listTraceSpans,
  newTraceId,
  recordTraceSpan,
  summarizeRunTraces,
} from "../infra/observability";
import { LocalSandboxProvider, parseUnifiedGitDiff } from "../infra/sandbox";
import { saveSession } from "../infra/session";
import { runsRoute, cancelAndDestroyRun, startHarnessRun } from "../routes/runs";

describe("Phase 4: Token Streaming, Conversation Memory, Diff/Rollback & Observability", () => {
  test("parseUnifiedGitDiff parses file stats cleanly and excludes .env files", () => {
    const res = parseUnifiedGitDiff({
      fromHash: "1111111",
      toHash: "2222222",
      nameStatusStdout: "M\tsrc/app/page.tsx\nA\t.env.local\nA\t.env.example\n",
      rawPatch: [
        "diff --git a/src/app/page.tsx b/src/app/page.tsx",
        "--- a/src/app/page.tsx",
        "+++ b/src/app/page.tsx",
        "@@ -1,2 +1,3 @@",
        " export default function Home() {",
        "+  const updated = true;",
        "   return null;",
        " }",
        "diff --git a/.env.local b/.env.local",
        "+++ b/.env.local",
        "+DATABASE_URL=secret",
        "diff --git a/.env.example b/.env.example",
        "+++ b/.env.example",
        "+DATABASE_URL=",
      ].join("\n"),
    });

    expect(res.files.map((f) => f.path)).toEqual(["src/app/page.tsx", ".env.example"]);
    expect(res.files[0]?.additions).toBe(1);
    expect(res.files[0]?.deletions).toBe(0);
    expect(res.files[0]?.status).toBe("modified");
  });

  test("LocalSandboxProvider supports gitCheckpoints, gitDiff, and gitRollback without removing .env.local", async () => {
    const provider = new LocalSandboxProvider();
    const sandbox = await provider.boot("test-p4-git", { MY_SECRET: "keep-me" });
    try {
      const baseHash = await sandbox.gitCheckpoint("chk-base");
      await sandbox.writeFile("src/app/phase4-note.txt", "hello phase 4\nline 2\n");
      const editHash = await sandbox.gitCheckpoint("chk-edit");

      const checkpoints = await sandbox.gitCheckpoints();
      expect(checkpoints.length).toBeGreaterThanOrEqual(2);
      expect(checkpoints.some((c) => c.hash === editHash)).toBe(true);

      const diff = await sandbox.gitDiff(baseHash, editHash);
      expect(diff.files.some((f) => f.path === "src/app/phase4-note.txt" && f.status === "added")).toBe(
        true,
      );

      await sandbox.gitRollback(baseHash);
      const filesAfter = await sandbox.listFiles();
      expect(filesAfter).not.toContain("src/app/phase4-note.txt");
      // .env.local stays intact after git clean -fd
      const envCheck = await sandbox.execArgv(["test", "-f", ".env.local"]);
      expect(envCheck.exitCode).toBe(0);
    } finally {
      await sandbox.destroy();
    }
  }, 30_000);

  test("Observability spans redact secrets, aggregate summaries, and clear cleanly", async () => {
    const prevSilent = process.env.SILENT_STRUCTURED_LOGS;
    const prevDb = process.env.DATABASE_URL;
    process.env.SILENT_STRUCTURED_LOGS = "1";
    delete process.env.DATABASE_URL;
    const runId = `trace-test-${Date.now()}`;
    const traceId = newTraceId();

    try {
      await recordTraceSpan({
        runId,
        traceId,
        kind: "PHASE",
        name: "phase:PLAN",
        phase: "PLAN",
        durationMs: 1200,
      });
      await recordTraceSpan({
        runId,
        traceId,
        kind: "LLM_CALL",
        name: "planner:generateJSON",
        phase: "PLAN",
        provider: "gemini-cli",
        model: "mock-model",
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        credits: 0.25,
        durationMs: 850,
      });
      await recordTraceSpan({
        runId,
        traceId,
        kind: "TOOL_CALL",
        name: "writeFile",
        phase: "GENERATE_CODE",
        status: "ERROR",
        durationMs: 40,
        error: "Failed connecting to postgresql://postgres:secretpw123@db.example.com:5432/postgres",
      });
      await recordTraceSpan({
        runId,
        traceId,
        kind: "ROLLBACK",
        name: "rollback:abc1234",
        phase: "REPAIR",
        durationMs: 120,
      });

      // Inserts are queued; drain them before reading back.
      await flushTelemetry();
      const spans = await listTraceSpans(runId);
      expect(spans.length).toBe(4);
      expect(spans[2]?.error).not.toContain("secretpw123");

      const summary = summarizeRunTraces(spans);
      expect(summary.spanCount).toBe(4);
      expect(summary.llmCalls).toBe(1);
      expect(summary.toolCalls).toBe(1);
      expect(summary.rollbacks).toBe(1);
      expect(summary.errorSpans).toBe(1);
      expect(summary.totalTokens).toBe(150);
      expect(summary.totalCredits).toBe(0.25);

      clearMemoryTracesForRun(runId);
      expect((await listTraceSpans(runId)).length).toBe(0);
    } finally {
      if (prevSilent === undefined) delete process.env.SILENT_STRUCTURED_LOGS;
      else process.env.SILENT_STRUCTURED_LOGS = prevSilent;
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
    }
  });

  test("EventFanoutBus delivers local messages and unsubscribes cleanly", () => {
    const bus = new EventFanoutBus(undefined);
    const received: string[] = [];
    const unsub = bus.subscribe("run-bus-1", (payload) => received.push(payload));
    bus.publish("run-bus-1", { hello: "world" });
    unsub();
    bus.publish("run-bus-1", { hello: "ignored" });
    bus.close();

    expect(received.length).toBe(1);
    expect(JSON.parse(received[0]!)).toEqual({ hello: "world" });
  });

  test("MultiModelRouter streams gemini-cli content, tool_calls, and token usage", async () => {
    const prevCli = process.env.USE_GEMINI_CLI;
    process.env.USE_GEMINI_CLI = "1";
    resetRouterStateForTests();

    setGeminiCliRunnerForTests(async () => ({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          model: "gemini-4-hydrogen-high",
          response: JSON.stringify({
            content: "Thinking...",
            tool_calls: [
              { id: "call_1", name: "writeFile", arguments: { path: "src/app/page.tsx" } },
            ],
          }),
          usage: { input_tokens: 20, output_tokens: 15, total_tokens: 35 },
        },
      }),
    }));

    try {
      const router = new MultiModelRouter();
      const chunks: StreamTokenChunk[] = [];
      const res = await router.chatCompletion({
        role: "triage",
        messages: [{ role: "user", content: "hi" }],
        tools: [
          {
            type: "function",
            function: { name: "writeFile", description: "Write file", parameters: { type: "object" } },
          },
        ],
        onToken: (c) => chunks.push(c),
      });

      expect(res.provider).toBe("gemini-cli");
      expect(res.model).toBe("gemini-4-hydrogen-high");
      expect(res.attempts?.[0]?.model).toBe("gemini-4-hydrogen-high");
      expect(res.message.content).toBe("Thinking...");
      expect(res.message.tool_calls?.[0]?.function.name).toBe("writeFile");
      expect(res.message.tool_calls?.[0]?.function.arguments).toBe('{"path":"src/app/page.tsx"}');
      expect(res.usage?.totalTokens).toBe(35);
      expect(chunks.some((c) => c.channel === "content" && c.delta === "Thinking...")).toBe(true);
      expect(chunks.some((c) => c.channel === "tool_args")).toBe(true);
      expect(
        parseDefaultModelFromModelsOutput(
          "\rFetching available models...\n\x1b[36mgemini-4-hydrogen-high\x1b[0m    Gemini 4 Hydrogen (High)\ngemini-4-hydrogen-xhigh   Gemini 4 Hydrogen (XHigh)\n",
        ),
      ).toBe("gemini-4-hydrogen-high");
    } finally {
      setGeminiCliRunnerForTests(null);
      if (prevCli === undefined) delete process.env.USE_GEMINI_CLI;
      else process.env.USE_GEMINI_CLI = prevCli;
      resetRouterStateForTests();
    }
  });

  test("formatConversationMemoryBlock formats turns concisely and HarnessRunner records turns, traces, and token chunks", async () => {
    const sampleTurns: ConversationTurn[] = [
      {
        id: "turn-1",
        timestamp: new Date().toISOString(),
        mode: "initial",
        prompt: "Create a minimalist notes app",
        summary: "Built clean notes workspace",
        routes: ["/"],
        filesChanged: ["modified:src/app/page.tsx"],
        checkpoint: "abcdef1234567",
        status: "READY",
        creditsUsed: 0.4,
      },
    ];
    const block = formatConversationMemoryBlock(sampleTurns);
    expect(block).toContain("<conversation_memory>");
    expect(block).toContain("Create a minimalist notes app");
    expect(block).toContain("modified:src/app/page.tsx");

    class MockStreamingRouter extends MultiModelRouter {
      private callCount = 0;
      public capturedPlannerPrompts: string[] = [];

      override async generateJSON<T>(params: {
        role: "planner" | "coder" | "triage" | "fixer";
        messages: ChatMessage[];
        onToken?: (c: StreamTokenChunk) => void;
      }): Promise<{
        data: T;
        provider: "gemini-cli";
        model: string;
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
      }> {
        this.capturedPlannerPrompts.push(params.messages[1]?.content ?? "");
        params.onToken?.({ channel: "content", delta: '{"appName":"p4-demo"}' });
        return {
          data: {
            appName: "p4-demo",
            summary: "Demo app",
            routes: ["/"],
            apiRoutes: ["/api/health"],
            dbTables: [],
            prismaSchema: "",
            storageBuckets: [],
            sqlMigration: "",
            packages: [],
            implementationPlan: ["Update home page"],
          } as T,
          provider: "gemini-cli",
          model: "mock-planner",
          promptTokens: 50,
          completionTokens: 25,
          totalTokens: 75,
        };
      }

      override async chatCompletion(params: {
        role: "planner" | "coder" | "triage" | "fixer";
        messages: ChatMessage[];
        onToken?: (c: StreamTokenChunk) => void;
      }): Promise<RouterCompletionResult> {
        this.callCount += 1;
        params.onToken?.({ channel: "content", delta: "Writing home page" });
        if (this.callCount % 2 === 1) {
          return {
            provider: "gemini-cli",
            model: "mock-coder",
            usage: { promptTokens: 40, completionTokens: 30, totalTokens: 70 },
            message: {
              role: "assistant",
              content: "Updating page",
              tool_calls: [
                {
                  id: `call_${this.callCount}`,
                  type: "function",
                  function: {
                    name: "writeFile",
                    arguments: JSON.stringify({
                      path: "src/app/page.tsx",
                      content:
                        'export default function Home() { return <main className="p-8"><h1>Phase 4 Verified App</h1><p>Working preview content here for Gate 2 length check and clean DOM rendering.</p></main>; }\n',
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
          usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
          message: { role: "assistant", content: "Done." },
        };
      }
    }

    const prevSilent = process.env.SILENT_STRUCTURED_LOGS;
    const prevDb = process.env.DATABASE_URL;
    process.env.SILENT_STRUCTURED_LOGS = "1";
    delete process.env.DATABASE_URL;

    const router = new MockStreamingRouter();
    const runner = new HarnessRunner(router, new LocalSandboxProvider(), { maxRepairRetries: 0 });
    const runId = `p4-runner-${Date.now()}`;
    const streamed: StreamChunkEvent[] = [];

    const first = await runner.run({
      runId,
      prompt: "Build a clean landing page",
      keepServerAlive: false,
      onStreamChunk: (c) => streamed.push(c),
    });

    try {
      expect(first.state.phase).toBe("READY");
      expect(first.state.conversationTurns?.length).toBe(1);
      expect(first.state.conversationTurns?.[0]?.mode).toBe("initial");
      expect(streamed.length).toBeGreaterThan(0);

      expect(first.sandbox).toBeTruthy();
      const second = await runner.iterate({
        state: first.state,
        sandbox: first.sandbox!,
        followUpPrompt: "Add a welcome subtitle",
        keepServerAlive: false,
        onStreamChunk: (c) => streamed.push(c),
      });

      expect(second.state.phase).toBe("READY");
      expect(second.state.conversationTurns?.length).toBe(2);
      expect(second.state.conversationTurns?.[1]?.mode).toBe("iterate");
      // Verify iterate planner received structured conversation memory from turn 1
      expect(router.capturedPlannerPrompts[1]).toContain("<conversation_memory>");

      await flushTelemetry();
      const spans = await listTraceSpans(runId);
      const summary = summarizeRunTraces(spans);
      expect(summary.llmCalls).toBeGreaterThanOrEqual(4);
      expect(summary.toolCalls).toBeGreaterThanOrEqual(2);
      expect(summary.gateChecks).toBeGreaterThanOrEqual(2);
    } finally {
      clearMemoryTracesForRun(runId);
      await first.server?.stop().catch(() => {});
      await first.sandbox?.destroy().catch(() => {});
      if (prevSilent === undefined) delete process.env.SILENT_STRUCTURED_LOGS;
      else process.env.SILENT_STRUCTURED_LOGS = prevSilent;
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
    }
  }, 60_000);

  test("Phase 4 HTTP routes (/checkpoints, /diff, /rollback, /traces) enforce auth and hash validation", async () => {
    const prevDb = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;

    const app = new Hono();
    app.get("/test-login", async (c) => {
      await saveSession(c, {
        googleUser: { id: "u-p4", email: "p4@example.com", name: "Phase4 Tester" },
      });
      return c.json({ ok: true });
    });
    app.route("/api/runs", runsRoute);

    let createdRunId = "";
    try {
      const unauthTrace = await app.request("/api/runs/missing/traces");
      expect(unauthTrace.status).toBe(401);

      const login = await app.request("/test-login");
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

      createdRunId = await startHarnessRun({
        ownerEmail: "p4@example.com",
        prompt: "Test Phase 4 route access",
        deferExecution: true,
      });

      const badDiff = await app.request(`/api/runs/${createdRunId}/diff?from=invalid-hash!`, {
        headers: { Cookie: cookie },
      });
      expect(badDiff.status).toBe(400);

      const cpRes = await app.request(`/api/runs/${createdRunId}/checkpoints`, {
        headers: { Cookie: cookie },
      });
      expect(cpRes.status).toBe(200);
      const cpJson = (await cpRes.json()) as { checkpoints: unknown[]; sandboxState: string };
      expect(Array.isArray(cpJson.checkpoints)).toBe(true);

      const tracesRes = await app.request(`/api/runs/${createdRunId}/traces`, {
        headers: { Cookie: cookie },
      });
      expect(tracesRes.status).toBe(200);
      const tracesJson = (await tracesRes.json()) as {
        summary: { spanCount: number };
        spans: unknown[];
      };
      expect(Array.isArray(tracesJson.spans)).toBe(true);

      const rollbackNoSandbox = await app.request(`/api/runs/${createdRunId}/rollback`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ commitHash: "abcdef1" }),
      });
      expect(rollbackNoSandbox.status).toBe(400);
    } finally {
      if (createdRunId) {
        await cancelAndDestroyRun(createdRunId);
      }
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
    }
  });
});
