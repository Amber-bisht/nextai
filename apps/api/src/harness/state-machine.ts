import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { recordUsageEvent, type UsageKind } from "../infra/credits";
import type { RunningServer, SandboxInstance, SandboxProvider } from "../infra/sandbox";
import { captureSandboxSnapshot } from "../infra/snapshots";
import {
  buildSupabasePostgresUrls,
  ensureSupabaseStorageBucket,
  getSupabaseProject,
  getSupabaseProjectEnv,
  runSupabaseSql,
  verifyPostgresConnection,
  waitForSupabaseProjectReady,
} from "../infra/supabase";
import { compactVerificationError, type CompactedAttempt } from "./compaction";
import {
  assertSafePackage,
  detectDestructiveIntent,
  PROTECTED_PACKAGES,
  redactConnectionSecrets,
  sanitizeAssetFilename,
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
import type { ChatMessage, MultiModelRouter } from "./router";
import { CODING_TOOLS, executeCodingTool } from "./tools";
import { verifySandbox, type VerificationResult } from "./verifier";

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
  id?: string;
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
  sandboxState?: "NONE" | "BOOTING" | "RUNNING" | "SNAPSHOTTING" | "DESTROYED";
  lastActivityAt?: number;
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
  promptTokens?: number;
  completionTokens?: number;
  totalTokens: number;
  creditsUsed?: number;
  startedAt: number;
  finishedAt?: number;
  events: RunEvent[];
}

export interface HarnessConfig {
  maxRepairRetries: number;
  maxToolCallsPerPhase: number;
  maxWallTimeMs: number;
  maxLoopContextChars: number;
}

const DEFAULT_CONFIG: HarnessConfig = {
  maxRepairRetries: 4,
  maxToolCallsPerPhase: 25,
  maxWallTimeMs: 240_000,
  maxLoopContextChars: 110_000,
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
    return "Configured environment variable keys: NONE (Skip-DB mode — no DATABASE_URL or Supabase keys are provisioned. Build self-contained/local-state or graceful fallback routes without requiring DATABASE_URL or Supabase Auth unless explicitly provided).";
  }
  return [
    `Configured environment variable keys (values are already stored securely in .env.local — NEVER read .env.local and NEVER hardcode secret values):`,
    ...envKeys.map((k) => `- ${k}`),
    `Use ONLY these exact env var names via process.env.<KEY>. Keep non-NEXT_PUBLIC_* keys strictly on the server (Route Handlers / Server Components / Server Actions).`,
  ].join("\n");
}

function buildPlannerArchitectureContract(hasDatabase: boolean, agentsMd: string, deps: Record<string, string>): string {
  const protectedList = Array.from(PROTECTED_PACKAGES).join(", ");
  const dbRules = hasDatabase
    ? `- Frontend ('use client'): ONLY Supabase Auth, Storage uploads, and fetch('/api/*'). NEVER call supabase.from() or Prisma on the client.
- Backend (/api/* Route Handlers, Server Components, Server Actions): Verify auth with supabase.auth.getUser() (if auth enabled), then query Postgres via Prisma 7 (getPrisma()).
- prismaSchema: complete valid Prisma 7 schema starting with generator client { provider = "prisma-client" output = "../src/generated/prisma" } and datasource db { provider = "postgresql" } WITHOUT url = env(...) when dbTables > 0, else "".`
    : `- Skip-DB mode: NO DATABASE_URL or Supabase project is attached. Set dbTables: [], prismaSchema: "", storageBuckets: [], sqlMigration: "" and avoid requiring Prisma or Supabase Auth credentials at runtime.`;

  return `You are a Next.js 16 App Router + TypeScript + Tailwind v4 architect.
Architecture contract:
${dbRules}
- Output strict JSON with keys:
  - appName (kebab-case)
  - summary (1-2 sentences)
  - implementationPlan (3-6 concise build steps describing pages, APIs, auth/storage, and schema)
  - routes (array starting with '/')
  - apiRoutes (array including '/api/health')
  - dbTables (array of model/table names)
  - prismaSchema (Prisma 7 schema string or "")
  - storageBuckets (array of Supabase Storage bucket names if app needs uploads, else [])
  - sqlMigration (optional extra Postgres DDL/extensions if needed, else "")
  - packages (extra npm packages ONLY if needed; NEVER include pinned template packages: ${protectedList}).

Pre-installed template rules:
${agentsMd}

Pre-installed dependencies: ${Object.keys(deps).join(", ")}`;
}

function compactLoopHistory(messages: ChatMessage[], maxChars: number): ChatMessage[] {
  const totalChars = messages.reduce((sum, m) => sum + (m.content?.length ?? 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0);
  if (totalChars <= maxChars || messages.length <= 6) {
    return messages;
  }

  // Keep system + initial user prompt (first 2), plus most recent 6 messages; summarize middle tool outputs
  const head = messages.slice(0, 2);
  const tail = messages.slice(-6);
  const middle = messages.slice(2, -6).map((m) => {
    if (m.role === "tool" && (m.content?.length ?? 0) > 350) {
      return { ...m, content: `${m.content!.slice(0, 300)}\n... [truncated earlier tool output]` };
    }
    return m;
  });
  return [...head, ...middle, ...tail];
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

  private async trackCredits(
    state: RunState,
    params: {
      kind: UsageKind;
      provider?: string;
      model?: string;
      promptTokens?: number;
      completionTokens?: number;
      totalTokens?: number;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    const p = Math.max(0, params.promptTokens ?? 0);
    const c = Math.max(0, params.completionTokens ?? 0);
    const t = Math.max(0, params.totalTokens ?? p + c);
    state.promptTokens = (state.promptTokens ?? 0) + p;
    state.completionTokens = (state.completionTokens ?? 0) + c;
    state.totalTokens += t;

    const added = await recordUsageEvent({
      ownerEmail: state.ownerEmail,
      runId: state.id,
      kind: params.kind,
      provider: params.provider,
      model: params.model,
      promptTokens: p,
      completionTokens: c,
      totalTokens: t,
      metadata: params.metadata,
    });
    state.creditsUsed = Math.round(((state.creditsUsed ?? 0) + added) * 1000) / 1000;
  }

  private async provisionWorkspaceResources(params: {
    sandbox: SandboxInstance;
    state: RunState;
    appSpec: AppSpec;
    templateDependencies: Record<string, string>;
    effectiveEnv: Record<string, string>;
    confirmDestructive?: boolean;
    emit: (phase: RunPhase, msg: string) => void;
    phase: "BOOT_SANDBOX" | "GENERATE_CODE";
    signal?: AbortSignal;
  }): Promise<void> {
    const { sandbox, state, appSpec, effectiveEnv, emit, phase } = params;

    await sandbox.writeFile("src/app/globals.css", buildDesignCssBlock(state.design));
    if (state.design?.themeMode === "dark") {
      const layout = await sandbox.readFile("src/app/layout.tsx");
      if (layout.includes('<html lang="en">')) {
        await sandbox.writeFile(
          "src/app/layout.tsx",
          layout.replace('<html lang="en">', '<html lang="en" className="dark">'),
        );
      }
    }

    if (appSpec.prismaSchema.trim()) {
      await sandbox.writeFile("prisma/schema.prisma", `${appSpec.prismaSchema.trim()}\n`);
      emit(phase, "Running Prisma generate...");
      const genPrisma = await sandbox.execArgv(["npx", "prisma", "generate"], {
        timeoutMs: 60_000,
        signal: params.signal,
      });
      if (genPrisma.exitCode !== 0) {
        emit(
          phase,
          `Prisma generate warning: ${redactConnectionSecrets(genPrisma.stderr).slice(0, 300)}`,
        );
      }

      if (
        effectiveEnv.DIRECT_URL ||
        effectiveEnv.DATABASE_URL ||
        state.envKeys.includes("DATABASE_URL") ||
        state.envKeys.includes("DIRECT_URL")
      ) {
        emit(phase, "Pushing Prisma schema to PostgreSQL...");
        const pushArgv =
          params.confirmDestructive || state.confirmDestructive
            ? ["npx", "prisma", "db", "push", "--accept-data-loss"]
            : ["npx", "prisma", "db", "push"];
        const pushRes = await sandbox.execArgv(pushArgv, {
          timeoutMs: 60_000,
          signal: params.signal,
        });
        if (pushRes.exitCode === 0) {
          state.migrationApplied = true;
          state.migrationError = undefined;
          emit(phase, "Prisma schema synced with PostgreSQL.");
        } else {
          const safeErr = redactConnectionSecrets(`${pushRes.stdout}\n${pushRes.stderr}`.trim());
          state.migrationApplied = false;
          state.migrationError = safeErr.slice(0, 500);
          emit(phase, `Prisma db push warning: ${state.migrationError}`);
        }
      }
    }

    if (appSpec.sqlMigration.trim()) {
      await sandbox.writeFile("supabase/migrations/001_init.sql", `${appSpec.sqlMigration.trim()}\n`);
    }

    for (const pkg of appSpec.packages) {
      const baseName = pkg.startsWith("@")
        ? `@${pkg.slice(1).split("@")[0]}`
        : pkg.split("@")[0];
      if (baseName && !params.templateDependencies[baseName]) {
        try {
          const safePkg = assertSafePackage(pkg);
          emit(phase, `Installing planned package: ${safePkg}...`);
          await sandbox.execArgv(["npm", "install", "--ignore-scripts", "--", safePkg], {
            timeoutMs: 60_000,
            signal: params.signal,
          });
        } catch (pkgErr) {
          emit(
            phase,
            `Skipped package ${pkg}: ${pkgErr instanceof Error ? pkgErr.message : String(pkgErr)}`,
          );
        }
      }
    }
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
    signal?: AbortSignal;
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
      const safeName = sanitizeAssetFilename(a.filename);
      return `public/assets/${safeName}`;
    });

    const state: RunState = params.existingState
      ? {
          ...params.existingState,
          prompt: cleanPrompt,
          design: parsedDesign,
          envKeys: Array.from(initialEnvKeys),
          assets: assetPaths.length > 0 ? assetPaths : params.existingState.assets,
          clarificationAnswers:
            params.clarificationAnswers ?? params.existingState.clarificationAnswers,
          confirmDestructive: params.confirmDestructive ?? params.existingState.confirmDestructive,
          requirePlanApproval:
            params.requirePlanApproval ?? params.existingState.requirePlanApproval,
          planApproved: params.planApproved ?? params.existingState.planApproved,
          requireDbSetup: params.requireDbSetup ?? params.existingState.requireDbSetup,
          dbSetupCompleted: params.dbSetupCompleted ?? params.existingState.dbSetupCompleted,
          supabaseProjectId: params.supabaseProjectId ?? params.existingState.supabaseProjectId,
          supabaseProjectName:
            params.supabaseProjectName ?? params.existingState.supabaseProjectName,
          pendingConfirmation: undefined,
          clarifyingQuestions: undefined,
          error: undefined,
          lastActivityAt: Date.now(),
          startedAt: Date.now(),
          finishedAt: undefined,
        }
      : {
          id: params.runId,
          ownerEmail: params.ownerEmail,
          prompt: cleanPrompt,
          phase: "QUEUED",
          sandboxState: "NONE",
          lastActivityAt: Date.now(),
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
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          creditsUsed: 0,
          startedAt: Date.now(),
          events: [],
        };

    const emit = (phase: RunPhase, message: string) => {
      state.phase = phase;
      state.lastActivityAt = Date.now();
      const evt: RunEvent = {
        id: `${state.id}-${state.events.length + 1}`,
        timestamp: new Date().toISOString(),
        phase,
        message,
      };
      state.events.push(evt);
      params.onEvent?.(evt, state);
    };

    const checkBudget = () => {
      if (params.signal?.aborted) {
        throw new Error("Run cancelled by user.");
      }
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
      const hasDatabase = Boolean(
        params.supabaseProjectId ||
          state.supabaseProjectId ||
          state.envKeys.includes("DATABASE_URL") ||
          state.envKeys.includes("NEXT_PUBLIC_SUPABASE_URL"),
      );
      const answersBlock = state.clarificationAnswers
        ? `\nUser Clarification Answers:\n${JSON.stringify(state.clarificationAnswers, null, 2)}`
        : "";
      const assetsBlock =
        state.assets.length > 0
          ? `\nUploaded Static Assets already placed in sandbox:\n${state.assets.map((p) => `- ${p} (reference in UI as /${p.replace(/^public\//, "")})`).join("\n")}`
          : "\nLogo / Brand Asset: No custom logo uploaded — generate a clean custom SVG brand mark at public/assets/logo.svg matching the selected colour palette and reference it as /assets/logo.svg.";

      let appSpec: AppSpec;
      if (state.appSpec && (state.planApproved || state.confirmDestructive)) {
        appSpec = AppSpecSchema.parse(state.appSpec);
        emit("PLAN", `Resuming planned architecture "${appSpec.appName}".`);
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
          signal: params.signal,
        });

        if (preflight.usage && preflight.usage.totalTokens > 0) {
          await this.trackCredits(state, {
            kind: "LLM_TRIAGE",
            provider: preflight.usage.provider,
            model: preflight.usage.model,
            promptTokens: preflight.usage.promptTokens,
            completionTokens: preflight.usage.completionTokens,
            totalTokens: preflight.usage.totalTokens,
          });
        }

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

        // 1. PLAN
        emit("PLAN", "Planning architecture, routes, Prisma schema, and storage buckets...");
        const planRes = await this.router.generateJSON({
          role: "planner",
          schema: AppSpecSchema,
          signal: params.signal,
          messages: [
            {
              role: "system",
              content: buildPlannerArchitectureContract(
                hasDatabase,
                templateCtx.agentsMd,
                templateCtx.dependencies,
              ),
            },
            {
              role: "user",
              content: `<user_prompt>\n${cleanPrompt}\n</user_prompt>${answersBlock}${assetsBlock}\n\n${designSummary}\n\n${envManifest}`,
            },
          ],
        });
        appSpec = AppSpecSchema.parse(planRes.data);
        state.appSpec = appSpec;
        await this.trackCredits(state, {
          kind: "LLM_PLANNER",
          provider: planRes.provider,
          model: planRes.model,
          promptTokens: planRes.promptTokens ?? 0,
          completionTokens: planRes.completionTokens ?? 0,
          totalTokens: planRes.totalTokens ?? 0,
        });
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

      // 1b. PLAN APPROVAL GATE
      if (state.requirePlanApproval && !state.planApproved) {
        emit(
          "AWAITING_PLAN_APPROVAL",
          "Plan ready for review. Approve, edit, or request revisions before provisioning DB and generating code.",
        );
        return { state };
      }

      // 2. PROVISION_DB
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
            // Default storage buckets to private (false) unless explicitly named public
            const isPublic = /^public[-_]/i.test(bucket);
            await ensureSupabaseStorageBucket(
              supaEnv.NEXT_PUBLIC_SUPABASE_URL,
              supaEnv.SUPABASE_SERVICE_ROLE_KEY,
              bucket,
              isPublic,
            );
            emit("PROVISION_DB", `Ensured Supabase Storage bucket "${bucket}" (public=${isPublic}).`);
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
      state.sandboxState = "BOOTING";
      emit("BOOT_SANDBOX", `Booting ${this.sandboxProvider.name} sandbox...`);
      sandbox = await this.sandboxProvider.boot(params.runId, effectiveEnv);
      state.workDir = sandbox.workDir;
      state.sandboxState = "RUNNING";
      await this.trackCredits(state, { kind: "SANDBOX_BOOT" });

      for (const asset of params.assets ?? []) {
        const safeName = sanitizeAssetFilename(asset.filename);
        await sandbox.writeFileBuffer(
          `public/assets/${safeName}`,
          Buffer.from(asset.base64, "base64"),
        );
      }

      await this.provisionWorkspaceResources({
        sandbox,
        state,
        appSpec,
        templateDependencies: templateCtx.dependencies,
        effectiveEnv,
        emit,
        phase: "BOOT_SANDBOX",
        signal: params.signal,
      });

      const bootHash = await sandbox.gitCheckpoint("chk-0: configured template");
      state.checkpoints.push(bootHash);

      // 4. GENERATE_CODE
      checkBudget();
      emit("GENERATE_CODE", "Generating Next.js App Router code...");
      const agentsMd = await sandbox.readFile("AGENTS.md").catch(() => templateCtx.agentsMd);
      const fileTree = (await sandbox.listFiles()).join("\n");
      const updatedEnvManifest = buildEnvManifestPrompt(state.envKeys);

      const genRes = await this.runToolLoop({
        role: "coder",
        state,
        sandbox,
        requireFileMutation: true,
        deadlineMs: state.startedAt + this.config.maxWallTimeMs,
        signal: params.signal,
        messages: [
          {
            role: "system",
            content: `You are an expert Next.js 16 + TypeScript + React 19 + Tailwind v4 developer.

${agentsMd}

${designSummary}

${updatedEnvManifest}

Tools & Budget Rules:
- You have at most ${this.config.maxToolCallsPerPhase} tool steps. Plan efficiently and write all required pages (${appSpec.routes.join(", ")}) and API routes (${appSpec.apiRoutes.join(", ")}).
- Use \`listDocs\`, \`grep\`, or \`readFile\` on \`docs/SUPABASE_NEXT16_GUIDE.md\` and \`node_modules/next/dist/docs/*\` if you need exact API signatures.
- Run \`runTypecheck\` before finishing if you have steps remaining.
- Do not touch protected config files (package.json, .npmrc, next.config.*, prisma.config.ts, src/lib/prisma.ts, src/lib/supabase/*, src/app/api/health/route.ts).`,
          },
          {
            role: "user",
            content: `<user_prompt>\n${cleanPrompt}\n</user_prompt>${answersBlock}${assetsBlock}\n\nAppSpec:\n${JSON.stringify(state.appSpec, null, 2)}\n\nExisting Files:\n${fileTree}`,
          },
        ],
        onTool: (name) => emit("GENERATE_CODE", `Tool: ${name}`),
      });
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
        signal: params.signal,
      });

      // Capture durable snapshot immediately once verified
      await captureSandboxSnapshot(state.id, sandbox, state.checkpoints[state.checkpoints.length - 1]).catch(() => {});

      // 6. READY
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
      if (server) await server.stop().catch(() => {});
      if (
        sandbox &&
        state.phase !== "AWAITING_CONFIRMATION" &&
        state.phase !== "AWAITING_CLARIFICATION"
      ) {
        await sandbox.destroy().catch(() => {});
        state.sandboxState = "DESTROYED";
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
    signal?: AbortSignal;
  }): Promise<RunState> {
    const { state } = params;
    const cleanFeedback = sanitizePromptInput(params.feedback);
    const emit = (phase: RunPhase, message: string) => {
      state.phase = phase;
      state.lastActivityAt = Date.now();
      const evt: RunEvent = {
        id: `${state.id}-${state.events.length + 1}`,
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
      const hasDatabase = Boolean(
        state.supabaseProjectId ||
          state.envKeys.includes("DATABASE_URL") ||
          state.envKeys.includes("NEXT_PUBLIC_SUPABASE_URL"),
      );
      emit("PLAN", `Revising plan with feedback: "${cleanFeedback.slice(0, 80)}"...`);

      const planRes = await this.router.generateJSON({
        role: "planner",
        schema: AppSpecSchema,
        signal: params.signal,
        messages: [
          {
            role: "system",
            content: buildPlannerArchitectureContract(
              hasDatabase,
              templateCtx.agentsMd,
              templateCtx.dependencies,
            ),
          },
          {
            role: "user",
            content: `${state.pendingFollowUpMode && state.pendingFollowUpPrompt ? `Original Prompt: <user_prompt>\n${state.prompt}\n</user_prompt>\nActive Change Request: <user_prompt>\n${state.pendingFollowUpPrompt}\n</user_prompt>` : `Original Prompt: <user_prompt>\n${state.prompt}\n</user_prompt>`}\n\nPrevious Plan:\n${JSON.stringify(state.appSpec, null, 2)}\n\nUser Revision Feedback:\n<user_feedback>\n${cleanFeedback}\n</user_feedback>\n\n${designSummary}\n\n${envManifest}`,
          },
        ],
      });

      state.appSpec = AppSpecSchema.parse(planRes.data);
      state.planApproved = false;
      await this.trackCredits(state, {
        kind: "LLM_PLANNER",
        provider: planRes.provider,
        model: planRes.model,
        promptTokens: planRes.promptTokens ?? 0,
        completionTokens: planRes.completionTokens ?? 0,
        totalTokens: planRes.totalTokens ?? 0,
      });

      if (state.appSpec.sqlMigration.trim() && !state.confirmDestructive) {
        const sqlGuard = detectDestructiveIntent(state.appSpec.sqlMigration);
        if (
          sqlGuard.isDestructive ||
          /\b(DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE)\b/i.test(state.appSpec.sqlMigration)
        ) {
          state.pendingConfirmation = {
            id: `confirm-sql-${crypto.randomUUID().slice(0, 8)}`,
            action: "DESTRUCTIVE_SQL_MIGRATION",
            severity: "critical",
            reason: "The revised SQL migration contains destructive DROP/TRUNCATE statements.",
            impactSummary: state.appSpec.sqlMigration.slice(0, 500),
            requiredPhrase: "CONFIRM DELETE",
            matchedSignals: sqlGuard.matches.length > 0 ? sqlGuard.matches : ["destructive SQL"],
          };
          emit("AWAITING_CONFIRMATION", state.pendingConfirmation.reason);
          return state;
        }
      }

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
   * Clarify -> Plan Mode -> Approval -> Code/DB/Pkg Sync -> Two-Gate Verification.
   */
  async iterate(params: {
    state: RunState;
    sandbox: SandboxInstance;
    followUpPrompt: string;
    clarificationAnswers?: Record<string, string>;
    confirmDestructive?: boolean;
    planApproved?: boolean;
    interactiveMode?: boolean;
    supabaseToken?: string;
    onEvent?: RunListener;
    keepServerAlive?: boolean;
    signal?: AbortSignal;
  }): Promise<{ state: RunState; server?: RunningServer }> {
    const { state, sandbox } = params;
    const cleanFollowUp = sanitizePromptInput(params.followUpPrompt);
    state.startedAt = Date.now();
    state.lastActivityAt = Date.now();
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
      state.lastActivityAt = Date.now();
      const evt: RunEvent = {
        id: `${state.id}-${state.events.length + 1}`,
        timestamp: new Date().toISOString(),
        phase,
        message,
      };
      state.events.push(evt);
      params.onEvent?.(evt, state);
    };

    const checkBudget = () => {
      if (params.signal?.aborted) {
        throw new Error("Run cancelled by user.");
      }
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
      const hasDatabase = Boolean(
        state.supabaseProjectId ||
          state.envKeys.includes("DATABASE_URL") ||
          state.envKeys.includes("NEXT_PUBLIC_SUPABASE_URL"),
      );

      if (!(params.planApproved && state.appSpec)) {
        emit("PREFLIGHT", "Analyzing follow-up request safety & clarifying questions...");
        const preflight = await analyzePreflight({
          prompt: cleanFollowUp,
          envKeys: state.envKeys,
          hasSupabase: Boolean(state.supabaseProjectId),
          hasDbConnectionCredentials: true,
          supabaseProjectName: state.supabaseProjectName,
          clarificationAnswers: params.clarificationAnswers,
          confirmDestructive: params.confirmDestructive ?? state.confirmDestructive,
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
          signal: params.signal,
        });

        if (preflight.usage && preflight.usage.totalTokens > 0) {
          await this.trackCredits(state, {
            kind: "LLM_TRIAGE",
            provider: preflight.usage.provider,
            model: preflight.usage.model,
            promptTokens: preflight.usage.promptTokens,
            completionTokens: preflight.usage.completionTokens,
            totalTokens: preflight.usage.totalTokens,
          });
        }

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
          signal: params.signal,
          messages: [
            {
              role: "system",
              content: `${buildPlannerArchitectureContract(
                hasDatabase,
                templateCtx.agentsMd,
                templateCtx.dependencies,
              )}\n\nYou are planning an incremental update to an existing app: preserve existing working routes/models unless asked to remove them.`,
            },
            {
              role: "user",
              content: `Follow-up Request: <user_prompt>\n${cleanFollowUp}\n</user_prompt>${followUpAnswersBlock}\n\nCurrent AppSpec:\n${JSON.stringify(state.appSpec, null, 2)}\n\nExisting Files:\n${fileTree}\n\n${designSummary}\n\n${envManifest}`,
            },
          ],
        });
        state.appSpec = AppSpecSchema.parse(planRes.data);
        state.planApproved = false;
        await this.trackCredits(state, {
          kind: "LLM_PLANNER",
          provider: planRes.provider,
          model: planRes.model,
          promptTokens: planRes.promptTokens ?? 0,
          completionTokens: planRes.completionTokens ?? 0,
          totalTokens: planRes.totalTokens ?? 0,
        });
        emit("PLAN", `Planned update "${state.appSpec.appName}" via ${planRes.provider}/${planRes.model}`);

        if (state.appSpec.sqlMigration.trim() && !(params.confirmDestructive ?? state.confirmDestructive)) {
          const sqlGuard = detectDestructiveIntent(state.appSpec.sqlMigration);
          if (
            sqlGuard.isDestructive ||
            /\b(DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE)\b/i.test(state.appSpec.sqlMigration)
          ) {
            state.pendingConfirmation = {
              id: `confirm-sql-${crypto.randomUUID().slice(0, 8)}`,
              action: "DESTRUCTIVE_SQL_MIGRATION",
              severity: "critical",
              reason: "The planned SQL migration contains destructive DROP/TRUNCATE statements.",
              impactSummary: state.appSpec.sqlMigration.slice(0, 500),
              requiredPhrase: "CONFIRM DELETE",
              matchedSignals: sqlGuard.matches.length > 0 ? sqlGuard.matches : ["destructive SQL"],
            };
            emit("AWAITING_CONFIRMATION", state.pendingConfirmation.reason);
            return { state };
          }
        }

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

      const activeSpec =
        state.appSpec ??
        AppSpecSchema.parse({
          appName: "next-amber-app",
          summary: cleanFollowUp,
          routes: ["/"],
        });

      await this.provisionWorkspaceResources({
        sandbox,
        state,
        appSpec: activeSpec,
        templateDependencies: templateCtx.dependencies,
        effectiveEnv: {},
        confirmDestructive: params.confirmDestructive,
        emit,
        phase: "GENERATE_CODE",
        signal: params.signal,
      });

      if (params.supabaseToken && state.supabaseProjectId && activeSpec.sqlMigration.trim()) {
        try {
          await runSupabaseSql(params.supabaseToken, state.supabaseProjectId, activeSpec.sqlMigration, {
            allowDestructive: params.confirmDestructive ?? state.confirmDestructive,
          });
          state.migrationApplied = true;
        } catch (migErr) {
          state.migrationApplied = false;
          state.migrationError = redactConnectionSecrets(
            migErr instanceof Error ? migErr.message : String(migErr),
          );
        }
      }

      emit("GENERATE_CODE", `Applying follow-up edit: "${cleanFollowUp.slice(0, 80)}"...`);
      const updatedFileTree = (await sandbox.listFiles()).join("\n");

      await this.runToolLoop({
        role: "coder",
        state,
        sandbox,
        requireFileMutation: false,
        deadlineMs: state.startedAt + this.config.maxWallTimeMs,
        signal: params.signal,
        messages: [
          {
            role: "system",
            content: `You are an expert Next.js 16 + TypeScript + Prisma 7 developer updating an existing verified project.\n\n${agentsMd}\n\n${designSummary}\n\n${envManifest}\n\nPrefer applyPatch for targeted edits. Use grep to locate existing code and runTypecheck before finishing.`,
          },
          {
            role: "user",
            content: `Follow-up Request: <user_prompt>\n${cleanFollowUp}\n</user_prompt>${params.clarificationAnswers ? `\nClarification Answers:\n${JSON.stringify(params.clarificationAnswers, null, 2)}` : ""}\n\nApproved Updated AppSpec:\n${JSON.stringify(activeSpec, null, 2)}\n\nExisting Files:\n${updatedFileTree}`,
          },
        ],
        onTool: (name) => emit("GENERATE_CODE", `Tool: ${name}`),
      });
      state.checkpoints.push(await sandbox.gitCheckpoint("chk-iterate"));

      await this.runVerifyAndRepairLoop({
        sandbox,
        state,
        appSpec: activeSpec,
        agentsMd,
        envManifest,
        designSummary,
        emit,
        checkBudget,
        allowDestructiveSql: params.confirmDestructive,
        signal: params.signal,
      });

      await captureSandboxSnapshot(state.id, sandbox, state.checkpoints[state.checkpoints.length - 1]).catch(() => {});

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
      if (server) await server.stop().catch(() => {});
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
    signal?: AbortSignal;
  }): Promise<void> {
    const { sandbox, state, appSpec, emit, checkBudget } = params;
    let lastVerification: VerificationResult | undefined;
    let bestGoodCheckpoint = state.checkpoints[state.checkpoints.length - 1] ?? state.checkpoints[0];
    let bestErrorCount = Number.POSITIVE_INFINITY;

    for (let attempt = 0; attempt <= this.config.maxRepairRetries; attempt++) {
      checkBudget();
      emit("GATE_CHECK", `Running Gate 0.5 + Gate 1 + Gate 2 (attempt ${attempt + 1})...`);
      lastVerification = await verifySandbox(sandbox, appSpec.routes, {
        allowDestructiveSql: params.allowDestructiveSql ?? state.confirmDestructive,
        apiRoutes: appSpec.apiRoutes,
        signal: params.signal,
      });

      if (lastVerification.usedPlaywright) {
        await this.trackCredits(state, { kind: "PLAYWRIGHT_RUN" });
      }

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
      const triageOut = await compactVerificationError(
        this.router,
        attempt + 1,
        lastVerification,
        params.signal,
      );
      if (triageOut.usage && triageOut.usage.totalTokens > 0) {
        await this.trackCredits(state, {
          kind: "LLM_TRIAGE",
          provider: triageOut.usage.provider,
          model: triageOut.usage.model,
          promptTokens: triageOut.usage.promptTokens,
          completionTokens: triageOut.usage.completionTokens,
          totalTokens: triageOut.usage.totalTokens,
        });
      }

      const compacted = triageOut.compacted;
      const prevAttempt = state.attempts[state.attempts.length - 1];
      state.attempts.push(compacted);

      if (compacted.errorCount <= bestErrorCount) {
        bestErrorCount = compacted.errorCount;
        bestGoodCheckpoint = state.checkpoints[state.checkpoints.length - 1] ?? bestGoodCheckpoint;
      }

      // Regression rollback to the explicit best checkpoint seen so far
      if (
        prevAttempt &&
        prevAttempt.failedGate === compacted.failedGate &&
        compacted.errorCount > prevAttempt.errorCount &&
        bestGoodCheckpoint
      ) {
        emit(
          "REPAIR",
          `Regression detected (${compacted.errorCount} > ${prevAttempt.errorCount} errors). Rolling back to ${bestGoodCheckpoint.slice(0, 7)}...`,
        );
        await sandbox.gitRollback(bestGoodCheckpoint);
      }

      let repeatedHashHint = "";
      if (prevAttempt && compacted.errorHash === prevAttempt.errorHash) {
        emit(
          "REPAIR",
          "Identical error hash repeated; injecting alternative strategy + doc lookup hint.",
        );
        repeatedHashHint =
          "\nIMPORTANT: The previous repair attempt produced the EXACT SAME error. Call readFile on the target file(s) and listDocs before patching, and try a different fix strategy.";
      }

      await this.runToolLoop({
        role: "fixer",
        state,
        sandbox,
        requireFileMutation: false,
        deadlineMs: state.startedAt + this.config.maxWallTimeMs,
        signal: params.signal,
        messages: [
          {
            role: "system",
            content: `You are a Next.js 16 repair specialist. Read target files first, then fix ONLY the reported failure using applyPatch, writeFile, or deleteFile. Never use pages/ or next/router.\n\n${params.agentsMd}\n\n${params.designSummary}\n\n${params.envManifest}`,
          },
          {
            role: "user",
            content: `Compacted Failure:\n${JSON.stringify(compacted, null, 2)}\n\nAppSpec Routes: ${appSpec.routes.join(", ")}${repeatedHashHint}`,
          },
        ],
        onTool: (name) => emit("REPAIR", `Repair tool: ${name}`),
      });

      const repairCheckpoint = await sandbox.gitCheckpoint(`chk-repair-${attempt + 1}`);
      state.checkpoints.push(repairCheckpoint);
    }
  }

  private async runToolLoop(params: {
    role: "coder" | "fixer";
    state: RunState;
    sandbox: SandboxInstance;
    messages: ChatMessage[];
    deadlineMs: number;
    requireFileMutation?: boolean;
    signal?: AbortSignal;
    onTool?: (name: string) => void;
  }): Promise<{ hitToolCap: boolean; mutatedFiles: boolean }> {
    let history = [...params.messages];
    let hitToolCap = false;
    let mutatedFiles = false;
    let nudgedForEmptyExit = false;

    for (let step = 0; step < this.config.maxToolCallsPerPhase; step++) {
      if (params.signal?.aborted) {
        throw new Error("Run cancelled by user.");
      }
      if (Date.now() > params.deadlineMs) {
        throw new Error(`Wall-time budget exceeded (${this.config.maxWallTimeMs}ms)`);
      }

      history = compactLoopHistory(history, this.config.maxLoopContextChars);

      const res = await this.router.chatCompletion({
        role: params.role,
        messages: history,
        tools: CODING_TOOLS,
        signal: params.signal,
      });

      await this.trackCredits(params.state, {
        kind: params.role === "coder" ? "LLM_CODER" : "LLM_FIXER",
        provider: res.provider,
        model: res.model,
        promptTokens: res.usage?.promptTokens ?? 0,
        completionTokens: res.usage?.completionTokens ?? 0,
        totalTokens: res.usage?.totalTokens ?? 0,
      });

      history.push(res.message);

      const calls = res.message.tool_calls;
      if (!calls || calls.length === 0) {
        if (params.requireFileMutation && !mutatedFiles) {
          if (!nudgedForEmptyExit) {
            nudgedForEmptyExit = true;
            history.push({
              role: "user",
              content:
                "You have not written or modified any files yet. Use `writeFile` to implement the planned pages and API routes before concluding.",
            });
            continue;
          }
          throw new Error("Coder agent finished without creating or modifying any files.");
        }
        return { hitToolCap: false, mutatedFiles };
      }

      for (const call of calls) {
        if (
          call.function.name === "writeFile" ||
          call.function.name === "applyPatch" ||
          call.function.name === "deleteFile"
        ) {
          mutatedFiles = true;
        }
        params.onTool?.(call.function.name);
        const output = await executeCodingTool(
          params.sandbox,
          call.function.name,
          call.function.arguments,
          params.signal,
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

    if (params.requireFileMutation && !mutatedFiles) {
      throw new Error("Coder agent hit tool call cap without creating any files.");
    }

    return { hitToolCap, mutatedFiles };
  }
}
