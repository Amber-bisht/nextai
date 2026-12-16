import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { RunState } from "../harness/state-machine";
import {
  assertWithinCreditCap,
  checkCreditCap,
  computeUsageCredits,
  CreditCapExceededError,
  getDailyCreditCap,
  pendingUsageEventCount,
  recordUsageEvent,
  resetCreditStateForTests,
} from "../infra/credits";
import { setPrismaClientForTests } from "../infra/db";
import {
  clearMemoryTracesForRun,
  flushTelemetry,
  listTraceSpans,
  newTraceId,
  pendingTraceSpanCount,
  recordTraceSpan,
} from "../infra/observability";
import {
  listPersistedRuns,
  loadPersistedRunState,
  reconcileStaleActiveRuns,
  saveEncryptedRunSecrets,
  savePersistedRunState,
} from "../infra/runs-store";

function withEnv(vars: Record<string, string | undefined>): () => void {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

function makeState(id: string, phase: RunState["phase"], events = 0): RunState {
  return {
    id,
    prompt: "Build a todo app",
    phase,
    envKeys: [],
    assets: [],
    checkpoints: [],
    attempts: [],
    events: Array.from({ length: events }, (_, i) => ({
      id: `${id}-${i + 1}`,
      phase,
      message: `event ${i + 1}`,
      timestamp: new Date().toISOString(),
    })),
    totalTokens: 0,
    startedAt: Date.now(),
  } as unknown as RunState;
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe("infra telemetry queues and run store (fake Prisma)", () => {
  let restore: () => void = () => {};
  beforeEach(() => {
    restore = withEnv({
      DATABASE_URL: "postgresql://fake:fake@db.invalid:5432/fake",
      SILENT_STRUCTURED_LOGS: "1",
      DAILY_CREDIT_CAP: undefined,
    });
    resetCreditStateForTests();
  });
  afterEach(async () => {
    await flushTelemetry();
    setPrismaClientForTests(undefined);
    resetCreditStateForTests();
    restore();
  });

  test("savePersistedRunState coalesces queued snapshots and serializes only the newest", async () => {
    const upserts: Array<{ phase: string; events: number }> = [];
    let release: () => void = () => {};
    let firstStarted = false;
    const gate = new Promise<void>((r) => (release = r));
    setPrismaClientForTests({
      harnessRun: {
        upsert: async (args: { update: { phase: string; events: unknown[] } }) => {
          if (!firstStarted) {
            firstStarted = true;
            await gate;
          }
          upserts.push({ phase: args.update.phase, events: args.update.events.length });
          return {};
        },
        updateMany: async () => ({ count: 1 }),
        findUnique: async () => null,
      },
    });

    const state = makeState("run-coalesce-1", "GENERATE_CODE", 1);
    const first = savePersistedRunState(state);
    await tick();
    // While the first write is in flight, three more durable saves arrive: only the newest is written.
    state.events.push({ id: "e2", phase: "GENERATE_CODE", message: "2", timestamp: "" } as never);
    const second = savePersistedRunState(state);
    state.events.push({ id: "e3", phase: "GENERATE_CODE", message: "3", timestamp: "" } as never);
    const third = savePersistedRunState(state);
    const newer = makeState("run-coalesce-1", "GATE_CHECK", 4);
    const fourth = savePersistedRunState(newer);
    release();
    await Promise.all([first, second, third, fourth]);

    expect(upserts.length).toBe(2);
    expect(upserts[0]).toEqual({ phase: "GENERATE_CODE", events: 1 });
    expect(upserts[1]).toEqual({ phase: "GATE_CHECK", events: 4 });
  });

  test("debounced saves resolve at once, are rate limited, and a load flushes them first", async () => {
    const order: string[] = [];
    setPrismaClientForTests({
      harnessRun: {
        upsert: async (args: { update: { phase: string; events: unknown[] } }) => {
          order.push(`upsert:${args.update.phase}:${args.update.events.length}`);
          return {};
        },
        updateMany: async (args: { data: { encryptedSecrets?: string } }) => {
          order.push(args.data.encryptedSecrets ? "secrets" : "update");
          return { count: 1 };
        },
        findUnique: async () => {
          order.push("load");
          return null;
        },
      },
    });

    const st = makeState("run-debounce-1", "GENERATE_CODE", 1);
    // phase seen for the first time: written immediately
    await savePersistedRunState(st, { debounce: true });
    await tick(5);
    expect(order).toEqual(["upsert:GENERATE_CODE:1"]);

    for (let i = 2; i <= 6; i++) {
      st.events.push({ id: `e${i}`, phase: "GENERATE_CODE", message: "", timestamp: "" } as never);
      await savePersistedRunState(st, { debounce: true });
    }
    await tick(5);
    // same phase within the window: nothing written yet
    expect(order).toEqual(["upsert:GENERATE_CODE:1"]);

    // secrets wait for the pending state (row must exist), load flushes everything first
    const secrets = saveEncryptedRunSecrets("run-debounce-1", { envVars: { API_KEY: "x" } });
    await loadPersistedRunState("run-debounce-1");
    await secrets;
    expect(order).toEqual(["upsert:GENERATE_CODE:1", "upsert:GENERATE_CODE:6", "secrets", "load"]);

    // a phase change skips the debounce window
    st.phase = "READY";
    await savePersistedRunState(st, { debounce: true });
    await tick(5);
    expect(order[order.length - 1]).toBe("upsert:READY:6");
  });

  test("reconcileStaleActiveRuns only fails active runs with a stale heartbeat", async () => {
    let findWhere: Record<string, unknown> | undefined;
    let updateWhere: Record<string, unknown> | undefined;
    setPrismaClientForTests({
      harnessRun: {
        findMany: async (args: { where: Record<string, unknown> }) => {
          findWhere = args.where;
          return [{ id: "run-stale" }];
        },
        updateMany: (args: { where: Record<string, unknown> }) => {
          updateWhere = args.where;
          return { count: 1 };
        },
      },
      project: { updateMany: () => ({ count: 1 }) },
      $transaction: async (ops: unknown[]) => Promise.all(ops),
    });

    const before = Date.now();
    expect(await reconcileStaleActiveRuns({ staleMs: 60_000 })).toBe(1);
    const cutoff = (findWhere!.lastActivityAt as { lt: Date }).lt.getTime();
    expect(cutoff).toBeLessThanOrEqual(before - 60_000 + 50);
    expect(cutoff).toBeGreaterThan(before - 60_000 - 1_000);
    expect((findWhere!.phase as { in: string[] }).in).toContain("GENERATE_CODE");
    expect((findWhere!.phase as { in: string[] }).in).not.toContain("READY");
    expect(updateWhere!.lastActivityAt).toEqual(findWhere!.lastActivityAt);

    await reconcileStaleActiveRuns();
    const defaultCutoff = (findWhere!.lastActivityAt as { lt: Date }).lt.getTime();
    expect(Date.now() - defaultCutoff).toBeGreaterThanOrEqual(180_000);
    expect(Date.now() - defaultCutoff).toBeLessThan(185_000);
  });

  test("listPersistedRuns filters by owner and uses grouped counts", async () => {
    let runWhere: Record<string, unknown> | undefined;
    let spanRowsLoaded = false;
    const now = new Date();
    setPrismaClientForTests({
      harnessRun: {
        findMany: async (args: { where: Record<string, unknown> }) => {
          runWhere = args.where;
          return [
            {
              id: "run-a",
              ownerEmail: "me@example.com",
              prompt: "p",
              phase: "READY",
              sandboxState: "NONE",
              appSpec: { appName: "A" },
              promptTokens: 1,
              completionTokens: 2,
              totalTokens: 3,
              creditsUsed: 0.5,
              error: null,
              startedAt: 1,
              finishedAt: 2,
              createdAt: now,
              updatedAt: now,
              project: null,
            },
          ];
        },
      },
      runTraceEvent: {
        findMany: async () => {
          spanRowsLoaded = true;
          return [];
        },
        groupBy: async (args: { by: string[] }) =>
          args.by.length === 1
            ? [{ runId: "run-a", _count: { _all: 2 } }]
            : [
                { runId: "run-a", kind: "LLM_CALL", provider: "groq", model: "m1", _count: { _all: 5 } },
                { runId: "run-a", kind: "LLM_CALL", provider: "nvidia", model: "m2", _count: { _all: 1 } },
                { runId: "run-a", kind: "TOOL_CALL", provider: null, model: null, _count: { _all: 9 } },
              ],
      },
    });

    const items = await listPersistedRuns({ ownerEmail: "me@example.com", q: "todo" });
    expect(runWhere!.ownerEmail).toBe("me@example.com");
    expect(Array.isArray(runWhere!.OR)).toBe(true);
    expect(spanRowsLoaded).toBe(false);
    expect(items[0]).toMatchObject({ id: "run-a", llmCalls: 6, toolCalls: 9, errorSpans: 2, appName: "A" });
    expect(items[0]!.models.sort()).toEqual(["groq/m1", "nvidia/m2"]);
  });

  test("recordUsageEvent and recordTraceSpan resolve before the DB write; flushTelemetry batches them", async () => {
    let releaseDb: () => void = () => {};
    const dbGate = new Promise<void>((r) => (releaseDb = r));
    const usageBatches: number[] = [];
    const spanBatches: Array<Array<{ attributes?: Record<string, unknown>; error: string | null }>> = [];
    let projectLookups = 0;
    const runIncrements: Array<{ id: string; credits: number }> = [];
    setPrismaClientForTests({
      project: {
        findMany: async () => {
          projectLookups += 1;
          return [{ id: "proj-1", runId: "run-tel-1" }];
        },
        updateMany: (args: unknown) => ({ op: "project", args }),
      },
      usageEvent: {
        createMany: (args: { data: unknown[] }) => {
          usageBatches.push(args.data.length);
          return { count: args.data.length };
        },
        aggregate: async () => ({ _sum: { credits: 0 } }),
      },
      harnessRun: {
        updateMany: (args: { where: { id: string }; data: { creditsUsed: { increment: number } } }) => {
          runIncrements.push({ id: args.where.id, credits: args.data.creditsUsed.increment });
          return { count: 1 };
        },
      },
      runTraceEvent: {
        createMany: async (args: {
          data: Array<{ attributes?: Record<string, unknown>; error: string | null }>;
        }) => {
          await dbGate;
          spanBatches.push(args.data);
          return { count: args.data.length };
        },
      },
      $transaction: async (ops: unknown[]) => {
        await dbGate;
        return ops;
      },
    });

    const runId = "run-tel-1";
    const traceId = newTraceId();
    const credits = await Promise.all([
      recordUsageEvent({ runId, ownerEmail: "a@example.com", kind: "LLM_CODER", promptTokens: 1000, completionTokens: 1000 }),
      recordUsageEvent({ runId, ownerEmail: "a@example.com", kind: "SANDBOX_BOOT" }),
      recordUsageEvent({ runId, kind: "PLAYWRIGHT_RUN" }),
    ]);
    expect(credits).toEqual([4, 1, 0.5]);
    const span = await recordTraceSpan({
      runId,
      traceId,
      kind: "LLM_CALL",
      name: "coder:step",
      durationMs: 10,
      attributes: {
        systemPrompt: "SYSTEM",
        messages: [{ role: "user", content: "postgresql://postgres:hunter2pw@db.example.com:5432/postgres" }],
        ttftMs: 120,
        list: [1, undefined, Number.NaN],
      },
      error: "connect postgresql://postgres:hunter2pw@db.example.com:5432/postgres failed",
    });
    // nothing has reached the database yet, both calls already resolved
    expect(spanBatches.length).toBe(0);
    expect(pendingUsageEventCount()).toBe(3);
    expect(pendingTraceSpanCount()).toBe(1);
    expect(span.error).not.toContain("hunter2pw");

    releaseDb();
    await flushTelemetry();
    expect(pendingUsageEventCount()).toBe(0);
    expect(pendingTraceSpanCount()).toBe(0);
    expect(usageBatches).toEqual([3]);
    expect(projectLookups).toBe(1);
    expect(runIncrements).toEqual([{ id: runId, credits: 5.5 }]);
    expect(spanBatches.length).toBe(1);
    const stored = spanBatches[0]![0]!;
    expect(JSON.stringify(stored.attributes)).not.toContain("hunter2pw");
    expect(stored.attributes?.systemPrompt).toBe("SYSTEM");
    expect(stored.attributes?.list).toEqual([1, null, null]);

    // second batch reuses the cached run -> project lookup
    await recordUsageEvent({ runId, kind: "LLM_TRIAGE", totalTokens: 500 });
    await flushTelemetry();
    expect(projectLookups).toBe(1);
    // memory keeps a slim copy when the database is configured (DB read fails here -> memory)
    const mem = await listTraceSpans(runId, { includeHeavy: true });
    expect(mem.length).toBe(1);
    expect(mem[0]!.attributes?.systemPrompt).toBeUndefined();
    expect(mem[0]!.attributes?.ttftMs).toBe(120);
    clearMemoryTracesForRun(runId);
  });

  test("listTraceSpans: newest N, slim by default via a jsonb projection, heavy only when asked", async () => {
    const queries: string[] = [];
    const fullRow = (i: number) => ({
      id: `sp-${i}`,
      runId: "run-list-1",
      ownerEmail: null,
      traceId: "t",
      spanId: `s${i}`,
      parentSpanId: null,
      kind: "LLM_CALL",
      name: `call ${i}`,
      phase: "GENERATE_CODE",
      status: "OK",
      provider: "groq",
      model: "m",
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
      credits: 0.001,
      durationMs: 5,
      attributes: { ttftMs: 3, messages: ["heavy"] },
      error: null,
      startedAt: new Date(1_700_000_000_000 + i * 1000),
      finishedAt: new Date(1_700_000_000_000 + i * 1000 + 5),
    });
    setPrismaClientForTests({
      runTraceEvent: {
        findMany: async (args: { take: number; orderBy: { startedAt: string } }) => {
          queries.push(`findMany:${args.orderBy.startedAt}:${args.take}`);
          return [3, 2].map(fullRow);
        },
      },
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        queries.push(`raw:${values.length}`);
        const projection = values.find(
          (v) => typeof v === "object" && v !== null && "strings" in (v as object),
        ) as { strings: string[] } | undefined;
        expect(sql).toContain("ORDER BY \"startedAt\" DESC");
        expect(projection?.strings.join("")).toContain("- 'messages'");
        return [3, 2].map((i) => ({ ...fullRow(i), attributes: { ttftMs: 3 } }));
      },
    });

    const slim = await listTraceSpans("run-list-1", { limit: 2 });
    expect(queries[0]).toStartWith("raw:");
    expect(slim.map((s) => s.id)).toEqual(["sp-2", "sp-3"]);
    expect(slim[0]!.attributes).toEqual({ ttftMs: 3 });

    const heavy = await listTraceSpans("run-list-1", { limit: 2, includeHeavy: true });
    expect(queries[1]).toBe("findMany:desc:2");
    expect(heavy.map((s) => s.id)).toEqual(["sp-2", "sp-3"]);
    expect(heavy[0]!.attributes?.messages).toEqual(["heavy"]);
  });

  test("credit cap tally counts queued events and caches the DB total", async () => {
    const r = withEnv({ DAILY_CREDIT_CAP: "10" });
    let aggregates = 0;
    let releaseDb: () => void = () => {};
    const dbGate = new Promise<void>((res) => (releaseDb = res));
    setPrismaClientForTests({
      usageEvent: {
        aggregate: async () => {
          aggregates += 1;
          return { _sum: { credits: 3 } };
        },
        createMany: () => ({}),
      },
      project: { findMany: async () => [] },
      harnessRun: { updateMany: () => ({}) },
      $transaction: async (ops: unknown[]) => {
        await dbGate;
        return ops;
      },
    });
    try {
      expect(getDailyCreditCap()).toBe(10);
      expect(await checkCreditCap("cap@example.com")).toEqual({ ok: true, used: 3, cap: 10 });
      await recordUsageEvent({ runId: "run-cap", ownerEmail: "Cap@Example.com", kind: "LLM_CODER", credits: 6.5 });
      // queued, not yet in the DB, already counted
      expect(await checkCreditCap("cap@example.com")).toEqual({ ok: true, used: 9.5, cap: 10 });
      await recordUsageEvent({ runId: "run-cap", ownerEmail: "cap@example.com", kind: "LLM_CODER", credits: 1 });
      const over = await checkCreditCap("cap@example.com");
      expect(over).toEqual({ ok: false, used: 10.5, cap: 10 });
      await expect(assertWithinCreditCap("cap@example.com")).rejects.toBeInstanceOf(CreditCapExceededError);
      expect(aggregates).toBe(1);

      // after the flush the events move from pending to the DB total without double counting
      releaseDb();
      await flushTelemetry();
      expect((await checkCreditCap("cap@example.com")).used).toBe(10.5);
      expect(aggregates).toBe(1);

      // no email, or a disabled cap: always ok
      expect((await checkCreditCap(undefined)).ok).toBe(true);
      process.env.DAILY_CREDIT_CAP = "0";
      expect((await checkCreditCap("cap@example.com")).ok).toBe(true);
      await expect(assertWithinCreditCap("cap@example.com")).resolves.toBeUndefined();
    } finally {
      r();
    }
  });

  test("computeUsageCredits matches recordUsageEvent and getDailyCreditCap defaults to 50000", () => {
    expect(getDailyCreditCap()).toBe(50_000);
    expect(computeUsageCredits({ kind: "SANDBOX_BOOT" })).toBe(1);
    expect(computeUsageCredits({ kind: "LLM_CODER", promptTokens: 1000, completionTokens: 1000 })).toBe(4);
    expect(computeUsageCredits({ kind: "LLM_CODER", credits: -5 })).toBe(0);
  });
});

describe("infra telemetry without a database", () => {
  test("spans are kept in memory with heavy payloads available on request", async () => {
    const r = withEnv({ DATABASE_URL: undefined, SILENT_STRUCTURED_LOGS: "1" });
    const runId = `run-mem-${Date.now()}`;
    try {
      for (let i = 0; i < 5; i++) {
        await recordTraceSpan({
          runId,
          traceId: "t",
          kind: "TOOL_CALL",
          name: `tool-${i}`,
          durationMs: 1,
          startedAtMs: 1_700_000_000_000 + i,
          attributes: { toolArgs: "{}", toolOutput: "big", ok: true },
        });
      }
      await flushTelemetry();
      const newest = await listTraceSpans(runId, { limit: 2 });
      expect(newest.map((s) => s.name)).toEqual(["tool-3", "tool-4"]);
      expect(newest[0]!.attributes).toEqual({ ok: true });
      const heavy = await listTraceSpans(runId, { includeHeavy: true });
      expect(heavy.length).toBe(5);
      expect(heavy[0]!.attributes?.toolOutput).toBe("big");
      expect((await checkCreditCap("nodb@example.com")).ok).toBe(true);
    } finally {
      clearMemoryTracesForRun(runId);
      r();
    }
  });
});
