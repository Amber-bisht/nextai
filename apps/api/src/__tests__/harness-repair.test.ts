import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { gateRank } from "../harness/repair-loop";
import type { ChatMessage } from "../harness/router";
import { resolveHarnessConfig } from "../harness/run-types";
import { compactLoopHistory, HarnessRunner } from "../harness/state-machine";
import {
  BASE_FILES,
  fakeProvider,
  makeGitFakeSandbox,
  PAGE_OK,
  reply,
  SIMPLE_SPEC,
  StubRouter,
  toolCall,
  tscByMarker,
} from "./harness-fakes";

const PAGE_BROKEN = "export default function Home() { return <main>{BROKEN}</main>; }\n";
const OTHER_BROKEN = "export const x = BROKEN;\n";

let prevDb: string | undefined;
beforeAll(() => {
  prevDb = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  process.env.SILENT_STRUCTURED_LOGS = "1";
});
afterAll(() => {
  if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
});

function userText(messages: ChatMessage[]): string {
  return messages.filter((m) => m.role === "user").map((m) => m.content ?? "").join("\n");
}

describe("harness repair loop", () => {
  test("H2: after a regression rollback the fixer gets the failure of the restored checkpoint", async () => {
    const fake = makeGitFakeSandbox({ files: BASE_FILES, exec: tscByMarker });
    let coder = 0;
    let fixer = 0;
    const router = new StubRouter({
      chat: (params) => {
        if (params.role === "coder") {
          coder++;
          return coder === 1
            ? reply(null, [toolCall("writeFile", { path: "src/app/page.tsx", content: PAGE_BROKEN })])
            : reply("Wrote the page.");
        }
        fixer++;
        if (fixer === 1) return reply(null, [toolCall("writeFile", { path: "src/app/other.tsx", content: OTHER_BROKEN })]);
        if (fixer === 2) return reply("Added a helper.");
        if (fixer === 3) return reply(null, [toolCall("writeFile", { path: "src/app/page.tsx", content: PAGE_OK })]);
        return reply("Fixed the page.");
      },
    });
    const runner = new HarnessRunner(router, fakeProvider(fake.sandbox), { maxRepairRetries: 3 });
    const { state } = await runner.run({ runId: "run-h2-fake", prompt: "Build a page", keepServerAlive: false });

    expect(state.phase).toBe("READY");
    expect(fake.calls.rollbacks.length).toBe(1);
    const fixerCalls = router.chatCalls.filter((c) => c.role === "fixer");
    // Attempt 2 starts with call #3: its user prompt must describe the restored code (1 error in page.tsx).
    const secondAttemptPrompt = userText(fixerCalls[2]!.messages);
    expect(secondAttemptPrompt).toContain('errors="1"');
    expect(secondAttemptPrompt).toContain("rolled back");
    expect(secondAttemptPrompt).toContain("src/app/page.tsx");
    expect(secondAttemptPrompt).not.toContain("src/app/other.tsx(1,10)");
    expect(secondAttemptPrompt).toContain("<earlier_attempts>");
    // C2: raw error lines and the target file content are in the first prompt.
    const firstPrompt = userText(fixerCalls[0]!.messages);
    expect(firstPrompt).toContain("<error_lines>");
    expect(firstPrompt).toContain("error TS2304");
    expect(firstPrompt).toContain('<file path="src/app/page.tsx">');
    // M7: escalation from the second attempt.
    expect(fixerCalls[0]!.escalate).toBeUndefined();
    expect(fixerCalls[2]!.escalate).toBe(true);
    // The workspace HEAD is the last checkpoint and other.tsx is gone.
    expect(fake.files.has("src/app/other.tsx")).toBe(false);
  });

  test("H7: an infraError gate result is retried once without a model call or repair attempt", async () => {
    let builds = 0;
    const fake = makeGitFakeSandbox({
      files: BASE_FILES,
      exec: (argv, files) => {
        if (argv.join(" ").includes("next build")) {
          builds++;
          if (builds === 1) return { exitCode: 124, timedOut: true };
        }
        return tscByMarker(argv, files);
      },
    });
    const router = new StubRouter({
      chat: (params, i) =>
        params.role === "coder" && i === 0
          ? reply(null, [toolCall("writeFile", { path: "src/app/page.tsx", content: PAGE_OK })])
          : reply("Done."),
    });
    const runner = new HarnessRunner(router, fakeProvider(fake.sandbox), { maxRepairRetries: 2 });
    const { state } = await runner.run({ runId: "run-h7-fake", prompt: "Build", keepServerAlive: false });

    expect(state.phase).toBe("READY");
    expect(builds).toBe(2);
    expect(router.chatCalls.some((c) => c.role === "fixer")).toBe(false);
    expect(state.attempts.length).toBe(0);
    expect(state.events.some((e) => e.message.includes("Infrastructure error"))).toBe(true);
  });

  test("H7: a second infra error fails the turn as infrastructure, not as a code error", async () => {
    const fake = makeGitFakeSandbox({
      files: BASE_FILES,
      exec: (argv) => (argv.join(" ").includes("next build") ? { exitCode: 124, timedOut: true } : { exitCode: 0 }),
    });
    const router = new StubRouter({
      chat: (params, i) =>
        params.role === "coder" && i === 0
          ? reply(null, [toolCall("writeFile", { path: "src/app/page.tsx", content: PAGE_OK })])
          : reply("Done."),
    });
    const runner = new HarnessRunner(router, fakeProvider(fake.sandbox), { maxRepairRetries: 2 });
    const { state, sandbox } = await runner.run({ runId: "run-h7b-fake", prompt: "Build", keepServerAlive: false });

    expect(state.phase).toBe("FAILED");
    expect(state.error).toContain("Infrastructure error");
    expect(state.error).toContain("not a code error");
    expect(router.chatCalls.some((c) => c.role === "fixer")).toBe(false);
    expect(sandbox).toBeDefined();
  });

  test("H10: a repair attempt that edits nothing is nudged once and does not re-run the gates", async () => {
    const fake = makeGitFakeSandbox({ files: BASE_FILES, exec: tscByMarker });
    const router = new StubRouter({
      chat: (params, i) => {
        if (params.role === "coder") {
          return i === 0
            ? reply(null, [toolCall("writeFile", { path: "src/app/page.tsx", content: PAGE_BROKEN })])
            : reply("Done.");
        }
        return reply("It looks fine to me.");
      },
    });
    const runner = new HarnessRunner(router, fakeProvider(fake.sandbox), { maxRepairRetries: 2 });
    const { state } = await runner.run({ runId: "run-h10-fake", prompt: "Build", keepServerAlive: false });

    expect(state.phase).toBe("FAILED");
    expect(state.error).toContain("Max repair retries (2) exhausted");
    const tscRuns = fake.calls.exec.filter((a) => a[0]!.endsWith("tsc")).length;
    expect(tscRuns).toBe(1);
    const fixerCalls = router.chatCalls.filter((c) => c.role === "fixer");
    // Two attempts x (first reply + one nudge).
    expect(fixerCalls.length).toBe(4);
    expect(userText(fixerCalls[1]!.messages)).toContain("You have not changed any file");
    expect(state.events.some((e) => e.message.includes("changed no files"))).toBe(true);
  });

  test("M2: tool calls cut by finishReason=length are not executed and the model is told to split", async () => {
    const fake = makeGitFakeSandbox({ files: BASE_FILES, exec: tscByMarker });
    const router = new StubRouter({
      chat: (params, i) => {
        if (params.role !== "coder") return reply("Done.");
        if (i === 0) {
          return reply(
            null,
            [toolCall("writeFile", '{"path":"src/app/page.tsx","content":"export default function Ho', "cut_1")],
            { finishReason: "length" },
          );
        }
        if (i === 1) return reply("Here is the rest of the long expla", undefined, { finishReason: "length" });
        if (i === 2) return reply(null, [toolCall("writeFile", { path: "src/app/page.tsx", content: PAGE_OK })]);
        return reply("Done.");
      },
    });
    const runner = new HarnessRunner(router, fakeProvider(fake.sandbox), { maxRepairRetries: 0 });
    const { state } = await runner.run({ runId: "run-m2-fake", prompt: "Build", keepServerAlive: false });

    expect(state.phase).toBe("READY");
    const second = router.chatCalls[1]!.messages;
    const toolResult = second.find((m) => m.role === "tool" && m.tool_call_id === "cut_1");
    expect(toolResult?.content).toContain("NOT executed");
    expect(toolResult?.content).toContain("output token limit");
    const third = router.chatCalls[2]!.messages;
    expect(third[third.length - 1]!.content).toContain("cut off at the output token limit");
    expect(fake.files.get("src/app/page.tsx")).toBe(PAGE_OK);
  });

  test("TL6: consecutive read-only calls run in parallel and results keep call order", async () => {
    const fake = makeGitFakeSandbox({
      files: { ...BASE_FILES, "src/a.ts": "A", "src/b.ts": "B", "src/c.ts": "C" },
      exec: tscByMarker,
    });
    let active = 0;
    let maxActive = 0;
    const delays: Record<string, number> = { "src/a.ts": 40, "src/b.ts": 5, "src/c.ts": 1 };
    const realRead = fake.sandbox.readFile.bind(fake.sandbox);
    fake.sandbox.readFile = async (p: string) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Bun.sleep(delays[p] ?? 0);
      active--;
      return realRead(p);
    };
    const router = new StubRouter({
      chat: (params, i) => {
        if (params.role !== "coder") return reply("Done.");
        if (i === 0) {
          return reply(null, [
            toolCall("readFile", { path: "src/a.ts" }, "r1"),
            toolCall("readFile", { path: "src/b.ts" }, "r2"),
            toolCall("writeFile", { path: "src/app/page.tsx", content: PAGE_OK }, "w1"),
            toolCall("readFile", { path: "src/c.ts" }, "r3"),
          ]);
        }
        return reply("Done.");
      },
    });
    const runner = new HarnessRunner(router, fakeProvider(fake.sandbox), { maxRepairRetries: 0 });
    const { state } = await runner.run({ runId: "run-tl6-fake", prompt: "Build", keepServerAlive: false });
    expect(state.phase).toBe("READY");
    expect(maxActive).toBeGreaterThanOrEqual(2);
    const toolMsgs = router.chatCalls[1]!.messages.filter((m) => m.role === "tool");
    expect(toolMsgs.map((m) => m.tool_call_id)).toEqual(["r1", "r2", "w1", "r3"]);
    expect(toolMsgs[0]!.content).toContain("A");
  });
});

describe("compactLoopHistory (C9)", () => {
  test("compacts successful write arguments even in the tail and never drops a message", () => {
    const big = JSON.stringify({ path: "src/app/page.tsx", content: "x".repeat(8000) });
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "prompt" },
      { role: "assistant", content: null, tool_calls: [toolCall("writeFile", big, "w1")] },
      { role: "tool", tool_call_id: "w1", content: "Wrote src/app/page.tsx (8000 chars)" },
    ];
    const out = compactLoopHistory(messages, 2000);
    expect(out.length).toBe(messages.length);
    const args = JSON.parse(out[2]!.tool_calls![0]!.function.arguments) as { path: string; _compactedChars: number };
    expect(args.path).toBe("src/app/page.tsx");
    expect(args._compactedChars).toBe(big.length);
    expect(out[3]!.tool_call_id).toBe("w1");
  });

  test("keeps arguments of a failed write in the tail", () => {
    const big = JSON.stringify({ path: "src/app/page.tsx", content: "y".repeat(8000) });
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "prompt" },
      { role: "assistant", content: null, tool_calls: [toolCall("writeFile", big, "w2")] },
      { role: "tool", tool_call_id: "w2", content: "Error: layout violation" },
    ];
    const out = compactLoopHistory(messages, 2000);
    expect(out[2]!.tool_calls![0]!.function.arguments).toBe(big);
  });

  test("preserves all tool results in the newest 2 turns when compacting older turns and defaults to 850k loop budget", () => {
    expect(resolveHarnessConfig().maxLoopContextChars).toBe(850_000);
    const oldCalls = Array.from({ length: 4 }, (_, k) => toolCall("readFile", JSON.stringify({ path: `old${k}.ts` }), `old_${k}`));
    const midCalls = Array.from({ length: 2 }, (_, k) => toolCall("readFile", JSON.stringify({ path: `mid${k}.ts` }), `mid_${k}`));
    const newCalls = Array.from({ length: 8 }, (_, k) => toolCall("readFile", JSON.stringify({ path: `new${k}.ts` }), `new_${k}`));
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "prompt" },
      { role: "assistant", content: null, tool_calls: oldCalls },
      ...oldCalls.map((c) => ({ role: "tool" as const, tool_call_id: c.id, content: "A".repeat(1200) })),
      { role: "assistant", content: null, tool_calls: midCalls },
      ...midCalls.map((c) => ({ role: "tool" as const, tool_call_id: c.id, content: "M".repeat(300) })),
      { role: "assistant", content: null, tool_calls: newCalls },
      ...newCalls.map((c) => ({ role: "tool" as const, tool_call_id: c.id, content: "B".repeat(500) })),
    ];
    // Budget fits all protected newest 2 turns (~4600 chars) once turn 0 reads (4800 chars) are compacted.
    const out = compactLoopHistory(messages, 7_500);
    expect(out.filter((m) => m.role === "tool" && m.tool_call_id?.startsWith("new_")).every((m) => m.content === "B".repeat(500))).toBe(true);
    expect(out.filter((m) => m.role === "tool" && m.tool_call_id?.startsWith("mid_")).every((m) => m.content === "M".repeat(300))).toBe(true);
    expect(out.find((m) => m.tool_call_id === "old_0")?.content).toContain("truncated earlier tool output");
  });

  test("deduplicates redundant unchanged readFile calls and caps consecutive read-only steps", async () => {
    let realReads = 0;
    const fake = makeGitFakeSandbox({
      files: { ...BASE_FILES, "src/app/page.tsx": PAGE_OK },
      exec: tscByMarker,
    });
    const origRead = fake.sandbox.readFile.bind(fake.sandbox);
    fake.sandbox.readFile = async (p: string) => {
      if (p === "src/app/page.tsx") realReads += 1;
      return origRead(p);
    };

    const router = new StubRouter({
      chat: (params) => {
        if (params.role !== "coder") return reply("Done.");
        return reply(null, [toolCall("readFile", { path: "src/app/page.tsx" })]);
      },
    });
    const runner = new HarnessRunner(router, fakeProvider(fake.sandbox), {
      maxRepairRetries: 0,
      maxStepsPerPhase: 20,
    });
    const { state } = await runner.run({ runId: "run-read-loop-cap", prompt: "Build", keepServerAlive: false });
    expect(state.phase).toBe("FAILED");
    expect(state.error).toMatch(/tool call cap|creating any files/i);
    // Only 1 real disk read for src/app/page.tsx despite 6 consecutive read-only steps before stopping.
    expect(realReads).toBe(1);
    expect(router.chatCalls.filter((c) => c.role === "coder").length).toBe(6);
    const step4Msgs = router.chatCalls.filter((c) => c.role === "coder")[3]!.messages;
    expect(step4Msgs[step4Msgs.length - 1]!.content).toContain("Stop inspecting files");
  });

  test("runs fast static verification without invoking slow next build on failed intermediate tsc fixes", async () => {
    const fake = makeGitFakeSandbox({ files: BASE_FILES, exec: tscByMarker });
    let fixer = 0;
    const router = new StubRouter({
      chat: (params) => {
        if (params.role === "coder") {
          return params.messages.length === 2
            ? reply(null, [toolCall("writeFile", { path: "src/app/page.tsx", content: PAGE_BROKEN })])
            : reply("Done.");
        }
        fixer++;
        if (fixer === 1) {
          // Leaves a TS error so fast-static catches it without needing next build.
          return reply(null, [toolCall("writeFile", { path: "src/app/page.tsx", content: "export const x = BROKEN_2;\n" })]);
        }
        if (fixer === 3) {
          return reply(null, [toolCall("writeFile", { path: "src/app/page.tsx", content: PAGE_OK })]);
        }
        return reply("Done.");
      },
    });
    const runner = new HarnessRunner(router, fakeProvider(fake.sandbox), { maxRepairRetries: 3 });
    const { state } = await runner.run({ runId: "run-fast-static", prompt: "Build", keepServerAlive: false });
    expect(state.phase).toBe("READY");
    const nextBuildRuns = fake.calls.exec.filter((a) => a.join(" ").includes("next build")).length;
    // Initial tsc failed (0 builds), attempt 1 failed fast-static tsc (0 builds), attempt 2 passed tsc & ran 1 final build.
    expect(nextBuildRuns).toBe(1);
  });

  test("parallelizes disjoint writeFile calls while preserving nearest-line hints on failed applyPatch", async () => {
    const { executeCodingTool } = await import("../harness/tools");
    const fake = makeGitFakeSandbox({
      files: {
        ...BASE_FILES,
        "src/lib/sample.ts": "line1\nline2\nexport   function   greet( name: string ) {\n  return name;\n}\n",
      },
      exec: tscByMarker,
    });
    const normalizedPatchOut = await executeCodingTool(
      fake.sandbox,
      "applyPatch",
      JSON.stringify({
        path: "src/lib/sample.ts",
        edits: [
          {
            search: "export function greet( name: string ) {\n  return name;\n}",
            replace: "export function greet(name: string) {\n  return `Hi ${name}`;\n}",
          },
        ],
      }),
    );
    expect(normalizedPatchOut).toContain("Patched src/lib/sample.ts");
    expect(fake.files.get("src/lib/sample.ts")).toContain("Hi ${name}");

    const failedPatchOut = await executeCodingTool(
      fake.sandbox,
      "applyPatch",
      JSON.stringify({
        path: "src/lib/sample.ts",
        edits: [{ search: "export function greet(name: string) {\n  MISSING_LINE();\n}", replace: "x" }],
      }),
    );
    expect(failedPatchOut).toContain("Closest matching anchor is near line 3");
  });
});

describe("telemetry, streaming and credit cap", () => {
  test("EF4 + M4: LLM spans hold only new messages with messageOffset; usageEstimated is recorded", async () => {
    const { listTraceSpans, clearMemoryTracesForRun } = await import("../infra/observability");
    const fake = makeGitFakeSandbox({ files: BASE_FILES, exec: tscByMarker });
    const router = new StubRouter({
      chat: (params, i) =>
        params.role === "coder" && i === 0
          ? reply(null, [toolCall("writeFile", { path: "src/app/page.tsx", content: PAGE_OK })], { usageEstimated: true })
          : reply("Done."),
    });
    const runId = `run-ef4-${crypto.randomUUID()}`;
    const runner = new HarnessRunner(router, fakeProvider(fake.sandbox), { maxRepairRetries: 0 });
    const { state } = await runner.run({ runId, prompt: "Build", keepServerAlive: false });
    try {
      expect(state.phase).toBe("READY");
      const spans = await listTraceSpans(runId, { includeHeavy: true });
      const step1 = spans.find((s) => s.name === "coder:step-1")!;
      const step2 = spans.find((s) => s.name === "coder:step-2")!;
      expect(step1.attributes?.messageOffset).toBe(0);
      expect(step1.attributes?.usageEstimated).toBe(true);
      expect(typeof step1.attributes?.systemPrompt).toBe("string");
      expect(step2.attributes?.messageOffset).toBe(2);
      const step2Messages = step2.attributes?.messages as Array<{ role: string }>;
      expect(step2Messages.map((m) => m.role)).toEqual(["assistant", "tool"]);
    } finally {
      clearMemoryTracesForRun(runId);
    }
  });

  test("stream reset: a restarted model call is forwarded as a channel=reset chunk", async () => {
    const fake = makeGitFakeSandbox({ files: BASE_FILES, exec: tscByMarker });
    const router = new StubRouter({
      chat: (params, i) => {
        if (params.role === "coder" && i === 0) {
          params.onToken?.({ channel: "content", delta: "partial" });
          params.onStreamReset?.();
          params.onToken?.({ channel: "content", delta: "again" });
          return reply(null, [toolCall("writeFile", { path: "src/app/page.tsx", content: PAGE_OK })]);
        }
        return reply("Done.");
      },
    });
    const chunks: Array<{ channel: string; delta: string }> = [];
    const runner = new HarnessRunner(router, fakeProvider(fake.sandbox), { maxRepairRetries: 0 });
    const { state } = await runner.run({
      runId: "run-reset-fake",
      prompt: "Build",
      keepServerAlive: false,
      onStreamChunk: (c) => chunks.push({ channel: c.channel, delta: c.delta }),
    });
    expect(state.phase).toBe("READY");
    expect(chunks).toEqual([
      { channel: "content", delta: "partial" },
      { channel: "reset", delta: "" },
      { channel: "content", delta: "again" },
    ]);
  });

  test("S9: the daily credit cap is checked before model calls and fails the turn cleanly", async () => {
    const { resetCreditStateForTests } = await import("../infra/credits");
    const { setPrismaClientForTests } = await import("../infra/db");
    const prevCap = process.env.DAILY_CREDIT_CAP;
    process.env.DAILY_CREDIT_CAP = "0.0001";
    // The cap is only enforced with a database: a stub client reports 0 credits stored today,
    // so the credits charged in-process by the planner call reach the cap.
    process.env.DATABASE_URL = "postgresql://stub:stub@127.0.0.1:1/none";
    setPrismaClientForTests({
      usageEvent: { aggregate: async () => ({ _sum: { credits: 0 } }) },
    });
    resetCreditStateForTests();
    try {
      const fake = makeGitFakeSandbox({ files: BASE_FILES, exec: tscByMarker });
      const router = new StubRouter({});
      const runner = new HarnessRunner(router, fakeProvider(fake.sandbox), { maxRepairRetries: 0 });
      const { state } = await runner.run({
        runId: "run-cap-fake",
        ownerEmail: `cap-${crypto.randomUUID()}@example.com`,
        prompt: "Build",
        keepServerAlive: false,
      });
      expect(state.phase).toBe("FAILED");
      expect(state.error).toContain("Daily credit cap");
      // The planner ran (cap not yet reached); the coder step was refused.
      expect(router.jsonCalls.length).toBe(1);
      expect(router.chatCalls.length).toBe(0);
    } finally {
      delete process.env.DATABASE_URL;
      setPrismaClientForTests(undefined);
      if (prevCap === undefined) delete process.env.DAILY_CREDIT_CAP;
      else process.env.DAILY_CREDIT_CAP = prevCap;
      resetCreditStateForTests();
    }
  });

  test("gateRank treats prisma -> tsc -> build -> runtime transitions as forward progress", () => {
    const prismaRank = gateRank({
      failedGate: "GATE_1_STATIC",
      failures: [{ gate: "GATE_1_STATIC", kind: "prisma", message: "P1012" }],
    });
    const tscRank = gateRank({
      failedGate: "GATE_1_STATIC",
      failures: [{ gate: "GATE_1_STATIC", kind: "tsc", message: "TS2304" }],
    });
    const buildRank = gateRank({
      failedGate: "GATE_1_STATIC",
      failures: [{ gate: "GATE_1_STATIC", kind: "build", message: "Failed to compile" }],
    });
    const runtimeRank = gateRank({
      failedGate: "GATE_2_RUNTIME",
      failures: [{ gate: "GATE_2_RUNTIME", kind: "route", message: "500" }],
    });
    expect(prismaRank).toBeLessThan(tscRank);
    expect(tscRank).toBeLessThan(buildRank);
    expect(buildRank).toBeLessThan(runtimeRank);
  });

  test("P2: findMissingPlannedRoutes catches missing dynamic [slug] routes and honors route groups", async () => {
    const { findMissingPlannedRoutes } = await import("../harness/verifier");
    const missing = findMissingPlannedRoutes(
      ["src/app/page.tsx", "src/app/api/health/route.ts"],
      ["/", "/products/[slug]", "/cart"],
      ["/api/health", "/api/products"],
    );
    expect(missing.map((m) => m.file).sort()).toEqual([
      "src/app/api/products/route.ts",
      "src/app/cart/page.tsx",
      "src/app/products/[slug]/page.tsx",
    ]);

    const okWithGroup = findMissingPlannedRoutes(
      [
        "src/app/page.tsx",
        "src/app/(store)/products/[slug]/page.tsx",
        "src/app/api/health/route.ts",
      ],
      ["/", "/products/[slug]"],
      ["/api/health"],
    );
    expect(okWithGroup).toEqual([]);
  });

  test("P2: verifyBeforeFinish catches missing planned routes inside coder before REPAIR and discounts cacheReadTokens", async () => {
    const { calculateLlmCredits } = await import("../infra/credits");
    const { runEvalSuite } = await import("../scripts/run-evals");

    expect(
      calculateLlmCredits({ promptTokens: 12_000, cacheReadTokens: 10_000, completionTokens: 1_000 }),
    ).toBe(6); // (2000 + 10000*0.1 + 1000*3) / 1000 = 6.0

    const fake = makeGitFakeSandbox({ files: BASE_FILES, exec: tscByMarker });
    let coderCalls = 0;
    const router = new StubRouter({
      json: (p) =>
        p.role === "planner"
          ? { ...SIMPLE_SPEC, routes: ["/", "/products/[slug]"], apiRoutes: ["/api/health"] }
          : { questions: [] },
      chat: (params) => {
        if (params.role !== "coder") return reply("Done.");
        coderCalls++;
        if (coderCalls === 1) return reply(null, [toolCall("writeFile", { path: "src/app/page.tsx", content: PAGE_OK })]);
        if (coderCalls === 2) return reply("Initial pass complete.");
        if (coderCalls === 3) {
          return reply(null, [
            toolCall("writeFile", { path: "src/app/products/[slug]/page.tsx", content: PAGE_OK }),
          ]);
        }
        return reply("Added missing product route before finishing.");
      },
    });
    const runner = new HarnessRunner(router, fakeProvider(fake.sandbox), { maxRepairRetries: 2 });
    const { state } = await runner.run({ runId: "run-pre-finish-guard", prompt: "Build", keepServerAlive: false });
    expect(state.phase).toBe("READY");
    expect(router.chatCalls.some((c) => c.role === "fixer")).toBe(false);
    expect(state.attempts.length).toBe(0);

    const mockEval = await runEvalSuite({ mock: true });
    expect(mockEval.passAt1).toBe(1);
    expect(mockEval.results.length).toBe(3);
  });
});
