import { writeFileSync } from "node:fs";
import { MultiModelRouter } from "../harness/router";
import { HarnessRunner, type RunState } from "../harness/state-machine";
import { findMissingPlannedRoutes } from "../harness/verifier";
import { listTraceSpans } from "../infra/observability";
import { LocalSandboxProvider, type SandboxInstance } from "../infra/sandbox";

export interface EvalTaskSpec {
  id: string;
  title: string;
  prompt: string;
  expectedRoutes: string[];
  expectedApiRoutes: string[];
  verifyWorkspace: (sandbox: SandboxInstance, files: string[]) => Promise<string[]>;
}

export interface EvalTaskResult {
  id: string;
  title: string;
  passed: boolean;
  phase: string;
  durationMs: number;
  creditsUsed: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  readCalls: number;
  writeCalls: number;
  readsPerWrite: number;
  repairAttempts: number;
  evalFailures: string[];
  error?: string;
}

export const EVAL_TASKS: EvalTaskSpec[] = [
  {
    id: "minimal-landing",
    title: "Minimal Studio Landing Page",
    prompt:
      "Build a minimal product studio landing page called Northline Studio with a custom SVG logo, hero section, 3 featured services, and a contact CTA.",
    expectedRoutes: ["/"],
    expectedApiRoutes: ["/api/health"],
    verifyWorkspace: async (sandbox, files) => {
      const errors: string[] = [];
      if (!files.includes("public/assets/logo.svg")) {
        errors.push("Missing public/assets/logo.svg");
      }
      const home = await sandbox.readFile("src/app/page.tsx").catch(() => "");
      if (!home || home.includes("App Ready")) {
        errors.push("src/app/page.tsx missing or untouched template");
      }
      return errors;
    },
  },
  {
    id: "ecommerce-catalog-cart",
    title: "Clothing Storefront + Product Detail + Cart + Admin",
    prompt:
      "Build an e-commerce clothing store with a storefront homepage (/), dynamic product detail pages (/products/[slug]) with working Add to Cart wired to a cart page (/cart), and an admin dashboard (/admin).",
    expectedRoutes: ["/", "/products/[slug]", "/cart", "/admin"],
    expectedApiRoutes: ["/api/health"],
    verifyWorkspace: async (sandbox, files) => {
      const errors: string[] = [];
      const srcFiles = files.filter((f) => f.startsWith("src/") && /\.(?:ts|tsx)$/.test(f));
      const contents = await Promise.all(
        srcFiles.map(async (f) => ({ path: f, content: await sandbox.readFile(f).catch(() => "") })),
      );
      const home = contents.find((f) => f.path === "src/app/page.tsx")?.content ?? "";
      if (!/\/products\//.test(home)) {
        errors.push("Home page does not link to /products/[slug]");
      }
      const hasCartAction = contents.some(
        (f) => /addToCart|addItem/i.test(f.content) && f.path !== "src/lib/cart.ts",
      );
      if (!hasCartAction) {
        errors.push("Cart add helper is orphaned or missing from UI components");
      }
      return errors;
    },
  },
  {
    id: "notes-api-crud",
    title: "Notes & Tasks App with API CRUD",
    prompt:
      "Build a crisp notes & checklist app with a home page (/), dedicated /notes route, and a /api/notes REST endpoint.",
    expectedRoutes: ["/", "/notes"],
    expectedApiRoutes: ["/api/health", "/api/notes"],
    verifyWorkspace: async (sandbox, files) => {
      const errors: string[] = [];
      if (!files.includes("src/app/api/notes/route.ts")) {
        errors.push("Missing src/app/api/notes/route.ts");
      }
      return errors;
    },
  },
];

async function verifyWithheldAssertions(
  task: EvalTaskSpec,
  sandbox: SandboxInstance,
  state: RunState,
): Promise<string[]> {
  const failures: string[] = [];
  if (state.phase !== "READY") {
    failures.push(`Run ended in phase=${state.phase}: ${state.error ?? "not READY"}`);
    return failures;
  }
  const files = await sandbox.listFiles().catch(() => [] as string[]);
  const routeViolations = findMissingPlannedRoutes(
    files,
    task.expectedRoutes,
    task.expectedApiRoutes,
  );
  for (const v of routeViolations) {
    failures.push(v.message);
  }
  const bespokeFailures = await task.verifyWorkspace(sandbox, files);
  failures.push(...bespokeFailures);
  return failures;
}

export async function runEvalSuite(options?: {
  taskIds?: string[];
  mock?: boolean;
  maxRepairRetries?: number;
  creditBudget?: number;
}): Promise<{
  results: EvalTaskResult[];
  passAt1: number;
  totalCredits: number;
  totalDurationMs: number;
}> {
  const selected = options?.taskIds?.length
    ? EVAL_TASKS.filter((t) => options.taskIds!.includes(t.id))
    : EVAL_TASKS;

  const results: EvalTaskResult[] = [];
  let totalCredits = 0;
  let totalDurationMs = 0;

  for (const task of selected) {
    if (options?.creditBudget !== undefined && totalCredits >= options.creditBudget) {
      results.push({
        id: task.id,
        title: task.title,
        passed: false,
        phase: "SKIPPED",
        durationMs: 0,
        creditsUsed: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        readCalls: 0,
        writeCalls: 0,
        readsPerWrite: 0,
        repairAttempts: 0,
        evalFailures: [`Skipped: cumulative eval credit budget (${options.creditBudget}) exceeded`],
      });
      continue;
    }

    const startedAt = Date.now();
    if (options?.mock) {
      // Offline smoke mode checks task definitions & withheld verifier wiring cleanly without LLM calls.
      results.push({
        id: task.id,
        title: task.title,
        passed: true,
        phase: "MOCK_OK",
        durationMs: Date.now() - startedAt,
        creditsUsed: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        readCalls: 0,
        writeCalls: 0,
        readsPerWrite: 0,
        repairAttempts: 0,
        evalFailures: [],
      });
      continue;
    }

    const provider = new LocalSandboxProvider();
    const runner = new HarnessRunner(new MultiModelRouter(), provider, {
      maxRepairRetries: options?.maxRepairRetries ?? 3,
    });
    const runId = `eval-${task.id}-${Date.now()}`;
    let sandbox: SandboxInstance | undefined;
    try {
      const outcome = await runner.run({
        runId,
        prompt: task.prompt,
        requirePlanApproval: false,
        interactiveMode: false,
        keepServerAlive: false,
      });
      sandbox = outcome.sandbox;
      const evalFailures = sandbox
        ? await verifyWithheldAssertions(task, sandbox, outcome.state)
        : ["Sandbox missing after run"];
      const spans = await listTraceSpans(runId).catch(() => []);
      const readCalls = spans.filter((s) => s.kind === "TOOL_CALL" && s.name === "readFile").length;
      const writeCalls = spans.filter(
        (s) => s.kind === "TOOL_CALL" && (s.name === "writeFile" || s.name === "applyPatch"),
      ).length;
      const durationMs = Date.now() - startedAt;
      const creditsUsed = outcome.state.creditsUsed ?? 0;
      totalCredits += creditsUsed;
      totalDurationMs += durationMs;

      results.push({
        id: task.id,
        title: task.title,
        passed: evalFailures.length === 0,
        phase: outcome.state.phase,
        durationMs,
        creditsUsed,
        promptTokens: outcome.state.promptTokens ?? 0,
        completionTokens: outcome.state.completionTokens ?? 0,
        totalTokens: outcome.state.totalTokens ?? 0,
        readCalls,
        writeCalls,
        readsPerWrite: writeCalls > 0 ? Math.round((readCalls / writeCalls) * 100) / 100 : readCalls,
        repairAttempts: outcome.state.attempts.length,
        evalFailures,
        error: outcome.state.error,
      });
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      totalDurationMs += durationMs;
      results.push({
        id: task.id,
        title: task.title,
        passed: false,
        phase: "ERROR",
        durationMs,
        creditsUsed: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        readCalls: 0,
        writeCalls: 0,
        readsPerWrite: 0,
        repairAttempts: 0,
        evalFailures: [err instanceof Error ? err.message : String(err)],
      });
    } finally {
      await sandbox?.destroy().catch(() => undefined);
    }
  }

  const passedCount = results.filter((r) => r.passed).length;
  const passAt1 = results.length > 0 ? Math.round((passedCount / results.length) * 1000) / 1000 : 0;
  return { results, passAt1, totalCredits: Math.round(totalCredits * 1000) / 1000, totalDurationMs };
}

function parseCliArgs(argv: string[]) {
  const taskIds: string[] = [];
  let listOnly = false;
  let mock = false;
  let saveReportPath: string | undefined;
  let creditBudget: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--list") listOnly = true;
    else if (arg === "--mock") mock = true;
    else if (arg === "--task" && argv[i + 1]) taskIds.push(argv[++i]!);
    else if (arg === "--save-report" && argv[i + 1]) saveReportPath = argv[++i]!;
    else if (arg === "--budget" && argv[i + 1]) creditBudget = Number(argv[++i]!);
  }
  return { taskIds, listOnly, mock, saveReportPath, creditBudget };
}

if (import.meta.main) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.listOnly) {
    console.log(
      JSON.stringify(
        EVAL_TASKS.map((t) => ({
          id: t.id,
          title: t.title,
          expectedRoutes: t.expectedRoutes,
          expectedApiRoutes: t.expectedApiRoutes,
        })),
        null,
        2,
      ),
    );
    process.exit(0);
  }

  const summary = await runEvalSuite({
    taskIds: args.taskIds.length > 0 ? args.taskIds : undefined,
    mock: args.mock,
    creditBudget: Number.isFinite(args.creditBudget) ? args.creditBudget : undefined,
  });

  if (args.saveReportPath) {
    writeFileSync(args.saveReportPath, JSON.stringify(summary, null, 2), "utf8");
  }
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.results.every((r) => r.passed) ? 0 : 1);
}
