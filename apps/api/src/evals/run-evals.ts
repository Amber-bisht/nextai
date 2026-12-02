import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MultiModelRouter } from "../harness/router";
import { HarnessRunner } from "../harness/state-machine";
import { listTraceSpans, summarizeRunTraces, type TraceSummary } from "../infra/observability";
import { LocalSandboxProvider } from "../infra/sandbox";

interface BenchmarkCase {
  id: string;
  category: string;
  prompt: string;
}

interface EvalRow {
  id: string;
  category: string;
  mode: "single-shot" | "self-healing";
  passed: boolean;
  repairAttempts: number;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  creditsUsed: number;
  traceSummary?: TraceSummary;
  error?: string;
}

function parseLimit(): number {
  const idx = process.argv.indexOf("--limit");
  if (idx !== -1 && process.argv[idx + 1]) {
    const n = Number(process.argv[idx + 1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return Infinity;
}

async function runMode(
  cases: BenchmarkCase[],
  mode: "single-shot" | "self-healing",
): Promise<EvalRow[]> {
  const maxRepairRetries = mode === "single-shot" ? 0 : 4;
  const provider = new LocalSandboxProvider();
  const router = new MultiModelRouter();
  const runner = new HarnessRunner(router, provider, { maxRepairRetries });
  const rows: EvalRow[] = [];

  for (const item of cases) {
    console.log(`[${mode}] Running ${item.id}...`);
    const runId = `eval-${mode}-${item.id}`;
    const { state, sandbox, server } = await runner.run({
      runId,
      prompt: item.prompt,
      keepServerAlive: false,
    });

    await server?.stop().catch(() => {});
    await sandbox?.destroy().catch(() => {});
    const spans = await listTraceSpans(runId);
    const traceSummary = summarizeRunTraces(spans);

    rows.push({
      id: item.id,
      category: item.category,
      mode,
      passed: state.phase === "READY",
      repairAttempts: state.attempts.length,
      durationMs: (state.finishedAt ?? Date.now()) - state.startedAt,
      promptTokens: state.promptTokens ?? 0,
      completionTokens: state.completionTokens ?? 0,
      totalTokens: state.totalTokens,
      creditsUsed: state.creditsUsed ?? 0,
      traceSummary,
      error: state.error,
    });
  }

  return rows;
}

function summarize(rows: EvalRow[]) {
  const total = rows.length || 1;
  const passed = rows.filter((r) => r.passed).length;
  const avgMs = Math.round(rows.reduce((s, r) => s + r.durationMs, 0) / total);
  const avgTokens = Math.round(rows.reduce((s, r) => s + r.totalTokens, 0) / total);
  const avgCredits = Math.round((rows.reduce((s, r) => s + r.creditsUsed, 0) / total) * 1000) / 1000;
  return {
    total: rows.length,
    passed,
    passRate: `${((passed / total) * 100).toFixed(1)}%`,
    avgTimeSec: (avgMs / 1000).toFixed(1),
    avgTokens,
    avgCredits,
  };
}

async function main() {
  const benchPath = join(import.meta.dir, "benchmark.json");
  const allCases = JSON.parse(readFileSync(benchPath, "utf8")) as BenchmarkCase[];
  const cases = allCases.slice(0, parseLimit());

  console.log(`Loaded ${cases.length} benchmark prompt(s).`);

  const singleShot = await runMode(cases, "single-shot");
  const selfHealing = await runMode(cases, "self-healing");

  const summary = {
    singleShot: summarize(singleShot),
    selfHealing: summarize(selfHealing),
  };

  const outPath = join(import.meta.dir, "results.json");
  writeFileSync(outPath, JSON.stringify({ summary, singleShot, selfHealing }, null, 2));

  console.log("\n=== Benchmark Summary ===");
  console.table([
    { mode: "Single-Shot (0 retries)", ...summary.singleShot },
    { mode: "Self-Healing Harness (<=4 retries)", ...summary.selfHealing },
  ]);
  console.log(`Saved full results to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
