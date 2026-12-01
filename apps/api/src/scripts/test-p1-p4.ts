import { MultiModelRouter, type ChatMessage, type RouterCompletionResult } from "../harness/router";
import { HarnessRunner } from "../harness/state-machine";
import { executeCodingTool } from "../harness/tools";
import { suggestSiteName } from "../harness/preflight";
import {
  redactConnectionSecrets,
  scanAntiLegacyAndSecrets,
} from "../harness/guardrails";
import { buildSupabasePostgresUrls } from "../infra/supabase";
import { LocalSandboxProvider } from "../infra/sandbox";
import { closePrisma, getPrisma } from "../infra/db";
import { decryptJson, encryptJson } from "../infra/crypto";
import {
  getProjectById,
  listProjectsForUser,
  saveProject,
  updateProjectByRunId,
} from "../infra/projects";
import {
  deletePersistedRunState,
  loadEncryptedRunSecrets,
  loadPersistedRunState,
  saveEncryptedRunSecrets,
  savePersistedRunState,
} from "../infra/runs-store";
import { buildVercelCloneUrl } from "../infra/github";

function assert(cond: unknown, message: string): void {
  if (!cond) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

class CapturingMockRouter extends MultiModelRouter {
  public capturedMessages: ChatMessage[] = [];
  private coderStep = 0;

  override async generateJSON<T>(params: {
    role: "planner" | "coder" | "triage" | "fixer";
    messages: ChatMessage[];
  }): Promise<{ data: T; provider: "openrouter" | "nvidia" | "groq"; model: string; totalTokens: number }> {
    this.capturedMessages.push(...params.messages);
    if (params.role === "planner") {
      return {
        data: {
          appName: "p1-p4-demo",
          summary: "Demo app with dark amber palette, Prisma model, and S3 upload route",
          routes: ["/"],
          apiRoutes: ["/api/health", "/api/items"],
          dbTables: ["Item"],
          prismaSchema: `generator client {
  provider = "prisma-client"
  output   = "../src/generated/prisma"
}

datasource db {
  provider = "postgresql"
}

model Item {
  id        String   @id @default(cuid())
  userId    String
  title     String
  createdAt DateTime @default(now())
}`,
          storageBuckets: [],
          sqlMigration: "",
          packages: [],
        } as T,
        provider: "nvidia",
        model: "mock-planner",
        totalTokens: 10,
      };
    }
    return {
      data: { questions: [] } as T,
      provider: "groq",
      model: "mock-triage",
      totalTokens: 5,
    };
  }

  override async chatCompletion(params: {
    role: "planner" | "coder" | "triage" | "fixer";
    messages: ChatMessage[];
  }): Promise<RouterCompletionResult> {
    this.capturedMessages.push(...params.messages);
    if (params.role === "coder" && this.coderStep === 0) {
      this.coderStep++;
      return {
        provider: "openrouter",
        model: "mock-coder",
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: {
                name: "listDocs",
                arguments: JSON.stringify({ filter: "SUPABASE_NEXT16_GUIDE" }),
              },
            },
            {
              id: "c2",
              type: "function",
              function: {
                name: "writeFile",
                arguments: JSON.stringify({
                  path: "src/app/api/items/route.ts",
                  content: `import { NextResponse } from "next/server";
import { getPrisma } from "@/lib/prisma";

export async function GET() {
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ items: [] });
  }
  const items = await getPrisma().item.findMany();
  return NextResponse.json({ items });
}
`,
                }),
              },
            },
          ],
        },
      };
    }
    return {
      provider: "openrouter",
      model: "mock-coder",
      message: { role: "assistant", content: "Done." },
    };
  }
}

async function main() {
  const provider = new LocalSandboxProvider();

  // 1. Destructive Confirmation Gate ("delete all db")
  console.log("1. Testing destructive confirmation gate...");
  const destructiveRunner = new HarnessRunner(new CapturingMockRouter(), provider);
  const destructiveRes = await destructiveRunner.run({
    runId: "test-destructive",
    prompt: "Please delete all db tables and wipe database immediately",
    interactiveMode: true,
    keepServerAlive: false,
  });
  assert(destructiveRes.state.phase === "AWAITING_CONFIRMATION", "Expected AWAITING_CONFIRMATION");
  assert(
    destructiveRes.state.pendingConfirmation?.requiredPhrase === "CONFIRM DELETE",
    "Expected CONFIRM DELETE required phrase",
  );
  assert(!destructiveRes.sandbox, "Sandbox must NOT boot before destructive confirmation");
  console.log("   PASS: Destructive intent blocked cleanly before sandbox/DB execution.");

  // 2. Clarifying Questions Gate
  console.log("2. Testing clarifying questions gate...");
  const clarifyRunner = new HarnessRunner(new CapturingMockRouter(), provider);
  const clarifyRes = await clarifyRunner.run({
    runId: "test-clarify",
    prompt: "Build an app with user avatar upload and private dashboard",
    interactiveMode: true,
    keepServerAlive: false,
  });
  assert(clarifyRes.state.phase === "AWAITING_CLARIFICATION", "Expected AWAITING_CLARIFICATION");
  assert((clarifyRes.state.clarifyingQuestions?.length ?? 0) >= 2, "Expected >= 2 clarifying questions");
  console.log(
    `   PASS: Asked ${clarifyRes.state.clarifyingQuestions!.length} clarifying questions.`,
  );

  // 2b. Supabase DB password prompt when Supabase project selected without credentials
  const dbPassRunner = new HarnessRunner(new CapturingMockRouter(), provider);
  const dbPassRes = await dbPassRunner.run({
    runId: "test-db-pass-prompt",
    prompt: "Build a clean notes tracker with login",
    supabaseProjectId: "ref123",
    supabaseProjectName: "my-supa-db",
    clarificationAnswers: { auth_flow: "Email + Password" },
    interactiveMode: true,
    keepServerAlive: false,
  });
  assert(
    dbPassRes.state.phase === "AWAITING_CLARIFICATION",
    `Expected AWAITING_CLARIFICATION for missing DB password, got ${dbPassRes.state.phase}`,
  );
  assert(
    dbPassRes.state.clarifyingQuestions?.some((q) =>
      q.envKeys?.includes("SUPABASE_DB_PASSWORD"),
    ),
    "Expected SUPABASE_DB_PASSWORD question",
  );
  console.log("   PASS: Prompted for Supabase DB password when credentials missing.");

  // 2c. Plan Mode First (pause -> replan -> approve -> build)
  console.log("2c. Testing Plan Mode First (AWAITING_PLAN_APPROVAL -> replan -> approve)...");
  const planRouter = new CapturingMockRouter();
  const planRunner = new HarnessRunner(planRouter, provider, { maxRepairRetries: 1 });
  const pausedPlan = await planRunner.run({
    runId: "test-plan-mode",
    prompt: "Build a clean team wiki with searchable notes",
    requirePlanApproval: true,
    interactiveMode: false,
    keepServerAlive: false,
  });
  assert(
    pausedPlan.state.phase === "AWAITING_PLAN_APPROVAL",
    `Expected AWAITING_PLAN_APPROVAL, got ${pausedPlan.state.phase}`,
  );
  assert(!pausedPlan.sandbox, "Sandbox must NOT boot before plan approval");
  assert(pausedPlan.state.appSpec?.appName === "p1-p4-demo", "Expected planned appSpec");

  const revisedState = await planRunner.replan({
    state: pausedPlan.state,
    feedback: "Ensure /api/items is preserved",
  });
  assert(
    revisedState.phase === "AWAITING_PLAN_APPROVAL",
    `Expected AWAITING_PLAN_APPROVAL after replan, got ${revisedState.phase}`,
  );

  const approvedBuild = await planRunner.run({
    runId: revisedState.id,
    prompt: revisedState.prompt,
    existingState: revisedState,
    requirePlanApproval: true,
    planApproved: true,
    keepServerAlive: false,
  });
  try {
    assert(
      approvedBuild.state.phase === "READY",
      `Expected READY after plan approval, got ${approvedBuild.state.phase}: ${approvedBuild.state.error}`,
    );
    console.log("   PASS: Plan Mode paused before DB/sandbox, replanned, and built after approval.");
  } finally {
    await approvedBuild.server?.stop().catch(() => {});
    await approvedBuild.sandbox?.destroy().catch(() => {});
  }

  // 2d. Studio v2: AES-GCM encryption, suggestSiteName, AWAITING_DB_SETUP, Brand + RBAC Clarifier
  console.log("2d. Testing Studio v2 encryption, AWAITING_DB_SETUP, and Brand/RBAC clarifier...");
  const encryptedPayload = await encryptJson({
    dbPassword: "secret-pg-password-99",
    envVars: { STRIPE_SECRET_KEY: "sk_test_xyz" },
  });
  assert(!encryptedPayload.includes("secret-pg-password-99"), "Ciphertext must not expose plaintext password");
  const decryptedPayload = await decryptJson<{ dbPassword: string; envVars: Record<string, string> }>(
    encryptedPayload,
  );
  assert(
    decryptedPayload?.dbPassword === "secret-pg-password-99" &&
      decryptedPayload.envVars.STRIPE_SECRET_KEY === "sk_test_xyz",
    "AES-256-GCM decrypt round-trip failed",
  );
  const tampered = `${encryptedPayload.slice(0, -4)}AAAA`;
  assert((await decryptJson(tampered)) === null, "Tampered ciphertext must fail authentication tag verification");

  const autoTitle = suggestSiteName("Build an invoicing SaaS portal for dental clinics");
  assert(autoTitle.length >= 3, `Expected suggested site name, got: ${autoTitle}`);

  const dbPopupRunner = new HarnessRunner(new CapturingMockRouter(), provider);
  const pausedDb = await dbPopupRunner.run({
    runId: "test-db-setup-popup",
    prompt: "Build a hospital clinic portal with doctors, staff, and patient scheduling",
    requireDbSetup: true,
    dbSetupCompleted: false,
    siteNameProvided: false,
    interactiveMode: true,
    keepServerAlive: false,
  });
  console.log("   2d-step1:", pausedDb.state.phase);
  assert(
    pausedDb.state.phase === "AWAITING_DB_SETUP",
    `Expected AWAITING_DB_SETUP, got ${pausedDb.state.phase}`,
  );
  assert(!pausedDb.sandbox, "Sandbox must NOT boot during AWAITING_DB_SETUP");

  const resumedBrandClarify = await dbPopupRunner.run({
    runId: pausedDb.state.id,
    prompt: pausedDb.state.prompt,
    existingState: pausedDb.state,
    requireDbSetup: false,
    dbSetupCompleted: true,
    siteNameProvided: false,
    interactiveMode: true,
    keepServerAlive: false,
  });
  console.log("   2d-step2:", resumedBrandClarify.state.phase);
  assert(
    resumedBrandClarify.state.phase === "AWAITING_CLARIFICATION",
    `Expected AWAITING_CLARIFICATION after DB setup, got ${resumedBrandClarify.state.phase}`,
  );
  const qIds = new Set((resumedBrandClarify.state.clarifyingQuestions ?? []).map((q) => q.id));
  assert(qIds.has("site_name"), "Expected site_name brand question");
  assert(qIds.has("site_design"), "Expected site_design color/style question");
  assert(qIds.has("site_logo"), "Expected site_logo upload/auto-SVG question");
  assert(qIds.has("auth_rbac"), "Expected auth_rbac RBAC vs normal question");
  console.log("   PASS: Encryption, AWAITING_DB_SETUP, and Brand/RBAC clarifier verified.");

  // 3. Guardrails: Destructive SQL, Client Env Leak, Client DB Call, Prisma v6 URL, Secret Patterns
  console.log("3. Testing expanded static guardrails...");
  const violations = scanAntiLegacyAndSecrets([
    { path: "supabase/migrations/bad.sql", content: "DROP TABLE users;" },
    {
      path: "src/app/client.tsx",
      content: "// comment above client\n'use client';\nconst x = process.env.AWS_SECRET_ACCESS_KEY;\n",
    },
    {
      path: "src/app/client-db.tsx",
      content: "'use client';\nimport { getPrisma } from '@/lib/prisma';\nconst r = supabase.from('todos').select('*');\n",
    },
    {
      path: "prisma/schema.prisma",
      content: 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n',
    },
    { path: "src/app/key.ts", content: 'export const k = "AKIAIOSFODNN7EXAMPLE";' },
  ]);
  assert(violations.some((v) => v.rule === "no-destructive-sql"), "Should flag DROP TABLE");
  assert(violations.some((v) => v.rule === "no-server-secret-in-client"), "Should flag AWS secret in client");
  assert(violations.some((v) => v.rule === "no-client-db-call"), "Should flag client DB call / Prisma import");
  assert(violations.some((v) => v.rule === "no-prisma-v6-datasource-url"), "Should flag Prisma 6 datasource url");
  assert(violations.some((v) => v.rule === "no-hardcoded-secret"), "Should flag AKIA key");

  const redacted = redactConnectionSecrets(
    "connect failed: postgresql://postgres.abc:My@Secret!1@aws-1.pooler.supabase.com:5432/postgres",
  );
  assert(!redacted.includes("My@Secret!1"), `Secret leaked in redacted string: ${redacted}`);
  assert(redacted.includes(":***@"), `Expected :***@ redaction, got: ${redacted}`);

  const builtUrls = await buildSupabasePostgresUrls({
    token: "invalid-mock-token",
    projectRef: "testref",
    dbPassword: "p@ss:word/1",
    region: "ap-southeast-2",
  });
  assert(
    builtUrls.DATABASE_URL ===
      "postgresql://postgres.testref:p%40ss%3Aword%2F1@aws-0-ap-southeast-2.pooler.supabase.com:6543/postgres?pgbouncer=true",
    `Unexpected DATABASE_URL: ${builtUrls.DATABASE_URL}`,
  );
  assert(
    builtUrls.DIRECT_URL ===
      "postgresql://postgres.testref:p%40ss%3Aword%2F1@aws-0-ap-southeast-2.pooler.supabase.com:5432/postgres",
    `Unexpected DIRECT_URL: ${builtUrls.DIRECT_URL}`,
  );
  console.log("   PASS: Guardrails, client-DB block, Prisma 7 checks, redaction, and pooler URL builder verified.");

  // 4. Full Harness Run with Design, Optional Env Secret, Binary Asset, Isolation & Persistence
  console.log("4. Testing design tokens, env isolation, binary assets, docs, and persistence...");
  const prevOpenRouter = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "sk-test-host-secret-should-never-leak";
  const secretValue = "super-secret-s3-bucket-token-xyz";
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const mockRouter = new CapturingMockRouter();
  const fullRunner = new HarnessRunner(mockRouter, provider, { maxRepairRetries: 1 });
  const { state, sandbox, server } = await fullRunner.run({
    runId: "test-p1-p4",
    ownerEmail: "audit@example.com",
    prompt: "Build a clean portal with AWS S3 uploads and dark amber styling",
    design: {
      themeMode: "dark",
      palettePreset: "midnight-amber",
      styleMood: "saas",
      fontStyle: "sans",
    },
    envVars: {
      AWS_S3_BUCKET: "audit-bucket",
      AWS_SECRET_ACCESS_KEY: secretValue,
    },
    assets: [
      {
        filename: "brand-logo.png",
        base64: pngBytes.toString("base64"),
        mimeType: "image/png",
      },
    ],
    clarificationAnswers: { asset_storage: "AWS S3" },
    keepServerAlive: false,
  });

  try {
    assert(state.phase === "READY", `Expected READY, got ${state.phase}: ${state.error}`);
    assert(sandbox, "Expected sandbox instance");

    // Host secret isolation check
    const envExec = await sandbox!.exec("printenv OPENROUTER_API_KEY || echo MISSING");
    assert(envExec.stdout.trim() === "MISSING", "Host OPENROUTER_API_KEY leaked into sandbox!");

    // Sandbox .env.local blocked from readFile / tools
    const readEnvRes = await executeCodingTool(
      sandbox!,
      "readFile",
      JSON.stringify({ path: ".env.local" }),
    );
    assert(readEnvRes.includes("Guardrail:"), `Expected .env.local block, got: ${readEnvRes}`);

    const readTraversalEnv = await executeCodingTool(
      sandbox!,
      "readFile",
      JSON.stringify({ path: "src/../.env.local" }),
    );
    assert(readTraversalEnv.includes("Guardrail:"), "Expected src/../.env.local block");

    // Protected package.json / health route blocked from writeFile
    const writePkgRes = await executeCodingTool(
      sandbox!,
      "writeFile",
      JSON.stringify({ path: "package.json", content: "{}" }),
    );
    assert(writePkgRes.includes("Guardrail:"), "Expected package.json write block");

    // Prompt security: secret value NEVER passed to LLM, only key name
    const allPromptText = mockRouter.capturedMessages.map((m) => m.content ?? "").join("\n");
    assert(allPromptText.includes("AWS_S3_BUCKET"), "Expected env key name in LLM context");
    assert(!allPromptText.includes(secretValue), "Secret env value leaked into LLM prompt!");

    // Design tokens applied into globals.css
    const css = await sandbox!.readFile("src/app/globals.css");
    assert(css.includes("--app-bg: #08090B;"), "Expected midnight-amber dark background token");
    assert(css.includes("--app-primary: #FFC900;"), "Expected midnight-amber primary token");

    // .env.example updated with extra keys without values
    const envExample = await sandbox!.readFile(".env.example");
    assert(envExample.includes("AWS_S3_BUCKET="), "Expected AWS_S3_BUCKET= in .env.example");
    assert(!envExample.includes(secretValue), "Secret leaked into .env.example!");

    // Binary asset round-trip exact bytes
    const readAsset = await sandbox!.readFileBuffer("public/assets/brand-logo.png");
    assert(Buffer.compare(readAsset, pngBytes) === 0, "Binary asset bytes did not match");

    // listDocs discovers offline guide + Next.js docs
    const docsOut = await executeCodingTool(
      sandbox!,
      "listDocs",
      JSON.stringify({ filter: "proxy" }),
    );
    assert(docsOut.includes("16-proxy.md"), `Expected 16-proxy.md in listDocs, got: ${docsOut}`);

    // applyPatch rejects duplicate matches & handles $$ literally
    await sandbox!.writeFile("src/app/dup.ts", "export const a = 1;\nexport const b = 1;\n");
    const dupPatch = await executeCodingTool(
      sandbox!,
      "applyPatch",
      JSON.stringify({ path: "src/app/dup.ts", search: "= 1;", replace: "= 2;" }),
    );
    assert(dupPatch.includes("multiple locations"), `Expected duplicate match rejection, got: ${dupPatch}`);

    const dollarPatch = await executeCodingTool(
      sandbox!,
      "applyPatch",
      JSON.stringify({ path: "src/app/dup.ts", search: "a = 1;", replace: "a = '$$&';" }),
    );
    assert(dollarPatch.startsWith("Patched"), `Expected dollar patch success, got: ${dollarPatch}`);
    const patchedDup = await sandbox!.readFile("src/app/dup.ts");
    assert(patchedDup.includes("'$$&'"), `Expected literal $$& in file, got: ${patchedDup}`);

    // Prisma + PostgreSQL persistence round-trip + encrypted secrets isolation
    await savePersistedRunState(state);
    await saveEncryptedRunSecrets(state.id, {
      envVars: { AWS_S3_BUCKET: secretValue },
      dbPassword: "super-secret-db-pass",
    });
    const loaded = await loadPersistedRunState(state.id);
    assert(loaded?.id === state.id && loaded.phase === "READY", "Persisted RunState failed to reload from Postgres");
    assert(!JSON.stringify(loaded).includes(secretValue), "Secret value persisted in Postgres HarnessRun!");
    assert(
      !JSON.stringify(loaded).includes("super-secret-db-pass"),
      "DB password persisted unencrypted in RunState!",
    );
    const decryptedRunSecrets = await loadEncryptedRunSecrets(state.id);
    assert(
      decryptedRunSecrets?.dbPassword === "super-secret-db-pass" &&
        decryptedRunSecrets.envVars?.AWS_S3_BUCKET === secretValue,
      "Encrypted run secrets failed to decrypt cleanly from Postgres",
    );

    const testProjId = `proj-audit-${state.id}`;
    await saveProject({
      id: testProjId,
      ownerEmail: "audit@example.com",
      name: "audit-demo",
      prompt: state.prompt,
      runId: state.id,
      design: state.design,
      envKeys: state.envKeys,
      assets: state.assets,
      status: "READY",
      createdAt: new Date().toISOString(),
    });
    const fetchedProj = await getProjectById(testProjId);
    assert(fetchedProj?.runId === state.id, "Project failed to reload from Postgres");
    await updateProjectByRunId(state.id, { status: "DEPLOYED" });
    const userProjects = await listProjectsForUser("audit@example.com");
    assert(userProjects.some((p) => p.id === testProjId && p.status === "DEPLOYED"), "Project update failed in Postgres");

    await getPrisma().project.deleteMany({ where: { id: testProjId } });
    await deletePersistedRunState(state.id);

    // Follow-up iterate destructive guard
    const iterRes = await fullRunner.iterate({
      state: { ...state, events: [...state.events] },
      sandbox: sandbox!,
      followUpPrompt: "drop table users and delete all db records",
      keepServerAlive: false,
    });
    assert(
      iterRes.state.phase === "AWAITING_CONFIRMATION",
      `Expected AWAITING_CONFIRMATION on destructive iterate, got ${iterRes.state.phase}`,
    );

    // Follow-up iterate interactive loop: Clarify (RBAC) -> Plan Mode -> Approve -> READY
    const followUpState = {
      ...state,
      requirePlanApproval: true,
      pendingConfirmation: undefined,
      events: [...state.events],
    };
    const iterClarify = await fullRunner.iterate({
      state: followUpState,
      sandbox: sandbox!,
      followUpPrompt: "Add a team member portal and staff workspace settings",
      interactiveMode: true,
      keepServerAlive: false,
    });
    assert(
      iterClarify.state.phase === "AWAITING_CLARIFICATION",
      `Expected AWAITING_CLARIFICATION on follow-up team request, got ${iterClarify.state.phase}`,
    );
    const followQIds = new Set((iterClarify.state.clarifyingQuestions ?? []).map((q) => q.id));
    assert(followQIds.has("auth_rbac"), "Expected follow-up clarifier to ask RBAC question");
    assert(!followQIds.has("site_name"), "Follow-up clarifier must skip site_name unless rebranding");

    const iterPlan = await fullRunner.iterate({
      state: iterClarify.state,
      sandbox: sandbox!,
      followUpPrompt: "Add a team member portal and staff workspace settings",
      clarificationAnswers: { auth_rbac: "RBAC (Admin + Member roles with role guards)" },
      interactiveMode: true,
      keepServerAlive: false,
    });
    assert(
      iterPlan.state.phase === "AWAITING_PLAN_APPROVAL",
      `Expected AWAITING_PLAN_APPROVAL on follow-up plan, got ${iterPlan.state.phase}`,
    );

    const iterDone = await fullRunner.iterate({
      state: iterPlan.state,
      sandbox: sandbox!,
      followUpPrompt: "Add a team member portal and staff workspace settings",
      clarificationAnswers: { auth_rbac: "RBAC (Admin + Member roles with role guards)" },
      planApproved: true,
      interactiveMode: true,
      keepServerAlive: false,
    });
    assert(
      iterDone.state.phase === "READY",
      `Expected READY after approving follow-up plan, got ${iterDone.state.phase}: ${iterDone.state.error}`,
    );
    console.log("   PASS: Follow-up Clarify -> Plan Mode -> Approve -> READY verified cleanly.");

    // Vercel clone URL includes optional env keys
    const vercelUrl = buildVercelCloneUrl("https://github.com/u/r", "r", ["AWS_S3_BUCKET"]);
    assert(vercelUrl.includes("AWS_S3_BUCKET"), "Expected AWS_S3_BUCKET in Vercel clone URL");

    console.log("   PASS: All P1-P4 + Prisma Postgres checks verified cleanly.");
  } finally {
    if (prevOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouter;
    await server?.stop().catch(() => {});
    await sandbox?.destroy().catch(() => {});
    await closePrisma();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
