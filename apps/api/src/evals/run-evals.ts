/**
 * Benchmark runner. Each case is judged by independent checks against the built app
 * (files, routes, API probes, page text), not by the harness's own READY.
 *
 *   bun apps/api/src/evals/run-evals.ts [--dry-run] [--limit N] [--repeat N]
 *     [--mode single-shot|self-healing|both] [--min-pass-rate X] [--case-timeout-ms MS]
 *
 * --min-pass-rate takes a fraction (0.8) or a percentage (80); the process exits 1 when the
 * pass rate of the self-healing mode (or the only mode run) is below it.
 * Results go to apps/api/.data/evals/ (gitignored).
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { RunningServer, SandboxInstance } from "../infra/sandbox";
import type { TraceSpanRecord, TraceSummary } from "../infra/observability";

const RouteCheckSchema = z.union([
  z.string().startsWith("/"),
  z.object({ path: z.string().startsWith("/"), expectStatus: z.array(z.number().int()).min(1) }),
]);
const ApiProbeSchema = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().startsWith("/"),
  body: z.unknown().optional(),
  expectStatus: z.array(z.number().int()).min(1),
});
const TextCheckSchema = z.object({ route: z.string().startsWith("/"), contains: z.string().min(1) });
const BenchmarkCaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  category: z.string(),
  prompt: z.string().min(10),
  timeoutMs: z.number().int().positive().optional(),
  checks: z.object({
    files: z.array(z.string()).default([]),
    routes: z.array(RouteCheckSchema).default([]),
    api: z.array(ApiProbeSchema).default([]),
    text: z.array(TextCheckSchema).default([]),
  }),
});
type BenchmarkCase = z.infer<typeof BenchmarkCaseSchema>;
type Mode = "single-shot" | "self-healing";

interface CheckResult {
  kind: "file" | "route" | "api" | "text";
  target: string;
  passed: boolean;
  detail?: string;
}

interface ModelCallRecord {
  span: string;
  phase?: string;
  status: string;
  provider?: string;
  model?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  durationMs: number;
}

interface EvalRow {
  id: string;
  category: string;
  mode: Mode;
  repetition: number;
  runId: string;
  passed: boolean;
  harnessPhase?: string;
  checks: CheckResult[];
  repairAttempts: number;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  creditsUsed: number;
  modelCalls: ModelCallRecord[];
  traceSummary?: TraceSummary;
  timedOut?: boolean;
  error?: string;
}

interface CliOptions {
  dryRun: boolean;
  limit: number;
  repeat: number;
  modes: Mode[];
  minPassRate?: number;
  caseTimeoutMs: number;
}

const DEFAULT_CASE_TIMEOUT_MS = 15 * 60_000;
const HTTP_CHECK_TIMEOUT_MS = 20_000;

function argValue(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

function parsePositive(name: string, fallback: number): number {
  const raw = argValue(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} expects a positive number, got "${raw}"`);
  return n;
}

function parseOptions(): CliOptions {
  const modeArg = argValue("--mode") ?? "both";
  const modes: Mode[] =
    modeArg === "both" ? ["single-shot", "self-healing"] : modeArg === "single-shot" || modeArg === "self-healing" ? [modeArg] : [];
  if (modes.length === 0) throw new Error(`--mode expects single-shot, self-healing or both, got "${modeArg}"`);

  let minPassRate: number | undefined;
  const rawRate = argValue("--min-pass-rate");
  if (rawRate !== undefined) {
    const n = Number(rawRate.replace(/%$/, ""));
    if (!Number.isFinite(n) || n < 0) throw new Error(`--min-pass-rate expects a number, got "${rawRate}"`);
    minPassRate = n > 1 ? n / 100 : n;
  }

  return {
    dryRun: process.argv.includes("--dry-run"),
    limit: parsePositive("--limit", Infinity),
    repeat: Math.floor(parsePositive("--repeat", 1)),
    modes,
    minPassRate,
    caseTimeoutMs: parsePositive("--case-timeout-ms", DEFAULT_CASE_TIMEOUT_MS),
  };
}

function loadCases(): BenchmarkCase[] {
  const raw = JSON.parse(readFileSync(join(import.meta.dir, "benchmark.json"), "utf8")) as unknown;
  const cases = z.array(BenchmarkCaseSchema).parse(raw);
  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.id)) throw new Error(`Duplicate benchmark case id: ${c.id}`);
    ids.add(c.id);
  }
  return cases;
}

function describeChecks(c: BenchmarkCase): string[] {
  const lines: string[] = [];
  for (const f of c.checks.files) lines.push(`file   ${f}`);
  for (const r of c.checks.routes) {
    lines.push(typeof r === "string" ? `route  GET ${r} -> 200` : `route  GET ${r.path} -> ${r.expectStatus.join("|")}`);
  }
  for (const a of c.checks.api) lines.push(`api    ${a.method} ${a.path} -> ${a.expectStatus.join("|")}`);
  for (const t of c.checks.text) lines.push(`text   ${t.route} contains "${t.contains}"`);
  return lines;
}

// ---------------------------------------------------------------------------
// Checks against the built app
// ---------------------------------------------------------------------------

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

async function httpRequest(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string } | { error: string }> {
  try {
    const res = await fetch(new URL(path, baseUrl), {
      method,
      redirect: "manual",
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(HTTP_CHECK_TIMEOUT_MS),
    });
    return { status: res.status, text: await res.text().catch(() => "") };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

async function runChecks(
  c: BenchmarkCase,
  sandbox: SandboxInstance | undefined,
  baseUrl: string | undefined,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];

  for (const file of c.checks.files) {
    if (!sandbox) {
      results.push({ kind: "file", target: file, passed: false, detail: "no sandbox" });
      continue;
    }
    const content = await sandbox.readFile(file).catch(() => null);
    results.push({
      kind: "file",
      target: file,
      passed: typeof content === "string" && content.trim().length > 0,
      ...(content === null ? { detail: "missing" } : {}),
    });
  }

  const pageCache = new Map<string, Awaited<ReturnType<typeof httpRequest>>>();
  const getPage = async (path: string) => {
    if (!baseUrl) return { error: "no running server" };
    if (!pageCache.has(path)) pageCache.set(path, await httpRequest(baseUrl, "GET", path));
    return pageCache.get(path)!;
  };

  for (const route of c.checks.routes) {
    const path = typeof route === "string" ? route : route.path;
    const expected = typeof route === "string" ? [200] : route.expectStatus;
    const res = await getPage(path);
    results.push(
      "error" in res
        ? { kind: "route", target: path, passed: false, detail: res.error }
        : { kind: "route", target: path, passed: expected.includes(res.status), detail: `HTTP ${res.status}` },
    );
  }

  for (const probe of c.checks.api) {
    const target = `${probe.method} ${probe.path}`;
    if (!baseUrl) {
      results.push({ kind: "api", target, passed: false, detail: "no running server" });
      continue;
    }
    const res = await httpRequest(baseUrl, probe.method, probe.path, probe.body);
    results.push(
      "error" in res
        ? { kind: "api", target, passed: false, detail: res.error }
        : {
            kind: "api",
            target,
            passed: probe.expectStatus.includes(res.status),
            detail: `HTTP ${res.status} (expected ${probe.expectStatus.join("|")})`,
          },
    );
  }

  for (const check of c.checks.text) {
    const target = `${check.route} contains "${check.contains}"`;
    const res = await getPage(check.route);
    if ("error" in res) {
      results.push({ kind: "text", target, passed: false, detail: res.error });
      continue;
    }
    const found = res.status === 200 && htmlToText(res.text).includes(check.contains.toLowerCase());
    results.push({ kind: "text", target, passed: found, ...(found ? {} : { detail: `HTTP ${res.status}, text not found` }) });
  }

  return results;
}

function toModelCalls(spans: TraceSpanRecord[]): ModelCallRecord[] {
  return spans
    .filter((s) => s.kind === "LLM_CALL")
    .map((s) => ({
      span: s.name,
      phase: s.phase,
      status: s.status,
      provider: s.provider,
      model: s.model,
      promptTokens: s.promptTokens,
      completionTokens: s.completionTokens,
      totalTokens: s.totalTokens,
      durationMs: s.durationMs,
    }));
}

// ---------------------------------------------------------------------------
// Running cases
// ---------------------------------------------------------------------------

async function runCase(c: BenchmarkCase, mode: Mode, repetition: number, opts: CliOptions): Promise<EvalRow> {
  const [{ MultiModelRouter }, { HarnessRunner }, observability, { LocalSandboxProvider }] = await Promise.all([
    import("../harness/router"),
    import("../harness/state-machine"),
    import("../infra/observability"),
    import("../infra/sandbox"),
  ]);
  const runId = `run-eval-${randomUUID()}`;
  const startedAt = Date.now();
  const row: EvalRow = {
    id: c.id,
    category: c.category,
    mode,
    repetition,
    runId,
    passed: false,
    checks: [],
    repairAttempts: 0,
    durationMs: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    creditsUsed: 0,
    modelCalls: [],
  };

  const runner = new HarnessRunner(new MultiModelRouter(), new LocalSandboxProvider(), {
    maxRepairRetries: mode === "single-shot" ? 0 : 4,
  });
  const controller = new AbortController();
  const timeoutMs = c.timeoutMs ?? opts.caseTimeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sandbox: SandboxInstance | undefined;
  let server: RunningServer | undefined;

  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        row.timedOut = true;
        controller.abort();
        reject(new Error(`case timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const runPromise = runner.run({ runId, prompt: c.prompt, keepServerAlive: true, signal: controller.signal });
    // If the timeout wins, still release whatever the run returns later.
    runPromise
      .then((late) => {
        if (!row.timedOut) return;
        late.server?.stop().catch(() => {});
        late.sandbox?.destroy().catch(() => {});
      })
      .catch(() => {});
    const result = await Promise.race([runPromise, timeout]);
    clearTimeout(timer);

    const { state } = result;
    sandbox = result.sandbox;
    server = result.server;
    row.harnessPhase = state.phase;
    row.repairAttempts = state.attempts.length;
    row.promptTokens = state.promptTokens ?? 0;
    row.completionTokens = state.completionTokens ?? 0;
    row.totalTokens = state.totalTokens;
    row.creditsUsed = state.creditsUsed ?? 0;
    if (state.error) row.error = state.error;

    if (sandbox && !server) {
      server = await sandbox.startServer().catch((err: unknown) => {
        row.error = [row.error, `startServer: ${err instanceof Error ? err.message : String(err)}`]
          .filter(Boolean)
          .join(" | ");
        return undefined;
      });
    }
    row.checks = await runChecks(c, sandbox, server?.previewUrl);
    row.passed = row.checks.length > 0 && row.checks.every((r) => r.passed);
  } catch (err) {
    row.error = err instanceof Error ? err.message : String(err);
    row.passed = false;
  } finally {
    clearTimeout(timer);
    await server?.stop().catch(() => {});
    await sandbox?.destroy().catch(() => {});
    row.durationMs = Date.now() - startedAt;
    try {
      const flush = (observability as Record<string, unknown>).flushTelemetry;
      if (typeof flush === "function") await (flush as () => Promise<void>)();
      const spans = await observability.listTraceSpans(runId);
      row.modelCalls = toModelCalls(spans);
      row.traceSummary = observability.summarizeRunTraces(spans);
    } catch (err) {
      console.warn(`[evals] could not read trace spans for ${runId}:`, err);
    }
  }
  return row;
}

function summarize(rows: EvalRow[]) {
  const total = rows.length;
  const passed = rows.filter((r) => r.passed).length;
  const avg = (f: (r: EvalRow) => number) => (total ? rows.reduce((s, r) => s + f(r), 0) / total : 0);
  const byModel: Record<string, { calls: number; totalTokens: number; errors: number }> = {};
  for (const r of rows) {
    for (const call of r.modelCalls) {
      const key = `${call.provider ?? "?"}/${call.model ?? "?"}`;
      const entry = (byModel[key] ??= { calls: 0, totalTokens: 0, errors: 0 });
      entry.calls += 1;
      entry.totalTokens += call.totalTokens;
      if (call.status !== "OK") entry.errors += 1;
    }
  }
  return {
    total,
    passed,
    passRate: total ? passed / total : 0,
    harnessReady: rows.filter((r) => r.harnessPhase === "READY").length,
    timedOut: rows.filter((r) => r.timedOut).length,
    avgTimeSec: Math.round(avg((r) => r.durationMs) / 100) / 10,
    avgTokens: Math.round(avg((r) => r.totalTokens)),
    avgCredits: Math.round(avg((r) => r.creditsUsed) * 1000) / 1000,
    byModel,
  };
}

async function main() {
  const opts = parseOptions();
  const cases = loadCases().slice(0, opts.limit);

  if (opts.dryRun) {
    console.log(
      `Dry run: ${cases.length} case(s) x ${opts.repeat} repetition(s) x modes [${opts.modes.join(", ")}]` +
        (opts.minPassRate !== undefined ? `, min pass rate ${(opts.minPassRate * 100).toFixed(1)}%` : ""),
    );
    for (const c of cases) {
      console.log(`\n${c.id} [${c.category}] timeout ${c.timeoutMs ?? opts.caseTimeoutMs}ms\n  prompt: ${c.prompt}`);
      for (const line of describeChecks(c)) console.log(`  - ${line}`);
    }
    return;
  }

  console.log(`Loaded ${cases.length} benchmark case(s); repeat ${opts.repeat}; modes ${opts.modes.join(", ")}.`);
  const rowsByMode: Partial<Record<Mode, EvalRow[]>> = {};
  for (const mode of opts.modes) {
    const rows: EvalRow[] = [];
    for (const c of cases) {
      for (let rep = 1; rep <= opts.repeat; rep++) {
        console.log(`[${mode}] ${c.id} (${rep}/${opts.repeat})...`);
        const row = await runCase(c, mode, rep, opts);
        const failed = row.checks.filter((r) => !r.passed).map((r) => `${r.kind}:${r.target}`);
        console.log(
          `  ${row.passed ? "PASS" : "FAIL"} harness=${row.harnessPhase ?? "-"} ${Math.round(row.durationMs / 1000)}s` +
            (failed.length ? ` failed=[${failed.join(", ")}]` : "") +
            (row.error ? ` error=${row.error.slice(0, 160)}` : ""),
        );
        rows.push(row);
      }
    }
    rowsByMode[mode] = rows;
  }

  const summary = Object.fromEntries(
    Object.entries(rowsByMode).map(([mode, rows]) => [mode, summarize(rows ?? [])]),
  ) as Partial<Record<Mode, ReturnType<typeof summarize>>>;

  const outDir = join(import.meta.dir, "../../.data/evals");
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, `results-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(outPath, JSON.stringify({ options: opts, summary, rows: rowsByMode }, null, 2));

  console.log("\n=== Benchmark Summary ===");
  console.table(
    Object.entries(summary).map(([mode, s]) => ({
      mode,
      total: s!.total,
      passed: s!.passed,
      passRate: `${(s!.passRate * 100).toFixed(1)}%`,
      harnessReady: s!.harnessReady,
      timedOut: s!.timedOut,
      avgTimeSec: s!.avgTimeSec,
      avgTokens: s!.avgTokens,
      avgCredits: s!.avgCredits,
    })),
  );
  console.log(`Saved full results to ${outPath}`);

  if (opts.minPassRate !== undefined) {
    const gateMode: Mode = summary["self-healing"] ? "self-healing" : opts.modes[0]!;
    const rate = summary[gateMode]?.passRate ?? 0;
    if (rate < opts.minPassRate) {
      console.error(
        `Pass rate ${(rate * 100).toFixed(1)}% (${gateMode}) is below --min-pass-rate ${(opts.minPassRate * 100).toFixed(1)}%.`,
      );
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
