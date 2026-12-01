import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { MultiModelRouter, ChatMessage } from "./router";
import type { RunningServer, SandboxInstance, SandboxProvider } from "../infra/sandbox";
import {
  buildSupabasePostgresUrls,
  ensureSupabaseStorageBucket,
  getSupabaseProject,
  getSupabaseProjectEnv,
  runSupabaseSql,
  verifyPostgresConnection,
  waitForSupabaseProjectReady,
} from "../infra/supabase";
import { CODING_TOOLS, executeCodingTool } from "./tools";
import { verifySandbox, type VerificationResult } from "./verifier";
import { compactVerificationError, type CompactedAttempt } from "./compaction";
import {
  assertSafePackage,
  detectDestructiveIntent,
  redactConnectionSecrets,
  sanitizeEnvVars,
  sanitizePromptInput,
} from "./guardrails";
import {
  analyzePreflight,
  DesignPreferencesSchema,
  resolvePaletteTokens,
  type ClarifyingQuestion,
  type DesignPreferences,
  type PendingConfirmation,
} from "./preflight";

export const AppSpecSchema = z.object({
  appName: z.string(),
  summary: z.string(),
  routes: z.array(z.string()).min(1),
  apiRoutes: z.array(z.string()).default(["/api/health"]),
  dbTables: z.array(z.string()).default([]),
  prismaSchema: z.string().default(""),
  storageBuckets: z.array(z.string()).default([]),
  sqlMigration: z.string().default(""),
  packages: z.array(z.string()).default([]),
  implementationPlan: z.array(z.string()).default([]),
});

export type AppSpec = z.infer<typeof AppSpecSchema>;

export type RunPhase =
  | "QUEUED"
  | "AWAITING_DB_SETUP"
  | "PREFLIGHT"
  | "AWAITING_CONFIRMATION"
  | "AWAITING_CLARIFICATION"
  | "PLAN"
  | "AWAITING_PLAN_APPROVAL"
  | "PROVISION_DB"
  | "BOOT_SANDBOX"
  | "GENERATE_CODE"
  | "GATE_CHECK"
  | "REPAIR"
  | "READY"
  | "FAILED";

export interface RunEvent {
  timestamp: string;
  phase: RunPhase;
  message: string;
}

export interface UploadedAsset {
  filename: string;
  base64: string;
  mimeType?: string;
}

export interface RunState {
  id: string;
  ownerEmail?: string;
  prompt: string;
  phase: RunPhase;
  workDir?: string;
  design?: DesignPreferences;
  envKeys: string[];
  assets: string[];
  clarifyingQuestions?: ClarifyingQuestion[];
  clarificationAnswers?: Record<string, string>;
  pendingConfirmation?: PendingConfirmation;
  confirmDestructive?: boolean;
  requirePlanApproval?: boolean;
  planApproved?: boolean;
  requireDbSetup?: boolean;
  dbSetupCompleted?: boolean;
  pendingFollowUpPrompt?: string;
  pendingFollowUpMode?: boolean;
  supabaseProjectId?: string;
  supabaseProjectName?: string;
  migrationApplied?: boolean;
  migrationError?: string;
  appSpec?: AppSpec;
  checkpoints: string[];
  attempts: CompactedAttempt[];
  previewUrl?: string;
  error?: string;
  totalTokens: number;
  startedAt: number;
  finishedAt?: number;
  events: RunEvent[];
}

export interface HarnessConfig {
  maxRepairRetries: number;
  maxToolCallsPerPhase: number;
  maxWallTimeMs: number;
}

const DEFAULT_CONFIG: HarnessConfig = {
  maxRepairRetries: 4,
  maxToolCallsPerPhase: 25,
  maxWallTimeMs: 240_000,
};

export type RunListener = (event: RunEvent, state: RunState) => void;

function loadTemplateContext(): { agentsMd: string; dependencies: Record<string, string> } {
  const templateDir = resolve(import.meta.dir, "../../../../templates/nextjs-supabase-base");
  let agentsMd = "";
  let dependencies: Record<string, string> = {};
  try {
    const agentsPath = join(templateDir, "AGENTS.md");
    if (existsSync(agentsPath)) {
      agentsMd = readFileSync(agentsPath, "utf8");
    }
    const pkgPath = join(templateDir, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        dependencies?: Record<string, string>;
      };
      dependencies = pkg.dependencies ?? {};
    }
  } catch {
    // Fallback to sandbox reads later
  }
  return { agentsMd, dependencies };
}

function buildDesignCssBlock(design?: DesignPreferences): string {
  const tokens = resolvePaletteTokens(design);
  return `@import "tailwindcss";

:root {
  --app-bg: ${tokens.background};
  --app-surface: ${tokens.surface};
  --app-fg: ${tokens.foreground};
  --app-muted: ${tokens.muted};
  --app-primary: ${tokens.primary};
  --app-accent: ${tokens.accent};
  --app-border: ${tokens.border};
}

@theme inline {
  --color-background: var(--app-bg);
  --color-surface: var(--app-surface);
  --color-foreground: var(--app-fg);
  --color-muted: var(--app-muted);
  --color-primary: var(--app-primary);
  --color-accent: var(--app-accent);
  --color-border: var(--app-border);
}

body {
  background-color: var(--app-bg);
  color: var(--app-fg);
}
`;
}

function buildDesignPromptSummary(design?: DesignPreferences): string {
  const tokens = resolvePaletteTokens(design);
  return [
    `Theme Mode: ${tokens.themeMode}`,
    `Palette Preset: ${tokens.preset} | Style Mood: ${tokens.styleMood} | Font Style: ${tokens.fontStyle}`,
    `CSS Tokens already wired in src/app/globals.css: --app-bg=${tokens.background}, --app-surface=${tokens.surface}, --app-fg=${tokens.foreground}, --app-muted=${tokens.muted}, --app-primary=${tokens.primary}, --app-accent=${tokens.accent}, --app-border=${tokens.border}`,
    `Use these CSS variables (or Tailwind classes bg-[var(--app-bg)], bg-[var(--app-surface)], text-[var(--app-fg)], text-[var(--app-muted)], bg-[var(--app-primary)], text-[var(--app-accent)], border-[var(--app-border)]) consistently across pages.`,
  ].join("\n");
}

function buildEnvManifestPrompt(envKeys: string[]): string {
  if (envKeys.length === 0) {
    return "Configured environment variable keys: NONE (no external DB/S3/Stripe secrets provided; avoid crashing on missing env vars and handle unconfigured integrations gracefully).";
  }
  return [
    `Configured environment variable keys (values are already stored securely in .env.local — NEVER read .env.local and NEVER hardcode secret values):`,
    ...envKeys.map((k) => `- ${k}`),
    `Use ONLY these exact env var names via process.env.<KEY>. Keep non-NEXT_PUBLIC_* keys strictly on the server (Route Handlers / Server Components / Server Actions).`,
  ].join("\n");
}

export class HarnessRunner {
  private readonly config: HarnessConfig;

  constructor(
    private readonly router: MultiModelRouter,
    private readonly sandboxProvider: SandboxProvider,
    config?: Partial<HarnessConfig>,
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  async run(params: {
    runId: string;
    ownerEmail?: string;
    prompt: string;
    design?: DesignPreferences;
    envVars?: Record<string, string>;
    assets?: UploadedAsset[];
    supabaseProjectId?: string;
    supabaseProjectName?: string;
    supabaseDbPassword?: string;
    supabaseToken?: string;
    clarificationAnswers?: Record<string, string>;
    confirmDestructive?: boolean;
    requirePlanApproval?: boolean;
    planApproved?: boolean;
    requireDbSetup?: boolean;
    dbSetupCompleted?: boolean;
    siteNameProvided?: boolean;
    interactiveMode?: boolean;
    existingState?: RunState;
    onEvent?: RunListener;
    keepServerAlive?: boolean;
  }): Promise<{ state: RunState; sandbox?: SandboxInstance; server?: RunningServer }> {
    const cleanPrompt = sanitizePromptInput(params.prompt);
    const cleanEnv = sanitizeEnvVars(params.envVars);
    const dbPassword = params.supabaseDbPassword?.trim() || cleanEnv.SUPABASE_DB_PASSWORD;
    delete cleanEnv.SUPABASE_DB_PASSWORD;

    const parsedDesign = params.design
      ? DesignPreferencesSchema.parse(params.design)
      : params.existingState?.design;

    const initialEnvKeys = new Set<string>([
      ...(params.existingState?.envKeys ?? []),
      ...Object.keys(cleanEnv),
    ]);
    if (params.supabaseProjectId) {
      initialEnvKeys.add("NEXT_PUBLIC_SUPABASE_URL");
      initialEnvKeys.add("NEXT_PUBLIC_SUPABASE_ANON_KEY");
      initialEnvKeys.add("SUPABASE_SERVICE_ROLE_KEY");
      initialEnvKeys.add("DATABASE_URL");
      initialEnvKeys.add("DIRECT_URL");
    }

    const assetPaths = (params.assets ?? []).map((a) => {
      const safeName = a.filename.replace(/[^A-Za-z0-9._-]/g, "_");
      return `public/assets/${safeName}`;
    });

    const state: RunState = params.existingState
      ? {
        ...params.existingState,
        prompt: cleanPrompt,
        design: parsedDesign,
        envKeys: Array.from(initialEnvKeys),
        assets: assetPaths.length > 0 ? assetPaths : params.existingState.assets,
        clarificationAnswers: params.clarificationAnswers ?? params.existingState.clarificationAnswers,
        confirmDestructive: params.confirmDestructive ?? params.existingState.confirmDestructive,
        requirePlanApproval:
          params.requirePlanApproval ?? params.existingState.requirePlanApproval,
        planApproved: params.planApproved ?? params.existingState.planApproved,
        requireDbSetup: params.requireDbSetup ?? params.existingState.requireDbSetup,
        dbSetupCompleted: params.dbSetupCompleted ?? params.existingState.dbSetupCompleted,
        supabaseProjectId: params.supabaseProjectId ?? params.existingState.supabaseProjectId,
        supabaseProjectName: params.supabaseProjectName ?? params.existingState.supabaseProjectName,
        pendingConfirmation: undefined,
        clarifyingQuestions: undefined,
        error: undefined,
        startedAt: Date.now(),
        finishedAt: undefined,
      }
      : {
        id: params.runId,
        ownerEmail: params.ownerEmail,
        prompt: cleanPrompt,
        phase: "QUEUED",
        design: parsedDesign,
        envKeys: Array.from(initialEnvKeys),
        assets: assetPaths,
        clarificationAnswers: params.clarificationAnswers,
        confirmDestructive: params.confirmDestructive,
        requirePlanApproval: params.requirePlanApproval,
        planApproved: params.planApproved,
        requireDbSetup: params.requireDbSetup,
        dbSetupCompleted: params.dbSetupCompleted ?? !params.requireDbSetup,
        supabaseProjectId: params.supabaseProjectId,
        supabaseProjectName: params.supabaseProjectName,
        checkpoints: [],
        attempts: [],
        totalTokens: 0,
        startedAt: Date.now(),
        events: [],
      };

    const emit = (phase: RunPhase, message: string) => {
      state.phase = phase;
      const evt: RunEvent = {
        timestamp: new Date().toISOString(),
        phase,
        message,
      };
      state.events.push(evt);
      params.onEvent?.(evt, state);
    };

    const checkBudget = () => {
      if (Date.now() - state.startedAt > this.config.maxWallTimeMs) {
        throw new Error(`Wall-time budget exceeded (${this.config.maxWallTimeMs}ms)`);
      }
    };

    let sandbox: SandboxInstance | undefined;
    let server: RunningServer | undefined;

    try {
      if (state.requireDbSetup && !state.dbSetupCompleted) {
        emit(
          "AWAITING_DB_SETUP",
          "Configure Supabase database & password (or skip DB) in the popup to proceed.",
        );
        return { state };
      }

      const templateCtx = loadTemplateContext();
      const envManifest = buildEnvManifestPrompt(state.envKeys);
      const designSummary = buildDesignPromptSummary(state.design);
      const answersBlock = state.clarificationAnswers
        ? `\nUser Clarification Answers:\n${JSON.stringify(state.clarificationAnswers, null, 2)}`
        : "";
      const assetsBlock =
        state.assets.length > 0
          ? `\nUploaded Static Assets already placed in sandbox:\n${state.assets.map((p) => `- ${p} (reference in UI as /${p.replace(/^public\//, "")})`).join("\n")}`
          : "\nLogo / Brand Asset: No custom logo uploaded — generate a clean custom SVG brand mark at public/assets/logo.svg matching the selected colour palette and reference it as /assets/logo.svg.";

      let appSpec: AppSpec;
      if (state.planApproved && state.appSpec) {
        appSpec = AppSpecSchema.parse(state.appSpec);
        emit("PLAN", `Using approved plan "${appSpec.appName}".`);
      } else {
        // 0. PREFLIGHT (Destructive safety gate + clarifying questions)
        emit("PREFLIGHT", "Checking prompt safety, missing requirements, and integrations...");
        const hasDbCredentials = Boolean(
          dbPassword || cleanEnv.DATABASE_URL || cleanEnv.DIRECT_URL,
        );
        const preflight = await analyzePreflight({
          prompt: cleanPrompt,
          envKeys: state.envKeys,
          hasSupabase: Boolean(params.supabaseProjectId || state.supabaseProjectId),
          hasDbConnectionCredentials: hasDbCredentials,
          supabaseProjectName: params.supabaseProjectName ?? state.supabaseProjectName,
          clarificationAnswers: state.clarificationAnswers,
          confirmDestructive: state.confirmDestructive,
          interactiveMode: params.interactiveMode,
          hasUserProvidedSiteName:
            params.siteNameProvided || Boolean(state.clarificationAnswers?.site_name),
          hasUserProvidedDesign: Boolean(state.design),
          hasAssets: state.assets.length > 0,
          router: this.router,
        });

        if (preflight.status === "NEEDS_CONFIRMATION") {
          state.pendingConfirmation = preflight.confirmation;
          emit("AWAITING_CONFIRMATION", preflight.confirmation.reason);
          return { state };
        }

        if (preflight.status === "NEEDS_CLARIFICATION") {
          state.clarifyingQuestions = preflight.questions;
          emit(
            "AWAITING_CLARIFICATION",
            `Waiting for user input on ${preflight.questions.length} clarifying question(s).`,
          );
          return { state };
        }

        // 1. PLAN (isolated JSON call with AGENTS.md + design + env keys)
        emit("PLAN", "Planning architecture, routes, Prisma schema, and storage buckets...");
        const planRes = await this.router.generateJSON({
          role: "planner",
          schema: AppSpecSchema,
          messages: [
            {
              role: "system",
              content: `You are a Next.js 16 App Router + Prisma 7 + Supabase (Auth & Storage) architect.
Architecture contract:
- Frontend ('use client'): ONLY Supabase Auth, Storage uploads, and fetch('/api/*'). NEVER call supabase.from() or Prisma on the client.
- Backend (/api/* Route Handlers, Server Components, Server Actions): Verify auth with supabase.auth.getUser(), then query Postgres via Prisma 7 (getPrisma()).
- Output strict JSON with keys:
  - appName (kebab-case)
  - summary (1-2 sentences)
  - implementationPlan (3-6 concise build steps describing pages, APIs, auth/storage, and schema)
  - routes (array starting with '/')
  - apiRoutes (array including '/api/health')
  - dbTables (array of model/table names)
  - prismaSchema (complete valid Prisma 7 schema starting with generator client { provider = "prisma-client" output = "../src/generated/prisma" } and datasource db { provider = "postgresql" } WITHOUT url = env(...) when dbTables > 0, else "")
  - storageBuckets (array of Supabase Storage bucket names if app needs file/image uploads, else [])
  - sqlMigration (optional extra Postgres DDL/extensions if needed, else "")
  - packages (extra npm packages ONLY if needed; NEVER include next, react, react-dom, tailwindcss, @supabase/ssr, @supabase/supabase-js, prisma, @prisma/client, @prisma/adapter-pg, pg, lucide-react as they are already pre-installed).

Pre-installed template rules:
${templateCtx.agentsMd}

Pre-installed dependencies: ${Object.keys(templateCtx.dependencies).join(", ")}`,
            },
            {
              role: "user",
              content: `User Prompt: ${cleanPrompt}${answersBlock}${assetsBlock}\n\n${designSummary}\n\n${envManifest}`,
            },
          ],
        });
        appSpec = AppSpecSchema.parse(planRes.data);
        state.appSpec = appSpec;
        state.totalTokens += planRes.totalTokens;
        emit("PLAN", `Planned "${appSpec.appName}" via ${planRes.provider}/${planRes.model}`);
      }

      // Secondary destructive guard on planned SQL migration
      if (appSpec.sqlMigration.trim() && !state.confirmDestructive) {
        const sqlGuard = detectDestructiveIntent(appSpec.sqlMigration);
        if (
          sqlGuard.isDestructive ||
          /\b(DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE)\b/i.test(appSpec.sqlMigration)
        ) {
          state.pendingConfirmation = {
            id: `confirm-sql-${crypto.randomUUID().slice(0, 8)}`,
            action: "DESTRUCTIVE_SQL_MIGRATION",
            severity: "critical",
            reason: "The planned SQL migration contains destructive DROP/TRUNCATE statements.",
            impactSummary: appSpec.sqlMigration.slice(0, 500),
            requiredPhrase: "CONFIRM DELETE",
            matchedSignals: sqlGuard.matches.length > 0 ? sqlGuard.matches : ["destructive SQL"],
          };
          emit("AWAITING_CONFIRMATION", state.pendingConfirmation.reason);
          return { state };
        }
      }

      // 1b. PLAN APPROVAL GATE (when interactive Plan Mode is enabled)
      if (state.requirePlanApproval && !state.planApproved) {
        emit(
          "AWAITING_PLAN_APPROVAL",
          "Plan ready for review. Approve, edit, or request revisions before provisioning DB and generating code.",
        );
        return { state };
      }

      // 2. PROVISION_DB (if Supabase project attached)
      let effectiveEnv: Record<string, string> = { ...cleanEnv };
      if (params.supabaseProjectId && params.supabaseToken) {
        checkBudget();
        emit("PROVISION_DB", `Checking Supabase project ${params.supabaseProjectId}...`);
        const proj = await getSupabaseProject(params.supabaseToken, params.supabaseProjectId);
        if (proj.status !== "ACTIVE_HEALTHY") {
          emit("PROVISION_DB", `Waiting for Supabase project (${proj.status}) to become ready...`);
          await waitForSupabaseProjectReady(params.supabaseToken, params.supabaseProjectId);
        }
        const supaEnv = await getSupabaseProjectEnv(
          params.supabaseToken,
          params.supabaseProjectId,
        );
        effectiveEnv = { ...effectiveEnv, ...supaEnv };
        for (const k of Object.keys(supaEnv)) {
          if (!state.envKeys.includes(k)) state.envKeys.push(k);
        }

        if (dbPassword && (!effectiveEnv.DATABASE_URL || !effectiveEnv.DIRECT_URL)) {
          emit("PROVISION_DB", "Resolving Supabase Postgres pooler URLs...");
          const pgUrls = await buildSupabasePostgresUrls({
            token: params.supabaseToken,
            projectRef: params.supabaseProjectId,
            dbPassword,
            region: proj.region,
          });
          effectiveEnv.DATABASE_URL = effectiveEnv.DATABASE_URL ?? pgUrls.DATABASE_URL;
          effectiveEnv.DIRECT_URL = effectiveEnv.DIRECT_URL ?? pgUrls.DIRECT_URL;
        }

        if (effectiveEnv.DIRECT_URL || effectiveEnv.DATABASE_URL) {
          emit("PROVISION_DB", "Verifying direct PostgreSQL connection...");
          try {
            await verifyPostgresConnection(effectiveEnv.DIRECT_URL ?? effectiveEnv.DATABASE_URL);
            emit("PROVISION_DB", "PostgreSQL connection verified.");
          } catch (connErr) {
            const safeErr = redactConnectionSecrets(
              connErr instanceof Error ? connErr.message : String(connErr),
            );
            if (params.interactiveMode) {
              state.clarifyingQuestions = [
                {
                  id: "supabase_db_password",
                  question: `PostgreSQL connection failed for "${params.supabaseProjectName ?? params.supabaseProjectId}". Re-enter your Supabase database password:`,
                  why: safeErr,
                  type: "secrets",
                  envKeys: ["SUPABASE_DB_PASSWORD"],
                },
              ];
              emit("AWAITING_CLARIFICATION", safeErr);
              return { state };
            }
            throw new Error(safeErr);
          }
        }

        for (const bucket of appSpec.storageBuckets) {
          try {
            await ensureSupabaseStorageBucket(
              supaEnv.NEXT_PUBLIC_SUPABASE_URL,
              supaEnv.SUPABASE_SERVICE_ROLE_KEY,
              bucket,
              true,
            );
            emit("PROVISION_DB", `Ensured Supabase Storage bucket "${bucket}".`);
          } catch (bucketErr) {
            emit(
              "PROVISION_DB",
              `Storage bucket "${bucket}" warning: ${bucketErr instanceof Error ? bucketErr.message : String(bucketErr)}`,
            );
          }
        }

        if (appSpec.sqlMigration.trim()) {
          emit("PROVISION_DB", "Applying extra SQL setup to Supabase...");
          try {
            await runSupabaseSql(
              params.supabaseToken,
              params.supabaseProjectId,
              appSpec.sqlMigration,
              { allowDestructive: state.confirmDestructive },
            );
            state.migrationApplied = true;
            emit("PROVISION_DB", "Supabase SQL setup applied.");
          } catch (migErr) {
            state.migrationApplied = false;
            state.migrationError = redactConnectionSecrets(
              migErr instanceof Error ? migErr.message : String(migErr),
            );
            emit("PROVISION_DB", `Migration warning: ${state.migrationError}`);
          }
        }
      }

      // 3. BOOT_SANDBOX
      checkBudget();
      emit("BOOT_SANDBOX", `Booting ${this.sandboxProvider.name} sandbox...`);
      sandbox = await this.sandboxProvider.boot(params.runId, effectiveEnv);
      state.workDir = sandbox.workDir;

      // Apply user design tokens deterministically to globals.css & layout.tsx
      await sandbox.writeFile("src/app/globals.css", buildDesignCssBlock(state.design));
      if (state.design?.themeMode === "dark") {
        const layout = await sandbox.readFile("src/app/layout.tsx");
        await sandbox.writeFile(
          "src/app/layout.tsx",
          layout.replace('<html lang="en">', '<html lang="en" className="dark">'),
        );
      }

      // Write uploaded binary assets into public/assets/
      for (const asset of params.assets ?? []) {
        const safeName = asset.filename.replace(/[^A-Za-z0-9._-]/g, "_");
        await sandbox.writeFileBuffer(
          `public/assets/${safeName}`,
          Buffer.from(asset.base64, "base64"),
        );
      }

      // Write & generate/push Prisma 7 schema
      if (appSpec.prismaSchema.trim()) {
        await sandbox.writeFile("prisma/schema.prisma", `${appSpec.prismaSchema.trim()}\n`);
        emit("BOOT_SANDBOX", "Running Prisma generate...");
        const genPrisma = await sandbox.exec("npx prisma generate", { timeoutMs: 60_000 });
        if (genPrisma.exitCode !== 0) {
          emit(
            "BOOT_SANDBOX",
            `Prisma generate warning: ${redactConnectionSecrets(genPrisma.stderr).slice(0, 300)}`,
          );
        }

        if (effectiveEnv.DIRECT_URL || effectiveEnv.DATABASE_URL) {
          emit("BOOT_SANDBOX", "Pushing Prisma schema to PostgreSQL...");
          const pushCmd = state.confirmDestructive
            ? "npx prisma db push --accept-data-loss"
            : "npx prisma db push";
          const pushRes = await sandbox.exec(pushCmd, { timeoutMs: 60_000 });
          if (pushRes.exitCode === 0) {
            state.migrationApplied = true;
            emit("BOOT_SANDBOX", "Prisma schema synced with PostgreSQL.");
          } else {
            const safeErr = redactConnectionSecrets(
              `${pushRes.stdout}\n${pushRes.stderr}`.trim(),
            );
            state.migrationApplied = false;
            state.migrationError = safeErr.slice(0, 500);
            emit("BOOT_SANDBOX", `Prisma db push warning: ${state.migrationError}`);
          }
        }
      }

      // Persist optional SQL migration file into repo
      if (appSpec.sqlMigration.trim()) {
        await sandbox.writeFile("supabase/migrations/001_init.sql", `${appSpec.sqlMigration.trim()}\n`);
      }

      // Auto-install planned extra npm packages (skipping pre-installed ones)
      for (const pkg of appSpec.packages) {
        const baseName = pkg.startsWith("@")
          ? `@${pkg.slice(1).split("@")[0]}`
          : pkg.split("@")[0];
        if (baseName && !templateCtx.dependencies[baseName]) {
          try {
            const safePkg = assertSafePackage(pkg);
            emit("BOOT_SANDBOX", `Installing planned package: ${safePkg}...`);
            await sandbox.exec(`npm install --ignore-scripts ${safePkg}`, { timeoutMs: 60_000 });
          } catch (pkgErr) {
            emit(
              "BOOT_SANDBOX",
              `Skipped package ${pkg}: ${pkgErr instanceof Error ? pkgErr.message : String(pkgErr)}`,
            );
          }
        }
      }

      const bootHash = await sandbox.gitCheckpoint("chk-0: configured template");
      state.checkpoints.push(bootHash);

      // 4. GENERATE_CODE (fresh context)
      checkBudget();
      emit("GENERATE_CODE", "Generating Next.js App Router code...");
      const agentsMd = await sandbox.readFile("AGENTS.md").catch(() => templateCtx.agentsMd);
      const fileTree = (await sandbox.listFiles()).join("\n");
      const updatedEnvManifest = buildEnvManifestPrompt(state.envKeys);

      const genRes = await this.runToolLoop({
        role: "coder",
        sandbox,
        deadlineMs: state.startedAt + this.config.maxWallTimeMs,
        messages: [
          {
            role: "system",
            content: `You are an expert Next.js 16 + TypeScript + React 19 + Tailwind v4 + Prisma 7 + Supabase Auth/Storage developer.

${agentsMd}

${designSummary}

${updatedEnvManifest}

Offline Docs: Call \`listDocs\` or \`readFile\` on \`docs/SUPABASE_NEXT16_GUIDE.md\` and \`node_modules/next/dist/docs/*\` if you need exact API signatures.
Reuse pre-wired \`src/lib/prisma.ts\`, \`src/lib/supabase/client.ts\`, \`src/lib/supabase/server.ts\`, and \`src/proxy.ts\`.
CRITICAL: All database reads/writes MUST run on the server using \`getPrisma()\` inside \`/api/*\` or Server Components/Actions. NEVER call \`supabase.from()\` in \`'use client'\` files. Do not touch protected config files.`,
          },
          {
            role: "user",
            content: `User Prompt: ${cleanPrompt}${answersBlock}${assetsBlock}\n\nAppSpec:\n${JSON.stringify(state.appSpec, null, 2)}\n\nExisting Files:\n${fileTree}`,
          },
        ],
        onTool: (name) => emit("GENERATE_CODE", `Tool: ${name}`),
      });
      state.totalTokens += genRes.tokens;
      if (genRes.hitToolCap) {
        emit("GENERATE_CODE", `Reached maxToolCallsPerPhase (${this.config.maxToolCallsPerPhase}); proceeding to Gate Check.`);
      }

      const genCheckpoint = await sandbox.gitCheckpoint("chk-generate");
      state.checkpoints.push(genCheckpoint);

      // 5. GATE_CHECK + Bounded REPAIR loop
      await this.runVerifyAndRepairLoop({
        sandbox,
        state,
        appSpec,
        agentsMd,
        envManifest: updatedEnvManifest,
        designSummary,
        emit,
        checkBudget,
      });

      // 6. READY (start live preview server if requested)
      if (params.keepServerAlive !== false) {
        server = await sandbox.startServer();
        state.previewUrl = server.previewUrl;
      }
      state.finishedAt = Date.now();
      emit("READY", `App verified and ready${state.previewUrl ? ` at ${state.previewUrl}` : ""}.`);
      return { state, sandbox, server };
    } catch (err) {
      state.error = redactConnectionSecrets(
        err instanceof Error ? err.message : String(err),
      );
      state.finishedAt = Date.now();
      emit("FAILED", state.error);
      if (server) await server.stop().catch(() => { });
      if (sandbox && state.phase !== "AWAITING_CONFIRMATION" && state.phase !== "AWAITING_CLARIFICATION") {
        await sandbox.destroy().catch(() => { });
      }
      return { state };
    }
  }

  /**
   * Revises the current AppSpec plan using user feedback before building.
   */
  async replan(params: {
    state: RunState;
    feedback: string;
    onEvent?: RunListener;
  }): Promise<RunState> {
    const { state } = params;
    const cleanFeedback = sanitizePromptInput(params.feedback);
    const emit = (phase: RunPhase, message: string) => {
      state.phase = phase;
      const evt: RunEvent = {
        timestamp: new Date().toISOString(),
        phase,
        message,
      };
      state.events.push(evt);
      params.onEvent?.(evt, state);
    };

    try {
      const templateCtx = loadTemplateContext();
      const envManifest = buildEnvManifestPrompt(state.envKeys);
      const designSummary = buildDesignPromptSummary(state.design);
      emit("PLAN", `Revising plan with feedback: "${cleanFeedback.slice(0, 80)}"...`);

      const planRes = await this.router.generateJSON({
        role: "planner",
        schema: AppSpecSchema,
        messages: [
          {
            role: "system",
            content: `You are a Next.js 16 App Router + Prisma 7 + Supabase (Auth & Storage) architect revising an existing plan based on user feedback.
Output strict JSON matching the AppSpec schema (appName, summary, implementationPlan, routes, apiRoutes, dbTables, prismaSchema, storageBuckets, sqlMigration, packages).

Pre-installed template rules:
${templateCtx.agentsMd}

Pre-installed dependencies: ${Object.keys(templateCtx.dependencies).join(", ")}`,
          },
          {
            role: "user",
            content: `${state.pendingFollowUpMode && state.pendingFollowUpPrompt ? `Original Prompt: ${state.prompt}\nActive Change Request: ${state.pendingFollowUpPrompt}` : `Original Prompt: ${state.prompt}`}\n\nPrevious Plan:\n${JSON.stringify(state.appSpec, null, 2)}\n\nUser Revision Feedback:\n${cleanFeedback}\n\n${designSummary}\n\n${envManifest}`,
          },
        ],
      });

      state.appSpec = AppSpecSchema.parse(planRes.data);
      state.planApproved = false;
      state.totalTokens += planRes.totalTokens;
      emit("PLAN", `Revised plan "${state.appSpec.appName}" via ${planRes.provider}/${planRes.model}`);
      emit("AWAITING_PLAN_APPROVAL", "Revised plan ready for your review.");
      return state;
    } catch (err) {
      state.error = redactConnectionSecrets(
        err instanceof Error ? err.message : String(err),
      );
      emit("FAILED", state.error);
      return state;
    }
  }

  /**
   * Applies a follow-up edit/feature prompt to an existing sandbox with full
   * Clarify -> Plan Mode -> Approval -> Code/DB Sync -> Two-Gate Verification.
   */
  async iterate(params: {
    state: RunState;
    sandbox: SandboxInstance;
    followUpPrompt: string;
    clarificationAnswers?: Record<string, string>;
    confirmDestructive?: boolean;
    planApproved?: boolean;
    interactiveMode?: boolean;
    onEvent?: RunListener;
    keepServerAlive?: boolean;
  }): Promise<{ state: RunState; server?: RunningServer }> {
    const { state, sandbox } = params;
    const cleanFollowUp = sanitizePromptInput(params.followUpPrompt);
    state.startedAt = Date.now();
    state.finishedAt = undefined;
    state.error = undefined;
    state.pendingConfirmation = undefined;
    state.clarifyingQuestions = undefined;
    state.pendingFollowUpPrompt = cleanFollowUp;
    state.pendingFollowUpMode = true;
    if (params.clarificationAnswers) {
      state.clarificationAnswers = {
        ...(state.clarificationAnswers ?? {}),
        ...params.clarificationAnswers,
      };
    }

    const emit = (phase: RunPhase, message: string) => {
      state.phase = phase;
      const evt: RunEvent = {
        timestamp: new Date().toISOString(),
        phase,
        message,
      };
      state.events.push(evt);
      params.onEvent?.(evt, state);
    };

    const checkBudget = () => {
      if (Date.now() - state.startedAt > this.config.maxWallTimeMs) {
        throw new Error(`Wall-time budget exceeded (${this.config.maxWallTimeMs}ms)`);
      }
    };

    let server: RunningServer | undefined;
    try {
      const templateCtx = loadTemplateContext();
      const agentsMd = await sandbox.readFile("AGENTS.md").catch(() => templateCtx.agentsMd);
      const fileTree = (await sandbox.listFiles()).join("\n");
      const envManifest = buildEnvManifestPrompt(state.envKeys);
      const designSummary = buildDesignPromptSummary(state.design);

      if (!(params.planApproved && state.appSpec)) {
        emit("PREFLIGHT", "Analyzing follow-up request safety & clarifying questions...");
        const preflight = await analyzePreflight({
          prompt: cleanFollowUp,
          envKeys: state.envKeys,
          hasSupabase: Boolean(state.supabaseProjectId),
          hasDbConnectionCredentials: true,
          supabaseProjectName: state.supabaseProjectName,
          clarificationAnswers: params.clarificationAnswers,
          confirmDestructive: params.confirmDestructive,
          interactiveMode: params.interactiveMode,
          isFollowUp: true,
          hasUserProvidedSiteName: true,
          hasUserProvidedDesign: false,
          hasAssets: state.assets.length > 0,
          existingAppSpec: state.appSpec
            ? {
                appName: state.appSpec.appName,
                summary: state.appSpec.summary,
                routes: state.appSpec.routes,
                dbTables: state.appSpec.dbTables,
              }
            : undefined,
          router: this.router,
        });

        if (preflight.status === "NEEDS_CONFIRMATION") {
          state.pendingConfirmation = preflight.confirmation;
          emit("AWAITING_CONFIRMATION", preflight.confirmation.reason);
          return { state };
        }

        if (preflight.status === "NEEDS_CLARIFICATION") {
          state.clarifyingQuestions = preflight.questions;
          emit(
            "AWAITING_CLARIFICATION",
            `Waiting for your answers on ${preflight.questions.length} follow-up question(s).`,
          );
          return { state };
        }

        emit("PLAN", `Planning follow-up changes for "${cleanFollowUp.slice(0, 80)}"...`);
        const followUpAnswersBlock = params.clarificationAnswers
          ? `\nUser Clarification Answers:\n${JSON.stringify(params.clarificationAnswers, null, 2)}`
          : "";
        const planRes = await this.router.generateJSON({
          role: "planner",
          schema: AppSpecSchema,
          messages: [
            {
              role: "system",
              content: `You are a Next.js 16 App Router + Prisma 7 + Supabase (Auth & Storage) architect planning an incremental update to an existing app.
Preserve existing working routes/models unless asked to remove them, and return the complete updated AppSpec JSON (appName, summary, implementationPlan, routes, apiRoutes, dbTables, prismaSchema, storageBuckets, sqlMigration, packages).

Pre-installed template rules:
${templateCtx.agentsMd}

Pre-installed dependencies: ${Object.keys(templateCtx.dependencies).join(", ")}`,
            },
            {
              role: "user",
              content: `Follow-up Request: ${cleanFollowUp}${followUpAnswersBlock}\n\nCurrent AppSpec:\n${JSON.stringify(state.appSpec, null, 2)}\n\nExisting Files:\n${fileTree}\n\n${designSummary}\n\n${envManifest}`,
            },
          ],
        });
        state.appSpec = AppSpecSchema.parse(planRes.data);
        state.planApproved = false;
        state.totalTokens += planRes.totalTokens;
        emit("PLAN", `Planned update "${state.appSpec.appName}" via ${planRes.provider}/${planRes.model}`);

        if (state.requirePlanApproval && !params.planApproved) {
          emit(
            "AWAITING_PLAN_APPROVAL",
            "Change plan ready for your review. Approve, edit, or revise before modifying code.",
          );
          return { state };
        }
      } else {
        emit("PLAN", "Applying approved follow-up plan...");
      }

      // Sync theme CSS & Prisma schema if updated
      await sandbox.writeFile("src/app/globals.css", buildDesignCssBlock(state.design));
      if (state.appSpec?.prismaSchema?.trim()) {
        await sandbox.writeFile("prisma/schema.prisma", `${state.appSpec.prismaSchema.trim()}\n`);
        await sandbox.exec("npx prisma generate", { timeoutMs: 60_000 });
        if (state.envKeys.includes("DATABASE_URL") || state.envKeys.includes("DIRECT_URL")) {
          const pushCmd =
            params.confirmDestructive || state.confirmDestructive
              ? "npx prisma db push --accept-data-loss"
              : "npx prisma db push";
          const pushRes = await sandbox.exec(pushCmd, { timeoutMs: 60_000 });
          if (pushRes.exitCode === 0) {
            state.migrationApplied = true;
            state.migrationError = undefined;
          } else {
            state.migrationApplied = false;
            state.migrationError = redactConnectionSecrets(
              `${pushRes.stdout}\n${pushRes.stderr}`.trim(),
            ).slice(0, 500);
          }
        }
      }

      emit("GENERATE_CODE", `Applying follow-up edit: "${cleanFollowUp.slice(0, 80)}"...`);
      const updatedFileTree = (await sandbox.listFiles()).join("\n");

      const editRes = await this.runToolLoop({
        role: "coder",
        sandbox,
        deadlineMs: state.startedAt + this.config.maxWallTimeMs,
        messages: [
          {
            role: "system",
            content: `You are an expert Next.js 16 + TypeScript + Prisma 7 + Supabase Auth/Storage developer updating an existing verified project.\n\n${agentsMd}\n\n${designSummary}\n\n${envManifest}\n\nPrefer applyPatch for targeted edits. Keep all DB access strictly on the server via getPrisma().`,
          },
          {
            role: "user",
            content: `Follow-up Request: ${cleanFollowUp}${params.clarificationAnswers ? `\nClarification Answers:\n${JSON.stringify(params.clarificationAnswers, null, 2)}` : ""}\n\nApproved Updated AppSpec:\n${JSON.stringify(state.appSpec, null, 2)}\n\nExisting Files:\n${updatedFileTree}`,
          },
        ],
        onTool: (name) => emit("GENERATE_CODE", `Tool: ${name}`),
      });
      state.totalTokens += editRes.tokens;
      state.checkpoints.push(await sandbox.gitCheckpoint("chk-iterate"));

      await this.runVerifyAndRepairLoop({
        sandbox,
        state,
        appSpec: state.appSpec ?? {
          appName: "next-amber-app",
          summary: cleanFollowUp,
          routes: ["/"],
          apiRoutes: ["/api/health"],
          dbTables: [],
          prismaSchema: "",
          storageBuckets: [],
          sqlMigration: "",
          packages: [],
          implementationPlan: [],
        },
        agentsMd,
        envManifest,
        designSummary,
        emit,
        checkBudget,
        allowDestructiveSql: params.confirmDestructive,
      });

      state.pendingFollowUpPrompt = undefined;
      state.pendingFollowUpMode = undefined;
      state.planApproved = true;
      if (params.keepServerAlive !== false) {
        server = await sandbox.startServer();
        state.previewUrl = server.previewUrl;
      }
      state.finishedAt = Date.now();
      emit("READY", `Follow-up verified and ready${state.previewUrl ? ` at ${state.previewUrl}` : ""}.`);
      return { state, server };
    } catch (err) {
      state.error = redactConnectionSecrets(
        err instanceof Error ? err.message : String(err),
      );
      state.finishedAt = Date.now();
      emit("FAILED", state.error);
      if (server) await server.stop().catch(() => { });
      return { state };
    }
  }

  private async runVerifyAndRepairLoop(params: {
    sandbox: SandboxInstance;
    state: RunState;
    appSpec: AppSpec;
    agentsMd: string;
    envManifest: string;
    designSummary: string;
    emit: (phase: RunPhase, msg: string) => void;
    checkBudget: () => void;
    allowDestructiveSql?: boolean;
  }): Promise<void> {
    const { sandbox, state, appSpec, emit, checkBudget } = params;
    let lastVerification: VerificationResult | undefined;

    for (let attempt = 0; attempt <= this.config.maxRepairRetries; attempt++) {
      checkBudget();
      emit("GATE_CHECK", `Running Gate 0.5 + Gate 1 + Gate 2 (attempt ${attempt + 1})...`);
      lastVerification = await verifySandbox(sandbox, appSpec.routes, {
        allowDestructiveSql: params.allowDestructiveSql ?? state.confirmDestructive,
      });

      if (lastVerification.passed) {
        emit("GATE_CHECK", "All verification gates passed!");
        return;
      }

      if (attempt === this.config.maxRepairRetries) {
        throw new Error(
          `Max repair retries (${this.config.maxRepairRetries}) exhausted:\n${lastVerification.logs.slice(0, 600)}`,
        );
      }

      emit("REPAIR", `Compacting ${lastVerification.failedGate} failure via triage...`);
      const compacted = await compactVerificationError(
        this.router,
        attempt + 1,
        lastVerification,
      );

      const prevAttempt = state.attempts[state.attempts.length - 1];
      state.attempts.push(compacted);

      // Regression rollback only when same gate regresses in errorCount
      if (
        prevAttempt &&
        prevAttempt.failedGate === compacted.failedGate &&
        compacted.errorCount > prevAttempt.errorCount
      ) {
        const rollbackTo = state.checkpoints[state.checkpoints.length - 2] ?? state.checkpoints[0];
        emit(
          "REPAIR",
          `Regression detected (${compacted.errorCount} > ${prevAttempt.errorCount} errors). Rolling back to ${rollbackTo.slice(0, 7)}...`,
        );
        await sandbox.gitRollback(rollbackTo);
      }

      let repeatedHashHint = "";
      if (prevAttempt && compacted.errorHash === prevAttempt.errorHash) {
        emit(
          "REPAIR",
          "Identical error hash repeated; injecting alternative strategy + doc lookup hint.",
        );
        repeatedHashHint =
          "\nIMPORTANT: The previous repair attempt produced the EXACT SAME error. Read the full target file(s) and call listDocs before patching, and try a different fix strategy.";
      }

      const fixRes = await this.runToolLoop({
        role: "fixer",
        sandbox,
        deadlineMs: state.startedAt + this.config.maxWallTimeMs,
        messages: [
          {
            role: "system",
            content: `You are a Next.js 16 repair specialist. Fix ONLY the reported failure using applyPatch or writeFile. Never use pages/ or next/router.\n\n${params.agentsMd}\n\n${params.envManifest}`,
          },
          {
            role: "user",
            content: `Compacted Failure:\n${JSON.stringify(compacted, null, 2)}\n\nAppSpec Routes: ${appSpec.routes.join(", ")}${repeatedHashHint}`,
          },
        ],
        onTool: (name) => emit("REPAIR", `Repair tool: ${name}`),
      });
      state.totalTokens += fixRes.tokens;

      const repairCheckpoint = await sandbox.gitCheckpoint(`chk-repair-${attempt + 1}`);
      state.checkpoints.push(repairCheckpoint);
    }
  }

  private async runToolLoop(params: {
    role: "coder" | "fixer";
    sandbox: SandboxInstance;
    messages: ChatMessage[];
    deadlineMs: number;
    onTool?: (name: string) => void;
  }): Promise<{ tokens: number; hitToolCap: boolean }> {
    let tokens = 0;
    const history = [...params.messages];
    let hitToolCap = false;

    for (let step = 0; step < this.config.maxToolCallsPerPhase; step++) {
      if (Date.now() > params.deadlineMs) {
        throw new Error(`Wall-time budget exceeded (${this.config.maxWallTimeMs}ms)`);
      }

      const res = await this.router.chatCompletion({
        role: params.role,
        messages: history,
        tools: CODING_TOOLS,
      });
      tokens += res.usage?.totalTokens ?? 0;
      history.push(res.message);

      const calls = res.message.tool_calls;
      if (!calls || calls.length === 0) {
        return { tokens, hitToolCap: false };
      }

      for (const call of calls) {
        params.onTool?.(call.function.name);
        const output = await executeCodingTool(
          params.sandbox,
          call.function.name,
          call.function.arguments,
        );
        history.push({
          role: "tool",
          tool_call_id: call.id,
          content: output,
        });
      }

      if (step === this.config.maxToolCallsPerPhase - 1) {
        hitToolCap = true;
      }
    }

    return { tokens, hitToolCap };
  }
}
