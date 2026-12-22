import { newSpanId, newTraceId, type TraceSpanStatus } from "../infra/observability";
import type { RunningServer, SandboxInstance, SandboxProvider } from "../infra/sandbox";
import { captureSandboxSnapshot } from "../infra/snapshots";
import {
  buildSupabasePostgresUrls,
  configureSupabaseGoogleOAuth,
  ensureSupabaseStorageBucket,
  fetchSupabaseAuthProviders,
  getSupabaseProject,
  getSupabaseProjectEnv,
  runSupabaseSql,
  verifyPostgresConnection,
  waitForSupabaseProjectReady,
} from "../infra/supabase";
import {
  buildCodebaseContext,
  diffPrismaModels,
  readSandboxFiles,
  toModelFileList,
} from "./codebase-context";
import { classifyFollowUp, type FollowUpIntent } from "./followup-triage";
import {
  analyzeSqlSafety,
  detectDestructiveIntent,
  detectUiPolicyFromContext,
  normalizePrismaSchema,
  redactConnectionSecrets,
  sanitizeAssetFilename,
  sanitizeEnvVars,
  sanitizePromptInput,
  type UiGuardPolicy,
} from "./guardrails";
import {
  analyzePreflight,
  DesignPreferencesSchema,
  type DesignPreferences,
  type PendingConfirmation,
  type PreflightOutcome,
} from "./preflight";
import {
  buildAppRuntimeEnvManifest,
  buildAskSystemPrompt,
  buildAssetsPromptBlock,
  buildCoderSystemPrompt,
  buildDesignCssBlock,
  buildDesignPromptSummary,
  buildPlannerArchitectureContract,
  formatConversationMemoryBlock,
  loadTemplateContext,
  PLANNER_FOLLOW_UP_RULES,
} from "./prompts";
import { runVerifyAndRepairLoop } from "./repair-loop";
import type { ChatMessage, MultiModelRouter } from "./router";
import {
  appendConversationTurn,
  appendRunEvent,
  applyGoogleOAuthEnvSpecs,
  AppSpecSchema,
  formatSupabaseAuthCallbackUrl,
  getUnconfiguredRequiredEnvSpecs,
  resolveHarnessConfig,
  stripPlatformOnlyProvisioningSecrets,
  SUPABASE_GOOGLE_CLIENT_ID_KEY,
  SUPABASE_GOOGLE_CLIENT_SECRET_KEY,
  type AppSpec,
  type HarnessConfig,
  type HarnessConfigInput,
  type RunEvent,
  type RunPhase,
  type RunState,
  type StreamChunkEvent,
  type TurnMode,
  type UploadedAsset,
} from "./run-types";
import { RunTelemetry, type StreamCallback } from "./telemetry";
import { READ_ONLY_TOOLS, runToolLoop } from "./tool-loop";
import {
  buildTurnSummary,
  designHash,
  destructiveSqlAllowed,
  diffPaths,
  finalizeSpec,
  lastAppliedDesignHash,
  mergeAppSpec,
  needsFeatureProvisioning,
  packageBaseName,
  planMigrationFile,
  promptRequestsModelRemoval,
  readSandboxDependencies,
  touchesRuntimeSurface,
} from "./turn-helpers";
import {
  installValidatedPackage,
  syncUploadedAssetsToSandboxAndStorage,
  type ToolExecutionContext,
} from "./tools";
import { PRISMA_MARKER_PATH, verifySandbox } from "./verifier";

export {
  appendConversationTurn,
  appendRunEvent,
  AppSpecSchema,
  DEFAULT_CONFIG,
  DEFAULT_PHASE_BUDGETS,
  EnvVarSpecSchema,
  EnvVarValueTypeSchema,
  getUnconfiguredRequiredEnvSpecs,
  MAX_RUN_EVENTS,
  nextTurnId,
  normalizePlannedEnvSpecs,
  resolveHarnessConfig,
} from "./run-types";
export type {
  AppSpec,
  ConversationTurn,
  HarnessConfig,
  HarnessConfigInput,
  PhaseBudgets,
  PlannedEnvVarSpec,
  RunEvent,
  RunPhase,
  RunState,
  StreamChunkEvent,
  TurnMode,
  UploadedAsset,
} from "./run-types";
export { compactLoopHistory } from "./tool-loop";

function buildToolContext(
  env: Record<string, string>,
  spec?: AppSpec,
  assets?: string[],
): ToolExecutionContext {
  const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return {
    ...(url && serviceRoleKey ? { supabase: { url, serviceRoleKey } } : {}),
    defaultBucket: spec?.storageBuckets?.[0] || "app-assets",
    uploadedAssetPaths: new Set((assets ?? []).filter((p) => p.startsWith("public/assets/"))),
  };
}
export { mergeAppSpec } from "./turn-helpers";
export { formatConversationMemoryBlock };

export type RunListener = (event: RunEvent, state: RunState) => void;

/** S10 / MD6: statement-level analysis; anything destructive or outside the allowlist needs the typed phrase. */
export function buildDestructiveSqlConfirmation(
  sqlMigration: string,
  reason: string,
): PendingConfirmation | null {
  if (!sqlMigration.trim()) return null;
  const report = analyzeSqlSafety(sqlMigration);
  if (!report.destructive && report.disallowed.length === 0) return null;
  return {
    id: `confirm-sql-${crypto.randomUUID().slice(0, 8)}`,
    action: "DESTRUCTIVE_SQL_MIGRATION",
    severity: report.destructive ? "critical" : "high",
    reason: report.reasons.length > 0 ? `${reason} (${report.reasons.join("; ")})` : reason,
    impactSummary: sqlMigration.slice(0, 500),
    requiredPhrase: "CONFIRM DELETE",
    matchedSignals: report.reasons.length > 0 ? report.reasons : ["destructive SQL"],
  };
}

function buildModelRemovalConfirmation(removed: string[]): PendingConfirmation {
  return {
    id: `confirm-models-${crypto.randomUUID().slice(0, 8)}`,
    action: "PRISMA_MODEL_REMOVAL",
    severity: "critical",
    reason: `The plan removes Prisma model(s) ${removed.join(", ")} that you did not ask to remove. Pushing it would drop those tables and their data.`,
    impactSummary: `Models missing from the planned schema: ${removed.join(", ")}`,
    requiredPhrase: "CONFIRM DELETE",
    matchedSignals: removed.map((m) => `model ${m} removed`),
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sha256(text: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(text);
  return hasher.digest("hex");
}

function lastCheckpoint(state: RunState): string | undefined {
  return state.checkpoints[state.checkpoints.length - 1];
}

function roundCredits(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function formatClarificationAnswersForPrompt(answers?: Record<string, string>): string {
  if (!answers) return "";
  // site_design and site_logo are already translated into designSummary and assetsBlock;
  // passing raw strings like "light theme, midnight-amber palette" causes the coder to leak them into UI copy.
  const filtered: Record<string, string> = {};
  for (const [k, v] of Object.entries(answers)) {
    if (k === "site_design" || k === "site_logo") continue;
    filtered[k] = v;
  }
  if (Object.keys(filtered).length === 0) return "";
  return `\nUser Clarification Answers:\n${JSON.stringify(filtered, null, 2)}`;
}

const DEFAULT_SPEC_ROUTES = ["/"];

interface PhaseTracker {
  emit: (phase: RunPhase, message: string) => void;
  flushAll: (status?: TraceSpanStatus, error?: string) => Promise<void>;
  spanId: () => string;
}

/** Everything one follow-up turn shares between the ask / edit / feature paths. */
interface FollowUpTurn {
  state: RunState;
  sandbox: SandboxInstance;
  prompt: string;
  tracker: PhaseTracker;
  hardDeadlineMs: number;
  checkBudget: () => void;
  baseCheckpoint?: string;
  creditsAtStart: number;
  interactiveMode?: boolean;
  keepServerAlive?: boolean;
  signal?: AbortSignal;
  onStreamChunk?: StreamCallback;
  supabaseToken?: string;
  runtimeEnv?: Record<string, string>;
  beginMutation: () => Promise<void>;
  /** Set once a build may have touched `.next` (gates ran). */
  markBuild: () => void;
  markSchemaChanged: () => void;
  memoryBlock: string;
  codebaseContext: () => Promise<string>;
}

export class HarnessRunner {
  private readonly config: HarnessConfig;
  private readonly telemetry = new RunTelemetry();

  constructor(
    private readonly router: MultiModelRouter,
    private readonly sandboxProvider: SandboxProvider,
    config?: HarnessConfigInput,
  ) {
    this.config = resolveHarnessConfig(config);
  }

  private createPhaseTracker(
    state: RunState,
    prefix: "phase" | "iterate",
    onEvent?: RunListener,
  ): PhaseTracker {
    let spanId = newSpanId();
    let spanStartedAt = Date.now();
    let activePhase: RunPhase | null = null;

    const flushPhaseSpan = (status: TraceSpanStatus = "OK", error?: string): void => {
      if (!activePhase) return;
      const flushedPhase = activePhase;
      activePhase = null;
      this.telemetry.recordSpan(state, {
        spanId,
        kind: "PHASE",
        name: `${prefix}:${flushedPhase}`,
        phase: flushedPhase,
        status,
        durationMs: Date.now() - spanStartedAt,
        startedAtMs: spanStartedAt,
        error,
      });
    };

    const emit = (phase: RunPhase, message: string) => {
      if (phase !== activePhase && phase !== "READY" && phase !== "FAILED") {
        flushPhaseSpan("OK");
        spanId = newSpanId();
        spanStartedAt = Date.now();
        activePhase = phase;
      }
      const evt = appendRunEvent(state, phase, message);
      try {
        onEvent?.(evt, state);
      } catch {
        // A listener error must never break the run.
      }
    };

    return {
      emit,
      flushAll: async (status: TraceSpanStatus = "OK", error?: string) => flushPhaseSpan(status, error),
      spanId: () => spanId,
    };
  }

  private budgetChecker(signal: AbortSignal | undefined, hardDeadlineMs: number): () => void {
    return () => {
      if (signal?.aborted) throw new Error("Run cancelled by user.");
      if (Date.now() > hardDeadlineMs) {
        throw new Error(`Wall-time budget exceeded (${this.config.maxWallTimeMs}ms)`);
      }
    };
  }

  private planDeadline(hardDeadlineMs: number): number {
    return Math.min(Date.now() + this.config.phaseBudgetsMs.planMs, hardDeadlineMs);
  }

  private recordPreflight(
    state: RunState,
    preflight: PreflightOutcome,
    name: string,
    startedAtMs: number,
    parentSpanId?: string,
  ): void {
    this.telemetry.recordExternalLlmCall(state, {
      name,
      phase: "PREFLIGHT",
      parentSpanId,
      kind: "LLM_TRIAGE",
      role: "triage",
      startedAtMs,
      usage: preflight.usage,
      telemetry: preflight.telemetry,
    });
  }

  private async runPlanner(params: {
    state: RunState;
    spanName: string;
    parentSpanId?: string;
    messages: ChatMessage[];
    hardDeadlineMs: number;
    signal?: AbortSignal;
    onStreamChunk?: StreamCallback;
  }): Promise<{ appSpec: AppSpec; provider: string; model: string }> {
    const res = await this.telemetry.generateJson({
      router: this.router,
      state: params.state,
      role: "planner",
      kind: "LLM_PLANNER",
      phase: "PLAN",
      spanName: params.spanName,
      parentSpanId: params.parentSpanId,
      schema: AppSpecSchema,
      messages: params.messages,
      deadlineMs: this.planDeadline(params.hardDeadlineMs),
      signal: params.signal,
      onStreamChunk: params.onStreamChunk,
    });
    return { appSpec: AppSpecSchema.parse(res.data), provider: res.provider, model: res.model };
  }

  /**
   * Writes design CSS, the Prisma schema (generate + push only when it changed), the
   * turn's SQL migration file, and installs planned packages that the sandbox's own
   * package.json does not have yet.
   */
  private async provisionWorkspace(params: {
    sandbox: SandboxInstance;
    state: RunState;
    appSpec: AppSpec;
    effectiveEnv: Record<string, string>;
    emit: (phase: RunPhase, msg: string) => void;
    phase: "BOOT_SANDBOX" | "GENERATE_CODE";
    writeDesign: boolean;
    migrationSlug: string;
    signal?: AbortSignal;
  }): Promise<{
    failedPackages: string[];
    schemaChanged: boolean;
    migration?: { path: string; sql: string; duplicate: boolean };
  }> {
    const { sandbox, state, appSpec, effectiveEnv, emit, phase } = params;
    const failedPackages: string[] = [];

    if (params.writeDesign) {
      await sandbox.writeFile("src/app/globals.css", buildDesignCssBlock(state.design));
      if (state.design?.themeMode === "dark") {
        const layout = await sandbox.readFile("src/app/layout.tsx").catch(() => "");
        if (layout.includes('<html lang="en">')) {
          await sandbox.writeFile(
            "src/app/layout.tsx",
            layout.replace('<html lang="en">', '<html lang="en" className="dark">'),
          );
        }
      }
    }

    let schemaChanged = false;
    const plannedSchema = normalizePrismaSchema(appSpec.prismaSchema).trim();
    if (plannedSchema) {
      const currentSchema = (await sandbox.readFile("prisma/schema.prisma").catch(() => "")).trim();
      schemaChanged = currentSchema !== plannedSchema;
      if (schemaChanged) {
        const content = `${plannedSchema}\n`;
        await sandbox.writeFile("prisma/schema.prisma", content);
        emit(phase, "Running Prisma generate...");
        const gen = await sandbox.execArgv(["npx", "prisma", "generate"], {
          timeoutMs: 60_000,
          signal: params.signal,
        });
        if (gen.exitCode !== 0) {
          emit(phase, `Prisma generate warning: ${redactConnectionSecrets(gen.stderr).slice(0, 300)}`);
        } else {
          // Lets Gate 1 skip a second generate for the same schema.
          await sandbox.writeFile(PRISMA_MARKER_PATH, sha256(content)).catch(() => undefined);
        }
      }

      const hasDb =
        Boolean(effectiveEnv.DIRECT_URL || effectiveEnv.DATABASE_URL) ||
        state.envKeys.includes("DATABASE_URL") ||
        state.envKeys.includes("DIRECT_URL");
      if (hasDb && (schemaChanged || state.migrationApplied === false)) {
        emit(phase, "Pushing Prisma schema to PostgreSQL...");
        // Data-loss pushes only inside a turn whose destructive action the user confirmed.
        const pushArgv = state.confirmDestructive
          ? ["npx", "prisma", "db", "push", "--accept-data-loss"]
          : ["npx", "prisma", "db", "push"];
        const pushRes = await sandbox.execArgv(pushArgv, { timeoutMs: 60_000, signal: params.signal });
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

    let migration: { path: string; sql: string; duplicate: boolean } | undefined;
    const sql = appSpec.sqlMigration.trim();
    if (sql) {
      const planned = await planMigrationFile(sandbox, sql, params.migrationSlug);
      migration = { ...planned, sql };
      if (!planned.duplicate) {
        await sandbox.writeFile(planned.path, `${sql}\n`);
      } else {
        emit(phase, `SQL migration already present in ${planned.path}; not applying it again.`);
      }
    }

    const installed = await readSandboxDependencies(sandbox);
    for (const pkg of appSpec.packages) {
      const baseName = packageBaseName(pkg);
      if (!baseName || installed.has(baseName)) continue;
      const pkgStart = Date.now();
      try {
        emit(phase, `Installing planned package: ${pkg}...`);
        const outcome = await installValidatedPackage(sandbox, pkg, params.signal);
        this.telemetry.recordSpan(state, {
          kind: "TOOL_CALL",
          name: `installPackage:${outcome.packageName}`,
          phase,
          status: outcome.ok ? "OK" : "ERROR",
          durationMs: Date.now() - pkgStart,
          startedAtMs: pkgStart,
          error: outcome.ok ? undefined : outcome.message.slice(0, 300),
          attributes: { usedLegacyPeerDeps: outcome.usedLegacyPeerDeps },
        });
        if (!outcome.ok) {
          failedPackages.push(`${pkg}: ${outcome.message}`);
          emit(phase, `Package install failed (${pkg}): ${outcome.message.slice(0, 220)}`);
        } else {
          installed.add(baseName);
          if (outcome.usedLegacyPeerDeps) emit(phase, outcome.message);
        }
      } catch (pkgErr) {
        const msg = errorText(pkgErr);
        failedPackages.push(`${pkg}: ${msg}`);
        this.telemetry.recordSpan(state, {
          kind: "TOOL_CALL",
          name: `installPackage:${pkg}`,
          phase,
          status: "ERROR",
          durationMs: Date.now() - pkgStart,
          startedAtMs: pkgStart,
          error: msg.slice(0, 300),
        });
        emit(phase, `Skipped package ${pkg}: ${msg}`);
      }
    }

    return { failedPackages, schemaChanged, migration };
  }

  private async snapshot(state: RunState, sandbox: SandboxInstance, checkpoint?: string): Promise<boolean> {
    try {
      await captureSandboxSnapshot(state.id, sandbox, checkpoint);
      return true;
    } catch {
      return false;
    }
  }

  private async resolveGoogleOAuthUiPolicy(
    uiPolicy: UiGuardPolicy,
    env: Record<string, string>,
    sandbox?: SandboxInstance,
    explicitEnabled?: boolean,
  ): Promise<UiGuardPolicy> {
    if (explicitEnabled !== undefined) {
      return { ...uiPolicy, googleOAuthEnabled: explicitEnabled };
    }
    let supabaseUrl: string | undefined = env.NEXT_PUBLIC_SUPABASE_URL;
    let anonKey: string | undefined = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if ((!supabaseUrl || !anonKey) && sandbox) {
      const envLocal = await sandbox.readFile(".env.local").catch(() => "");
      if (envLocal) {
        supabaseUrl ||= /^NEXT_PUBLIC_SUPABASE_URL=["']?([^"'\r\n]+)["']?/m.exec(envLocal)?.[1];
        anonKey ||= /^NEXT_PUBLIC_SUPABASE_ANON_KEY=["']?([^"'\r\n]+)["']?/m.exec(envLocal)?.[1];
      }
    }
    const providers = await fetchSupabaseAuthProviders(supabaseUrl, anonKey);
    return providers ? { ...uiPolicy, googleOAuthEnabled: providers.google } : uiPolicy;
  }

  /** PROVISION_DB: Supabase env, pooler URLs, connection check, auth providers, buckets and initial SQL. */
  private async provisionSupabase(p: {
    state: RunState;
    appSpec: AppSpec;
    token: string;
    projectRef: string;
    supabaseProjectName?: string;
    dbPassword?: string;
    baseEnv: Record<string, string>;
    interactiveMode?: boolean;
    emit: (phase: RunPhase, msg: string) => void;
  }): Promise<
    | { paused: true }
    | { paused: false; effectiveEnv: Record<string, string>; googleOAuthEnabled?: boolean }
  > {
    const { state, appSpec, token, projectRef, dbPassword, emit } = p;
    const googleClientId = p.baseEnv[SUPABASE_GOOGLE_CLIENT_ID_KEY]?.trim() ?? "";
    const googleClientSecret = p.baseEnv[SUPABASE_GOOGLE_CLIENT_SECRET_KEY]?.trim() ?? "";
    let effectiveEnv: Record<string, string> = stripPlatformOnlyProvisioningSecrets(p.baseEnv);
    const provisionDeadline = Date.now() + this.config.phaseBudgetsMs.provisionMs;
    emit("PROVISION_DB", `Checking Supabase project ${projectRef}...`);
    const proj = await getSupabaseProject(token, projectRef);
    if (proj.status !== "ACTIVE_HEALTHY") {
      emit("PROVISION_DB", `Waiting for Supabase project (${proj.status}) to become ready...`);
      await waitForSupabaseProjectReady(token, projectRef);
    }
    const supaEnv = await getSupabaseProjectEnv(token, projectRef);
    effectiveEnv = { ...effectiveEnv, ...supaEnv };
    for (const k of Object.keys(supaEnv)) {
      if (!state.envKeys.includes(k)) state.envKeys.push(k);
    }

    if (dbPassword && (!effectiveEnv.DATABASE_URL || !effectiveEnv.DIRECT_URL)) {
      emit("PROVISION_DB", "Resolving Supabase Postgres pooler URLs...");
      const pgUrls = await buildSupabasePostgresUrls({
        token,
        projectRef,
        dbPassword,
        region: proj.region,
      });
      effectiveEnv.DATABASE_URL = effectiveEnv.DATABASE_URL ?? pgUrls.DATABASE_URL;
      effectiveEnv.DIRECT_URL = effectiveEnv.DIRECT_URL ?? pgUrls.DIRECT_URL;
    }

    if (effectiveEnv.DIRECT_URL || effectiveEnv.DATABASE_URL) {
      emit("PROVISION_DB", "Verifying direct PostgreSQL connection...");
      try {
        await verifyPostgresConnection(effectiveEnv.DIRECT_URL ?? effectiveEnv.DATABASE_URL!);
        emit("PROVISION_DB", "PostgreSQL connection verified.");
      } catch (connErr) {
        const safeErr = redactConnectionSecrets(errorText(connErr));
        if (p.interactiveMode) {
          state.clarifyingQuestions = [
            {
              id: "supabase_db_password",
              question: `PostgreSQL connection failed for "${p.supabaseProjectName ?? projectRef}". Re-enter your Supabase database password:`,
              why: safeErr,
              type: "secrets",
              envKeys: ["SUPABASE_DB_PASSWORD"],
            },
          ];
          emit("AWAITING_CLARIFICATION", safeErr);
          return { paused: true };
        }
        throw new Error(safeErr);
      }
    }

    for (const bucket of appSpec.storageBuckets) {
      try {
        // Storefront/media/avatar/product buckets need public read URLs; keep doc/private buckets private.
        const isPrivateName = /^(?:private|doc|docs|document|documents|invoice|invoices|receipt|receipts|attachment|attachments)[-_]?/i.test(
          bucket,
        );
        const isPublic =
          !isPrivateName &&
          /^(?:public[-_]|.*(?:image|images|photo|photos|media|asset|assets|avatar|avatars|product|products|catalog|gallery|thumb|thumbnails|brand|logo))/i.test(
            bucket,
          );
        await ensureSupabaseStorageBucket(
          supaEnv.NEXT_PUBLIC_SUPABASE_URL!,
          supaEnv.SUPABASE_SERVICE_ROLE_KEY!,
          bucket,
          isPublic,
        );
        emit("PROVISION_DB", `Ensured Supabase Storage bucket "${bucket}" (public=${isPublic}).`);
      } catch (bucketErr) {
        emit("PROVISION_DB", `Storage bucket "${bucket}" warning: ${errorText(bucketErr)}`);
      }
    }

    if (appSpec.sqlMigration.trim()) {
      emit("PROVISION_DB", "Applying extra SQL setup to Supabase...");
      try {
        await runSupabaseSql(token, projectRef, appSpec.sqlMigration, {
          allowDestructive: state.confirmDestructive,
        });
        state.migrationApplied = true;
        emit("PROVISION_DB", "Supabase SQL setup applied.");
      } catch (migErr) {
        state.migrationApplied = false;
        state.migrationError = redactConnectionSecrets(errorText(migErr));
        emit("PROVISION_DB", `Migration warning: ${state.migrationError}`);
      }
    }

    let configuredGoogleOAuth = false;
    if (googleClientId && googleClientSecret) {
      emit("PROVISION_DB", "Configuring Google OAuth on Supabase project...");
      try {
        await configureSupabaseGoogleOAuth({
          token,
          projectRef,
          clientId: googleClientId,
          clientSecret: googleClientSecret,
        });
        configuredGoogleOAuth = true;
        emit("PROVISION_DB", "Enabled Google OAuth provider on Supabase project.");
      } catch (oauthErr) {
        emit(
          "PROVISION_DB",
          `Google OAuth setup warning: ${redactConnectionSecrets(errorText(oauthErr))}`,
        );
      }
    } else if (Boolean(googleClientId) !== Boolean(googleClientSecret)) {
      emit(
        "PROVISION_DB",
        "Google OAuth skipped: provide both SUPABASE_GOOGLE_CLIENT_ID and SUPABASE_GOOGLE_CLIENT_SECRET to enable it.",
      );
    }

    const providers = await fetchSupabaseAuthProviders(
      supaEnv.NEXT_PUBLIC_SUPABASE_URL,
      supaEnv.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    );
    const googleOAuthEnabled = configuredGoogleOAuth
      ? true
      : providers
        ? providers.google
        : undefined;
    emit(
      "PROVISION_DB",
      `Supabase Auth providers: Email+Password (enabled), Google OAuth (${
        googleOAuthEnabled === true
          ? "enabled"
          : googleOAuthEnabled === false
            ? "disabled"
            : "unknown"
      }).`,
    );

    if (Date.now() > provisionDeadline) {
      emit("PROVISION_DB", `Provisioning took longer than its ${this.config.phaseBudgetsMs.provisionMs} ms budget.`);
    }
    return { paused: false, effectiveEnv, googleOAuthEnabled };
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
    onStreamChunk?: (chunk: StreamChunkEvent) => void;
    keepServerAlive?: boolean;
    signal?: AbortSignal;
  }): Promise<{ state: RunState; sandbox?: SandboxInstance; server?: RunningServer }> {
    // H8: only non-throwing work before the try; validation happens inside it.
    const cleanPrompt = sanitizePromptInput(String(params.prompt ?? ""));
    const turnStart = Date.now();
    const existing = params.existingState;
    const state: RunState = existing
      ? {
          ...existing,
          traceId: existing.traceId ?? newTraceId(),
          prompt: cleanPrompt,
          clarificationAnswers: params.clarificationAnswers ?? existing.clarificationAnswers,
          confirmDestructive: params.confirmDestructive ?? existing.confirmDestructive,
          requirePlanApproval: params.requirePlanApproval ?? existing.requirePlanApproval,
          planApproved: params.planApproved ?? existing.planApproved,
          requireDbSetup: params.requireDbSetup ?? existing.requireDbSetup,
          dbSetupCompleted: params.dbSetupCompleted ?? existing.dbSetupCompleted,
          supabaseProjectId: params.supabaseProjectId ?? existing.supabaseProjectId,
          supabaseProjectName: params.supabaseProjectName ?? existing.supabaseProjectName,
          conversationTurns: existing.conversationTurns ?? [],
          checkpoints: existing.checkpoints ?? [],
          attempts: existing.attempts ?? [],
          events: Array.isArray(existing.events) ? existing.events : [],
          envKeys: existing.envKeys ?? [],
          assets: existing.assets ?? [],
          pendingConfirmation: undefined,
          clarifyingQuestions: undefined,
          error: undefined,
          lastActivityAt: turnStart,
          startedAt: turnStart,
          finishedAt: undefined,
        }
      : {
          id: params.runId,
          traceId: newTraceId(),
          ownerEmail: params.ownerEmail,
          prompt: cleanPrompt,
          phase: "QUEUED",
          sandboxState: "NONE",
          lastActivityAt: turnStart,
          envKeys: [],
          assets: [],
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
          conversationTurns: [],
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          creditsUsed: 0,
          startedAt: turnStart,
          events: [],
        };

    const creditsAtStart = state.creditsUsed ?? 0;
    const hardDeadlineMs = turnStart + this.config.maxWallTimeMs;
    const tracker = this.createPhaseTracker(state, "phase", params.onEvent);
    const { emit, flushAll } = tracker;
    const checkBudget = this.budgetChecker(params.signal, hardDeadlineMs);
    const budgets = this.config.phaseBudgetsMs;

    let sandbox: SandboxInstance | undefined;
    let server: RunningServer | undefined;
    let snapshotTaken = false;

    try {
      const cleanEnv = sanitizeEnvVars(params.envVars);
      const dbPassword = params.supabaseDbPassword?.trim() || cleanEnv.SUPABASE_DB_PASSWORD;
      delete cleanEnv.SUPABASE_DB_PASSWORD;
      if (params.design) state.design = DesignPreferencesSchema.parse(params.design);
      const envKeys = new Set<string>([...state.envKeys, ...Object.keys(cleanEnv)]);
      if (params.supabaseProjectId) {
        for (const k of [
          "NEXT_PUBLIC_SUPABASE_URL",
          "NEXT_PUBLIC_SUPABASE_ANON_KEY",
          "SUPABASE_SERVICE_ROLE_KEY",
          "DATABASE_URL",
          "DIRECT_URL",
        ]) {
          envKeys.add(k);
        }
      }
      state.envKeys = Array.from(envKeys);
      const assetPaths = (params.assets ?? []).map(
        (a) => `public/assets/${sanitizeAssetFilename(a.filename)}`,
      );
      if (assetPaths.length > 0) state.assets = assetPaths;

      if (state.requireDbSetup && !state.dbSetupCompleted) {
        emit(
          "AWAITING_DB_SETUP",
          "Connect Supabase & enter your database password in the popup to proceed.",
        );
        await flushAll("OK");
        return { state };
      }
      state.requireDbSetup = false;
      await this.telemetry.assertCreditCap(state);

      const templateCtx = loadTemplateContext();
      const envManifest = buildAppRuntimeEnvManifest(state.envKeys);
      const uiPolicy = detectUiPolicyFromContext({
        prompt: cleanPrompt,
        clarificationAnswers: state.clarificationAnswers,
        design: state.design,
      });
      const designSummary = buildDesignPromptSummary(state.design, uiPolicy);
      const hasDatabase = Boolean(
        params.supabaseProjectId ||
          state.supabaseProjectId ||
          state.envKeys.includes("DATABASE_URL") ||
          state.envKeys.includes("NEXT_PUBLIC_SUPABASE_URL"),
      );
      const answersBlock = formatClarificationAnswersForPrompt(state.clarificationAnswers);
      const assetsBlock = buildAssetsPromptBlock(state.assets);

      let appSpec: AppSpec;
      if (state.appSpec && state.planApproved) {
        appSpec = finalizeSpec(AppSpecSchema.parse(state.appSpec));
        state.appSpec = appSpec;
        emit("PLAN", `Resuming planned architecture "${appSpec.appName}".`);
      } else {
        // 0. PREFLIGHT (destructive safety gate + clarifying questions)
        emit("PREFLIGHT", "Checking prompt safety, missing requirements, and integrations...");
        const preflightStartMs = Date.now();
        const preflight = await analyzePreflight({
          prompt: cleanPrompt,
          envKeys: state.envKeys,
          hasSupabase: Boolean(params.supabaseProjectId || state.supabaseProjectId),
          hasDbConnectionCredentials: Boolean(dbPassword || cleanEnv.DATABASE_URL || cleanEnv.DIRECT_URL),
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
        this.recordPreflight(state, preflight, "preflight:triage", preflightStartMs, tracker.spanId());

        if (preflight.status === "NEEDS_CONFIRMATION") {
          state.pendingConfirmation = preflight.confirmation;
          emit("AWAITING_CONFIRMATION", preflight.confirmation.reason);
          await flushAll("OK");
          return { state };
        }
        if (preflight.status === "NEEDS_CLARIFICATION") {
          state.clarifyingQuestions = preflight.questions;
          emit(
            "AWAITING_CLARIFICATION",
            `Waiting for user input on ${preflight.questions.length} clarifying question(s).`,
          );
          await flushAll("OK");
          return { state };
        }

        // 1. PLAN
        checkBudget();
        emit("PLAN", "Planning architecture, routes, Prisma schema, and storage buckets...");
        const planned = await this.runPlanner({
          state,
          spanName: "planner:generateJSON",
          parentSpanId: tracker.spanId(),
          hardDeadlineMs,
          signal: params.signal,
          onStreamChunk: params.onStreamChunk,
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
              content: `<user_prompt>\n${cleanPrompt}\n</user_prompt>${answersBlock}${assetsBlock}${formatConversationMemoryBlock(state.conversationTurns)}\n\n${designSummary}\n\n${envManifest}`,
            },
          ],
        });
        appSpec = finalizeSpec(planned.appSpec);
        const oauthPlan = applyGoogleOAuthEnvSpecs(appSpec, {
          hasDatabase,
          supabaseProjectRef: params.supabaseProjectId ?? state.supabaseProjectId,
          envKeys: state.envKeys,
          prompt: cleanPrompt,
          clarificationAnswers: state.clarificationAnswers,
        });
        appSpec = oauthPlan.spec;
        state.appSpec = appSpec;
        emit("PLAN", `Planned "${appSpec.appName}" via ${planned.provider}/${planned.model}`);

        // 1b. PLAN APPROVAL GATE (or Fast-Build pause when required env vars or optional OAuth config are unconfigured)
        const unconfiguredRequired = getUnconfiguredRequiredEnvSpecs(appSpec.envSpecs, state.envKeys);
        const needsOptionalGooglePrompt = oauthPlan.injectedOptionalOAuthSpecs.length > 0;
        if (
          (state.requirePlanApproval ||
            (params.interactiveMode &&
              (unconfiguredRequired.length > 0 || needsOptionalGooglePrompt))) &&
          !state.planApproved
        ) {
          const callbackUrl = formatSupabaseAuthCallbackUrl(
            params.supabaseProjectId ?? state.supabaseProjectId,
          );
          emit(
            "AWAITING_PLAN_APPROVAL",
            unconfiguredRequired.length > 0 && !state.requirePlanApproval
              ? `AI plan requires environment variable(s) (${unconfiguredRequired.map((s) => s.name).join(", ")}). Provide them below to continue.`
              : needsOptionalGooglePrompt && !state.requirePlanApproval
                ? `Google Login can be auto-configured in Supabase. Enter optional Client ID & Secret below (Authorized Redirect URI: ${callbackUrl}), or leave blank to use Email + Password only.`
                : "Plan ready for review. Approve, edit, or request revisions before provisioning DB and generating code.",
          );
          await flushAll("OK");
          return { state };
        }
      }
      state.planApproved = true;

      // S10 / MD6: SQL that needs confirmation always pauses, whatever the plan-review mode.
      if (!state.confirmDestructive) {
        const pendingSql = buildDestructiveSqlConfirmation(
          appSpec.sqlMigration,
          "The planned SQL migration contains destructive or non-allowlisted statements.",
        );
        if (pendingSql) {
          state.pendingConfirmation = pendingSql;
          emit("AWAITING_CONFIRMATION", pendingSql.reason);
          await flushAll("OK");
          return { state };
        }
      }

      // 2. PROVISION_DB
      let effectiveEnv: Record<string, string> = stripPlatformOnlyProvisioningSecrets(cleanEnv);
      let googleOAuthEnabled: boolean | undefined;
      if (params.supabaseProjectId && params.supabaseToken) {
        checkBudget();
        const provisioned = await this.provisionSupabase({
          state,
          appSpec,
          token: params.supabaseToken,
          projectRef: params.supabaseProjectId,
          supabaseProjectName: params.supabaseProjectName,
          dbPassword,
          baseEnv: cleanEnv,
          interactiveMode: params.interactiveMode,
          emit,
        });
        if (provisioned.paused) {
          await flushAll("OK");
          return { state };
        }
        effectiveEnv = provisioned.effectiveEnv;
        googleOAuthEnabled = provisioned.googleOAuthEnabled;
      }

      // 3. BOOT_SANDBOX
      checkBudget();
      state.sandboxState = "BOOTING";
      emit("BOOT_SANDBOX", `Booting ${this.sandboxProvider.name} sandbox...`);
      const bootStartMs = Date.now();
      sandbox = await this.sandboxProvider.boot(
        params.runId,
        stripPlatformOnlyProvisioningSecrets(effectiveEnv),
      );
      state.workDir = sandbox.workDir;
      state.sandboxState = "RUNNING";
      const bootCredits = this.telemetry.trackCredits(state, { kind: "SANDBOX_BOOT" });
      this.telemetry.recordSpan(state, {
        parentSpanId: tracker.spanId(),
        kind: "SANDBOX",
        name: `sandbox:boot:${this.sandboxProvider.name}`,
        phase: "BOOT_SANDBOX",
        credits: bootCredits,
        durationMs: Date.now() - bootStartMs,
        startedAtMs: bootStartMs,
        attributes: { provider: this.sandboxProvider.name },
      });

      const uploadedRegistryEntries =
        (params.assets ?? []).length > 0
          ? await syncUploadedAssetsToSandboxAndStorage({
              sandbox,
              assets: params.assets!,
              runId: state.id,
              env: effectiveEnv,
              onUploaded: (cleanName) =>
                emit("BOOT_SANDBOX", `Uploaded custom asset "${cleanName}" to Supabase Storage.`),
              onWarning: (msg) => emit("BOOT_SANDBOX", msg),
            })
          : [];

      const provisioned = await this.provisionWorkspace({
        sandbox,
        state,
        appSpec,
        effectiveEnv,
        emit,
        phase: "BOOT_SANDBOX",
        writeDesign: true,
        migrationSlug: "init",
        signal: params.signal,
      });

      const bootHash = await sandbox.gitCheckpoint("chk-0: configured template");
      state.checkpoints.push(bootHash);

      // 4. GENERATE_CODE
      checkBudget();
      emit("GENERATE_CODE", "Generating Next.js App Router code...");
      const agentsMd = await sandbox.readFile("AGENTS.md").catch(() => templateCtx.agentsMd);
      const fileTree = toModelFileList(await sandbox.listFiles()).join("\n");
      // Pre-inline core template files so coder starts writing app code immediately instead of wasting steps reading boilerplate.
      const preloadedEntries = await readSandboxFiles(sandbox, [
        "prisma/schema.prisma",
        "src/lib/prisma.ts",
        "src/lib/supabase/client.ts",
        "src/lib/supabase/server.ts",
        "src/lib/env.ts",
        "src/lib/validation.ts",
        "src/app/globals.css",
        "src/app/layout.tsx",
        "src/proxy.ts",
      ]).catch(() => []);
      const templateFilesBlock = preloadedEntries
        .flatMap((f) =>
          typeof f.content === "string" && f.content.trim().length > 0
            ? [`<file path="${f.path}">\n${f.content.slice(0, 4_000)}\n</file>`]
            : [],
        )
        .join("\n");
      const preloadSection = templateFilesBlock
        ? `\n\n<template_files>\nPre-loaded starter files (already in the sandbox; do NOT burn steps re-reading these unless modified):\n${templateFilesBlock}\n</template_files>`
        : "";
      const updatedEnvManifest = buildAppRuntimeEnvManifest(state.envKeys, appSpec.envSpecs);
      const resolvedUiPolicy = await this.resolveGoogleOAuthUiPolicy(
        uiPolicy,
        effectiveEnv,
        sandbox,
        googleOAuthEnabled,
      );
      const pkgWarningBlock =
        provisioned.failedPackages.length > 0
          ? `\n\n<package_install_warnings>\nThe following planned npm packages failed to install and MUST NOT be imported unless you install a valid replacement with \`installPackage\`:\n${provisioned.failedPackages.map((p) => `- ${p}`).join("\n")}\n</package_install_warnings>`
          : "";

      const compactSpec = {
        ...appSpec,
        ...(appSpec.prismaSchema ? { prismaSchema: "[see prisma/schema.prisma in workspace context]" } : {}),
        ...(appSpec.sqlMigration ? { sqlMigration: "[already provisioned to supabase/migrations]" } : {}),
      };
      const toolContext = buildToolContext(effectiveEnv, appSpec, state.assets);
      const runtimeAssetsBlock = buildAssetsPromptBlock(state.assets, uploadedRegistryEntries);
      const genRes = await runToolLoop({
        router: this.router,
        telemetry: this.telemetry,
        role: "coder",
        usageKind: "LLM_CODER",
        spanPrefix: "coder",
        phase: "GENERATE_CODE",
        parentSpanId: tracker.spanId(),
        state,
        sandbox,
        maxSteps: this.config.maxStepsPerPhase,
        maxLoopContextChars: this.config.maxLoopContextChars,
        deadlineMs: Math.min(Date.now() + budgets.generateMs, hardDeadlineMs),
        hardDeadlineMs,
        mutation: "require",
        signal: params.signal,
        uiPolicy: resolvedUiPolicy,
        toolContext,
        onStreamChunk: params.onStreamChunk,
        onTool: (name, path) => emit("GENERATE_CODE", path ? `Tool: ${name} ${path}` : `Tool: ${name}`),
        verifyBeforeFinish: async () => {
          const fast = await verifySandbox(sandbox!, appSpec.routes, {
            apiRoutes: appSpec.apiRoutes,
            signal: params.signal,
            uiPolicy: resolvedUiPolicy,
            guardOnly: true,
          });
          return fast.passed ? null : fast.logs.slice(0, 3_000);
        },
        messages: [
          {
            role: "system",
            content: buildCoderSystemPrompt({
              agentsMd,
              designSummary,
              envManifest: updatedEnvManifest,
              maxToolCallsPerPhase: this.config.maxStepsPerPhase,
              appSpec,
              mode: "initial",
              googleOAuthEnabled: resolvedUiPolicy.googleOAuthEnabled,
            }),
          },
          {
            role: "user",
            content: `<user_prompt>\n${cleanPrompt}\n</user_prompt>${answersBlock}${runtimeAssetsBlock}${formatConversationMemoryBlock(state.conversationTurns)}${pkgWarningBlock}\n\nAppSpec:\n${JSON.stringify(compactSpec, null, 2)}\n\nExisting Files:\n${fileTree}${preloadSection}`,
          },
        ],
      });
      if (genRes.hitStepCap) {
        emit("GENERATE_CODE", `Reached maxStepsPerPhase (${this.config.maxStepsPerPhase}); proceeding to Gate Check.`);
      } else if (genRes.hitBudget) {
        emit("GENERATE_CODE", `Code generation reached its time budget; proceeding to Gate Check.`);
      }

      const genCheckpoint = await sandbox.gitCheckpoint("chk-generate");
      state.checkpoints.push(genCheckpoint);
      // H3: the paid work survives a failed build from here on.
      snapshotTaken = (await this.snapshot(state, sandbox, genCheckpoint)) || snapshotTaken;

      // 5. GATE_CHECK + bounded REPAIR loop
      const activeSandbox = sandbox;
      await runVerifyAndRepairLoop({
        router: this.router,
        telemetry: this.telemetry,
        config: this.config,
        state,
        sandbox: activeSandbox,
        appSpec,
        agentsMd,
        envManifest: updatedEnvManifest,
        designSummary,
        emit,
        checkBudget,
        hardDeadlineMs,
        allowDestructiveSql: () =>
          destructiveSqlAllowed(activeSandbox, state.confirmDestructive, bootHash, lastCheckpoint(state)),
        signal: params.signal,
        uiPolicy: resolvedUiPolicy,
        toolContext,
        onStreamChunk: params.onStreamChunk,
        onImprovement: async (checkpoint) => {
          snapshotTaken = (await this.snapshot(state, activeSandbox, checkpoint)) || snapshotTaken;
        },
      });

      const finalCheckpoint = lastCheckpoint(state);
      await this.snapshot(state, sandbox, finalCheckpoint);

      const diffForTurn = await sandbox.gitDiff(bootHash, finalCheckpoint).catch(() => undefined);
      const filesChanged = diffForTurn?.files.map((f) => `${f.status}:${f.path}`).slice(0, 30) ?? [];

      // 6. READY
      if (params.keepServerAlive !== false) {
        server = await sandbox.startServer();
        state.previewUrl = server.previewUrl;
      }
      state.finishedAt = Date.now();
      await flushAll("OK");
      appendConversationTurn(state, {
        mode: "initial",
        prompt: cleanPrompt,
        summary: buildTurnSummary({
          mode: "initial",
          appName: appSpec.appName,
          routes: appSpec.routes,
          featureChecklist: appSpec.featureChecklist,
          dbTables: appSpec.dbTables,
          files: diffForTurn?.files,
          finalMessage: genRes.finalMessage,
          fallback: appSpec.summary,
        }),
        routes: appSpec.routes,
        filesChanged,
        checkpoint: finalCheckpoint,
        status: "READY",
        creditsUsed: roundCredits((state.creditsUsed ?? 0) - creditsAtStart),
        designHash: designHash(state.design),
        ...(appSpec.suggestedNextSteps && appSpec.suggestedNextSteps.length > 0
          ? { suggestedNextSteps: appSpec.suggestedNextSteps.slice(0, 4) }
          : {}),
      });
      state.confirmDestructive = undefined;
      emit("READY", `App verified and ready${state.previewUrl ? ` at ${state.previewUrl}` : ""}.`);
      return { state, sandbox, server };
    } catch (err) {
      state.error = redactConnectionSecrets(errorText(err));
      state.finishedAt = Date.now();
      await flushAll("ERROR", state.error);
      if (server) await server.stop().catch(() => {});
      // H3: keep the sandbox and make sure a snapshot exists so a follow-up can continue from here.
      if (sandbox && !snapshotTaken && !params.signal?.aborted) {
        try {
          const failedCheckpoint = await sandbox.gitCheckpoint("chk-failed");
          state.checkpoints.push(failedCheckpoint);
          await captureSandboxSnapshot(state.id, sandbox, failedCheckpoint);
        } catch {
          // Best effort: the live sandbox is still returned.
        }
      }
      appendConversationTurn(state, {
        mode: "initial",
        prompt: cleanPrompt,
        summary: `Failed: ${state.error.slice(0, 200)}`,
        routes: state.appSpec?.routes ?? DEFAULT_SPEC_ROUTES,
        filesChanged: [],
        checkpoint: lastCheckpoint(state),
        status: "FAILED",
        creditsUsed: roundCredits((state.creditsUsed ?? 0) - creditsAtStart),
        ...(sandbox ? { designHash: designHash(state.design) } : {}),
      });
      state.confirmDestructive = undefined;
      emit("FAILED", state.error);
      return sandbox ? { state, sandbox } : { state };
    }
  }

  /**
   * Revises the current AppSpec plan using user feedback before building.
   * A failed revision keeps the previous plan and returns to AWAITING_PLAN_APPROVAL (MD5).
   */
  async replan(params: {
    state: RunState;
    feedback: string;
    sandbox?: SandboxInstance;
    onEvent?: RunListener;
    onStreamChunk?: (chunk: StreamChunkEvent) => void;
    signal?: AbortSignal;
  }): Promise<RunState> {
    const { state } = params;
    if (!Array.isArray(state.events)) state.events = [];
    const previousPlan = state.appSpec;
    const previousApproved = state.planApproved;
    const emit = (phase: RunPhase, message: string) => {
      const evt = appendRunEvent(state, phase, message);
      try {
        params.onEvent?.(evt, state);
      } catch {
        // ignore listener errors
      }
    };

    try {
      if (!state.traceId) state.traceId = newTraceId();
      const cleanFeedback = sanitizePromptInput(String(params.feedback ?? ""));
      await this.telemetry.assertCreditCap(state);
      const hardDeadlineMs = Date.now() + this.config.phaseBudgetsMs.planMs;
      const templateCtx = loadTemplateContext();
      const envManifest = buildAppRuntimeEnvManifest(state.envKeys);
      const uiPolicy = detectUiPolicyFromContext({
        prompt: `${state.prompt} ${state.pendingFollowUpPrompt ?? ""} ${cleanFeedback}`,
        clarificationAnswers: state.clarificationAnswers,
        design: state.design,
      });
      const designSummary = buildDesignPromptSummary(state.design, uiPolicy);
      const memoryBlock = formatConversationMemoryBlock(state.conversationTurns);
      const isFollowUp = Boolean(state.pendingFollowUpMode && state.pendingFollowUpPrompt);
      const codebaseContext = params.sandbox
        ? await buildCodebaseContext(params.sandbox, `${state.pendingFollowUpPrompt ?? ""} ${cleanFeedback}`, {
            cacheKey: lastCheckpoint(state),
          }).catch(() => "")
        : "";
      const hasDatabase = Boolean(
        state.supabaseProjectId ||
          state.envKeys.includes("DATABASE_URL") ||
          state.envKeys.includes("NEXT_PUBLIC_SUPABASE_URL"),
      );
      emit("PLAN", `Revising plan with feedback: "${cleanFeedback.slice(0, 80)}"...`);

      const contract = buildPlannerArchitectureContract(hasDatabase, templateCtx.agentsMd, templateCtx.dependencies);
      const plannedRevision = await this.runPlanner({
        state,
        spanName: "planner:replan",
        hardDeadlineMs,
        signal: params.signal,
        onStreamChunk: params.onStreamChunk,
        messages: [
          {
            role: "system",
            content: codebaseContext || isFollowUp ? `${contract}\n\n${PLANNER_FOLLOW_UP_RULES}` : contract,
          },
          {
            role: "user",
            content: `${isFollowUp ? `Original Prompt: <user_prompt>\n${state.prompt}\n</user_prompt>\nActive Change Request: <user_prompt>\n${state.pendingFollowUpPrompt}\n</user_prompt>` : `Original Prompt: <user_prompt>\n${state.prompt}\n</user_prompt>`}${memoryBlock}${codebaseContext ? `\n\n${codebaseContext}` : ""}\n\nPrevious Plan:\n${JSON.stringify(previousPlan, null, 2)}\n\nUser Revision Feedback:\n<user_feedback>\n${cleanFeedback}\n</user_feedback>\n\n${designSummary}\n\n${envManifest}`,
          },
        ],
      });
      const revisedBase = isFollowUp
        ? mergeAppSpec(previousPlan, plannedRevision.appSpec)
        : finalizeSpec(plannedRevision.appSpec);
      const revised = applyGoogleOAuthEnvSpecs(revisedBase, {
        hasDatabase,
        supabaseProjectRef: state.supabaseProjectId,
        envKeys: state.envKeys,
        prompt: `${state.prompt}\n${state.pendingFollowUpPrompt ?? ""}\n${cleanFeedback}`,
        clarificationAnswers: state.clarificationAnswers,
      }).spec;
      state.appSpec = revised;
      state.planApproved = false;

      const notes: string[] = [];
      if (buildDestructiveSqlConfirmation(revised.sqlMigration, "")) {
        notes.push("Its SQL needs your typed confirmation before it runs.");
      }
      if (params.sandbox && revised.prismaSchema.trim()) {
        const current = await params.sandbox.readFile("prisma/schema.prisma").catch(() => "");
        const removed = diffPrismaModels(current, revised.prismaSchema).removed;
        if (removed.length > 0) {
          notes.push(`It removes Prisma model(s) ${removed.join(", ")}; that needs your typed confirmation.`);
        }
      }
      emit(
        "PLAN",
        `Revised plan "${revised.appName}" via ${plannedRevision.provider}/${plannedRevision.model}`,
      );
      emit(
        "AWAITING_PLAN_APPROVAL",
        `Revised plan ready for your review.${notes.length > 0 ? ` ${notes.join(" ")}` : ""}`,
      );
      return state;
    } catch (err) {
      const message = redactConnectionSecrets(errorText(err));
      state.appSpec = previousPlan;
      state.planApproved = previousApproved;
      if (params.signal?.aborted || !previousPlan) {
        state.error = message;
        state.finishedAt = Date.now();
        state.confirmDestructive = undefined;
        emit("FAILED", message);
        return state;
      }
      emit(
        "AWAITING_PLAN_APPROVAL",
        `Plan revision failed (${message.slice(0, 300)}). The previous plan is still available: approve it or request another revision.`,
      );
      return state;
    }
  }

  /**
   * Applies a follow-up to an existing sandbox. One triage call (intent "auto") picks:
   * - ask: read-only answer, no writes, no gates, preview untouched;
   * - edit: coder + type-check/build (+ runtime gate only when routes/layouts/API handlers changed);
   * - feature: clarify -> plan (merged into the AppSpec) -> approval -> provision -> code -> gates.
   * A failed edit/feature turn rolls the workspace back to the turn's base checkpoint.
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
    requirePlanApproval?: boolean;
    intent?: "auto" | FollowUpIntent;
    runtimeEnv?: Record<string, string>;
    onBeforeMutation?: () => Promise<void>;
    onEvent?: RunListener;
    onStreamChunk?: (chunk: StreamChunkEvent) => void;
    keepServerAlive?: boolean;
    signal?: AbortSignal;
  }): Promise<{ state: RunState; server?: RunningServer }> {
    const { state, sandbox } = params;
    if (!Array.isArray(state.events)) state.events = [];
    if (!Array.isArray(state.checkpoints)) state.checkpoints = [];
    if (!Array.isArray(state.attempts)) state.attempts = [];
    if (!state.traceId) state.traceId = newTraceId();
    const cleanFollowUp = sanitizePromptInput(String(params.followUpPrompt ?? ""));
    const turnStart = Date.now();
    const hardDeadlineMs = turnStart + this.config.maxWallTimeMs;
    const creditsAtStart = state.creditsUsed ?? 0;
    const baseCheckpoint = lastCheckpoint(state);
    state.startedAt = turnStart;
    state.lastActivityAt = turnStart;
    state.finishedAt = undefined;
    state.error = undefined;
    state.pendingConfirmation = undefined;
    state.clarifyingQuestions = undefined;
    state.pendingFollowUpPrompt = cleanFollowUp;
    state.pendingFollowUpMode = true;
    if (params.requirePlanApproval !== undefined) state.turnRequirePlanApproval = params.requirePlanApproval;
    if (params.confirmDestructive) state.confirmDestructive = true;

    const tracker = this.createPhaseTracker(state, "iterate", params.onEvent);
    const checkBudget = this.budgetChecker(params.signal, hardDeadlineMs);
    let mutationStarted = false;
    let buildRan = false;
    let schemaChanged = false;
    let turnMode: TurnMode = "iterate";
    let contextPromise: Promise<string> | undefined;

    const turn: FollowUpTurn = {
      state,
      sandbox,
      prompt: cleanFollowUp,
      tracker,
      hardDeadlineMs,
      checkBudget,
      baseCheckpoint,
      creditsAtStart,
      interactiveMode: params.interactiveMode,
      keepServerAlive: params.keepServerAlive,
      signal: params.signal,
      onStreamChunk: params.onStreamChunk,
      supabaseToken: params.supabaseToken,
      runtimeEnv: params.runtimeEnv,
      beginMutation: async () => {
        if (mutationStarted) return;
        mutationStarted = true;
        await params.onBeforeMutation?.();
        if (params.runtimeEnv && Object.keys(params.runtimeEnv).length > 0) {
          const env = stripPlatformOnlyProvisioningSecrets(sanitizeEnvVars(params.runtimeEnv));
          if (Object.keys(env).length > 0) {
            await sandbox.writeEnvFiles(env);
            for (const k of Object.keys(env)) {
              if (!state.envKeys.includes(k)) state.envKeys.push(k);
            }
          }
        }
      },
      markBuild: () => {
        buildRan = true;
      },
      markSchemaChanged: () => {
        schemaChanged = true;
      },
      memoryBlock: "",
      // C7: one digest per turn, cached by the base checkpoint.
      codebaseContext: () => {
        contextPromise ??= buildCodebaseContext(sandbox, cleanFollowUp, { cacheKey: baseCheckpoint }).catch(
          () => "",
        );
        return contextPromise;
      },
    };

    try {
      if (params.clarificationAnswers) {
        state.clarificationAnswers = {
          ...(state.clarificationAnswers ?? {}),
          ...params.clarificationAnswers,
        };
      }
      turn.memoryBlock = formatConversationMemoryBlock(state.conversationTurns);
      await this.telemetry.assertCreditCap(state);

      // Resuming a paused turn: only the feature path pauses.
      const isResume = Boolean(params.planApproved || params.clarificationAnswers || params.confirmDestructive);
      let intent: FollowUpIntent | undefined =
        params.intent && params.intent !== "auto" ? params.intent : undefined;
      let destructiveJudgement: { isDestructive: boolean; reason?: string } | undefined;
      if (!intent) {
        if (isResume) {
          intent = "feature";
          // Reaching clarification means the destructive gate already passed for this turn.
          if (params.clarificationAnswers && !params.confirmDestructive) destructiveJudgement = { isDestructive: false };
        } else {
          tracker.emit("PREFLIGHT", "Classifying follow-up request...");
          const triage = await classifyFollowUp({
            router: this.router,
            telemetry: this.telemetry,
            state,
            prompt: cleanFollowUp,
            memoryBlock: turn.memoryBlock,
            parentSpanId: tracker.spanId(),
            signal: params.signal,
            hardDeadlineMs,
          });
          intent = triage.intent;
          if (params.interactiveMode && triage.source === "model") {
            destructiveJudgement = { isDestructive: Boolean(triage.destructive), reason: triage.reason };
          }
          tracker.emit(
            "PREFLIGHT",
            `Follow-up classified as "${intent}"${triage.source === "fallback" ? ` (fallback: ${triage.reason})` : triage.reason ? `: ${triage.reason}` : ""}.`,
          );
        }
      }
      const looksDestructive = destructiveJudgement
        ? destructiveJudgement.isDestructive
        : detectDestructiveIntent(cleanFollowUp).isDestructive;
      if (intent === "edit" && looksDestructive && !state.confirmDestructive) {
        tracker.emit("PREFLIGHT", "Destructive request: handling it as a planned feature with confirmation.");
        intent = "feature";
      }

      if (intent === "ask") {
        turnMode = "ask";
        return await this.answerQuestion(turn);
      }
      if (intent === "edit") {
        turnMode = "edit";
        const edited = await this.applyEdit(turn);
        if (edited !== "escalate") return edited;
        turnMode = "iterate";
      }
      const featured = await this.applyFeature(turn, {
        planApproved: params.planApproved,
        clarificationAnswers: params.clarificationAnswers,
        destructiveJudgement,
      });
      // An escalated edit stopped the preview, then the feature path paused before building:
      // the workspace is back at the base checkpoint, so the old build can serve again.
      if (mutationStarted && !featured.server && featured.state.phase !== "READY" && params.keepServerAlive !== false) {
        try {
          const server = await sandbox.startServer();
          state.previewUrl = server.previewUrl;
          return { state, server };
        } catch {
          // The paused turn is still valid without a preview.
        }
      }
      return featured;
    } catch (err) {
      state.error = redactConnectionSecrets(errorText(err));
      let server: RunningServer | undefined;
      if (mutationStarted) {
        server = await this.restoreAfterFailedTurn(turn, { buildRan, schemaChanged });
      }
      state.finishedAt = Date.now();
      await tracker.flushAll("ERROR", state.error);
      appendConversationTurn(state, {
        mode: turnMode,
        prompt: cleanFollowUp,
        summary: `Failed: ${state.error.slice(0, 200)}${mutationStarted && baseCheckpoint ? " (workspace rolled back)" : ""}`,
        routes: state.appSpec?.routes ?? DEFAULT_SPEC_ROUTES,
        filesChanged: [],
        checkpoint: lastCheckpoint(state),
        status: "FAILED",
        creditsUsed: roundCredits((state.creditsUsed ?? 0) - creditsAtStart),
        designHash: lastAppliedDesignHash(state.conversationTurns),
      });
      this.endFollowUpTurn(state);
      tracker.emit("FAILED", state.error);
      return server ? { state, server } : { state };
    }
  }

  private endFollowUpTurn(state: RunState): void {
    state.confirmDestructive = undefined;
    state.turnRequirePlanApproval = undefined;
    state.pendingFollowUpPrompt = undefined;
    state.pendingFollowUpMode = undefined;
  }

  /** H4: back to the turn's base checkpoint, rebuild `.next` if a build ran, restart the preview. */
  private async restoreAfterFailedTurn(
    turn: FollowUpTurn,
    info: { buildRan: boolean; schemaChanged: boolean },
  ): Promise<RunningServer | undefined> {
    const { state, sandbox, tracker } = turn;
    if (!turn.baseCheckpoint) return undefined;
    try {
      await sandbox.gitRollback(turn.baseCheckpoint);
      state.checkpoints.push(turn.baseCheckpoint);
      tracker.emit("REPAIR", `Rolled the workspace back to ${turn.baseCheckpoint.slice(0, 7)} (start of this turn).`);
    } catch (rbErr) {
      tracker.emit("REPAIR", `Rollback to the turn's base checkpoint failed: ${errorText(rbErr).slice(0, 200)}`);
      return undefined;
    }
    if (turn.signal?.aborted) return undefined;
    if (info.schemaChanged) {
      await sandbox
        .execArgv(["npx", "prisma", "generate"], { timeoutMs: 60_000 })
        .catch(() => undefined);
    }
    if (info.buildRan) {
      const rebuild = await sandbox
        .execArgv(["./node_modules/.bin/next", "build"], {
          timeoutMs: 180_000,
          env: { NEXTAI_SKIP_BUILD_TYPECHECK: "1" },
        })
        .catch(() => undefined);
      if (!rebuild || rebuild.exitCode !== 0) {
        tracker.emit("REPAIR", "Rebuilding the restored workspace failed; the preview was not restarted.");
        return undefined;
      }
    }
    if (turn.keepServerAlive === false) return undefined;
    try {
      const server = await sandbox.startServer();
      state.previewUrl = server.previewUrl;
      return server;
    } catch (err) {
      tracker.emit("REPAIR", `Preview restart failed: ${errorText(err).slice(0, 200)}`);
      return undefined;
    }
  }

  private async finishFollowUpTurn(
    turn: FollowUpTurn,
    params: {
      mode: TurnMode;
      summaryFallback: string;
      finalMessage?: string;
      routes: string[];
      designHash?: string;
      startServer: boolean;
    },
  ): Promise<{ state: RunState; server?: RunningServer }> {
    const { state, sandbox, tracker } = turn;
    const latest = lastCheckpoint(state);
    await this.snapshot(state, sandbox, latest);
    const diff = await sandbox.gitDiff(turn.baseCheckpoint, latest).catch(() => undefined);
    const filesChanged = diff?.files.map((f) => `${f.status}:${f.path}`).slice(0, 30) ?? [];

    let server: RunningServer | undefined;
    if (params.startServer && turn.keepServerAlive !== false) {
      server = await sandbox.startServer();
      state.previewUrl = server.previewUrl;
    }
    state.planApproved = true;
    state.finishedAt = Date.now();
    await tracker.flushAll("OK");
    appendConversationTurn(state, {
      mode: params.mode,
      prompt: turn.prompt,
      summary: buildTurnSummary({
        mode: params.mode,
        appName: state.appSpec?.appName,
        routes: params.routes,
        files: diff?.files,
        finalMessage: params.finalMessage,
        fallback: params.summaryFallback,
      }),
      routes: params.routes,
      filesChanged,
      checkpoint: latest,
      status: "READY",
      creditsUsed: roundCredits((state.creditsUsed ?? 0) - turn.creditsAtStart),
      designHash: params.designHash,
      ...(params.mode !== "ask" &&
      state.appSpec?.suggestedNextSteps &&
      state.appSpec.suggestedNextSteps.length > 0
        ? { suggestedNextSteps: state.appSpec.suggestedNextSteps.slice(0, 4) }
        : {}),
    });
    this.endFollowUpTurn(state);
    tracker.emit(
      "READY",
      `${params.mode === "edit" ? "Edit" : "Follow-up"} verified and ready${state.previewUrl ? ` at ${state.previewUrl}` : ""}.`,
    );
    return server ? { state, server } : { state };
  }

  /** MD1 "ask": bounded read-only loop; no writes, no checkpoint, no gates, onBeforeMutation not called. */
  private async answerQuestion(turn: FollowUpTurn): Promise<{ state: RunState; server?: RunningServer }> {
    const { state, sandbox, tracker } = turn;
    tracker.emit("PLAN", "Answering from the codebase (read-only)...");
    const templateCtx = loadTemplateContext();
    const agentsMd = await sandbox.readFile("AGENTS.md").catch(() => templateCtx.agentsMd);
    const files = toModelFileList(await sandbox.listFiles().catch(() => [] as string[]));
    const context = await turn.codebaseContext();
    const loop = await runToolLoop({
      router: this.router,
      telemetry: this.telemetry,
      role: "coder",
      usageKind: "LLM_CODER",
      spanPrefix: "ask",
      phase: "PLAN",
      parentSpanId: tracker.spanId(),
      state,
      sandbox,
      tools: READ_ONLY_TOOLS,
      maxSteps: this.config.maxAskSteps,
      maxLoopContextChars: this.config.maxLoopContextChars,
      deadlineMs: Math.min(Date.now() + this.config.phaseBudgetsMs.askMs, turn.hardDeadlineMs),
      hardDeadlineMs: turn.hardDeadlineMs,
      mutation: "none",
      forceAnswerOnLastStep: true,
      signal: turn.signal,
      onStreamChunk: turn.onStreamChunk,
      onTool: (name, path) => tracker.emit("PLAN", path ? `Read tool: ${name} ${path}` : `Read tool: ${name}`),
      messages: [
        { role: "system", content: buildAskSystemPrompt(agentsMd) },
        {
          role: "user",
          content: `Question: <user_prompt>\n${turn.prompt}\n</user_prompt>${turn.memoryBlock}${context ? `\n\n${context}` : ""}\n\nFiles:\n${files.join("\n")}`,
        },
      ],
    });
    const answer = loop.finalMessage || "I could not find an answer in the codebase.";
    state.finishedAt = Date.now();
    await tracker.flushAll("OK");
    appendConversationTurn(state, {
      mode: "ask",
      prompt: turn.prompt,
      summary: answer.replace(/\s+/g, " ").slice(0, 200),
      routes: state.appSpec?.routes ?? DEFAULT_SPEC_ROUTES,
      filesChanged: [],
      checkpoint: turn.baseCheckpoint,
      status: "READY",
      creditsUsed: roundCredits((state.creditsUsed ?? 0) - turn.creditsAtStart),
      answer,
      designHash: lastAppliedDesignHash(state.conversationTurns),
    });
    this.endFollowUpTurn(state);
    tracker.emit("READY", "Answered your question.");
    return { state };
  }

  /**
   * MD1 "edit": no clarifier, no planner, AppSpec unchanged. Returns "escalate" (after
   * rolling back) when the diff touches the Prisma schema or SQL, which need the feature path.
   */
  private async applyEdit(
    turn: FollowUpTurn,
  ): Promise<{ state: RunState; server?: RunningServer } | "escalate"> {
    const { state, sandbox, tracker } = turn;
    const spec =
      state.appSpec ??
      AppSpecSchema.parse({ appName: "nextai-app", summary: turn.prompt, routes: DEFAULT_SPEC_ROUTES });
    tracker.emit("GENERATE_CODE", `Applying small edit: "${turn.prompt.slice(0, 80)}"...`);
    await turn.beginMutation();

    const templateCtx = loadTemplateContext();
    const agentsMd = await sandbox.readFile("AGENTS.md").catch(() => templateCtx.agentsMd);
    const uiPolicy = detectUiPolicyFromContext({
      prompt: `${state.prompt} ${turn.prompt}`,
      clarificationAnswers: state.clarificationAnswers,
      design: state.design,
    });
    const designSummary = buildDesignPromptSummary(state.design, uiPolicy);
    const resolvedUiPolicy = await this.resolveGoogleOAuthUiPolicy(
      uiPolicy,
      turn.runtimeEnv ?? {},
      sandbox,
    );
    const envManifest = buildAppRuntimeEnvManifest(state.envKeys, spec.envSpecs);
    const files = toModelFileList(await sandbox.listFiles());
    const context = await turn.codebaseContext();

    const changed = new Set<string>();
    const editToolContext = buildToolContext(turn.runtimeEnv ?? {}, spec, state.assets);
    const loop = await runToolLoop({
      router: this.router,
      telemetry: this.telemetry,
      role: "coder",
      usageKind: "LLM_CODER",
      spanPrefix: "edit",
      phase: "GENERATE_CODE",
      parentSpanId: tracker.spanId(),
      state,
      sandbox,
      maxSteps: this.config.maxStepsPerPhase,
      maxLoopContextChars: this.config.maxLoopContextChars,
      deadlineMs: Math.min(Date.now() + this.config.phaseBudgetsMs.generateMs, turn.hardDeadlineMs),
      hardDeadlineMs: turn.hardDeadlineMs,
      mutation: "nudge",
      signal: turn.signal,
      uiPolicy: resolvedUiPolicy,
      toolContext: editToolContext,
      onStreamChunk: turn.onStreamChunk,
      onTool: (name, path) => tracker.emit("GENERATE_CODE", path ? `Tool: ${name} ${path}` : `Tool: ${name}`),
      verifyBeforeFinish: async () => {
        const fast = await verifySandbox(sandbox, spec.routes, {
          apiRoutes: spec.apiRoutes,
          signal: turn.signal,
          uiPolicy: resolvedUiPolicy,
          guardOnly: true,
        });
        return fast.passed ? null : fast.logs.slice(0, 3_000);
      },
      messages: [
        {
          role: "system",
          content: buildCoderSystemPrompt({
            agentsMd,
            designSummary,
            envManifest,
            maxToolCallsPerPhase: this.config.maxStepsPerPhase,
            appSpec: spec,
            mode: "edit",
            googleOAuthEnabled: resolvedUiPolicy.googleOAuthEnabled,
          }),
        },
        {
          role: "user",
          content: `Change Request: <user_prompt>\n${turn.prompt}\n</user_prompt>${turn.memoryBlock}${context ? `\n\n${context}` : ""}\n\nExisting Files:\n${files.join("\n")}`,
        },
      ],
    });
    for (const p of loop.changedPaths) changed.add(p);

    if (!loop.mutatedFiles) {
      if (!loop.finalMessage.trim()) {
        throw new Error("Editor agent finished without applying any changes or explaining why.");
      }
      return this.finishFollowUpTurn(turn, {
        mode: "edit",
        summaryFallback: loop.finalMessage,
        finalMessage: loop.finalMessage,
        routes: spec.routes,
        designHash: lastAppliedDesignHash(state.conversationTurns),
        startServer: true,
      });
    }

    const checkpoint = await sandbox.gitCheckpoint("chk-edit");
    state.checkpoints.push(checkpoint);
    const diff = await sandbox.gitDiff(turn.baseCheckpoint, checkpoint).catch(() => undefined);
    for (const p of diffPaths(diff?.files)) changed.add(p);

    if (needsFeatureProvisioning([...changed])) {
      if (turn.baseCheckpoint) {
        await sandbox.gitRollback(turn.baseCheckpoint);
        state.checkpoints.push(turn.baseCheckpoint);
      }
      tracker.emit(
        "PLAN",
        "The edit changes the database schema or SQL; rolled it back and re-running it as a planned feature.",
      );
      return "escalate";
    }

    turn.markBuild();
    await runVerifyAndRepairLoop({
      router: this.router,
      telemetry: this.telemetry,
      config: this.config,
      state,
      sandbox,
      appSpec: spec,
      agentsMd,
      envManifest,
      designSummary,
      emit: tracker.emit,
      checkBudget: turn.checkBudget,
      hardDeadlineMs: turn.hardDeadlineMs,
      allowDestructiveSql: () =>
        destructiveSqlAllowed(sandbox, state.confirmDestructive, turn.baseCheckpoint, lastCheckpoint(state)),
      signal: turn.signal,
      uiPolicy: resolvedUiPolicy,
      toolContext: editToolContext,
      onStreamChunk: turn.onStreamChunk,
      skipRuntime: () => !touchesRuntimeSurface([...changed]),
      onFilesChanged: (paths) => {
        for (const p of paths) changed.add(p);
      },
    });

    if (needsFeatureProvisioning([...changed])) {
      // A repair touched the schema/SQL: never leave the database out of step.
      throw new Error("A repair changed the database schema or SQL during a small edit; send it as a feature request.");
    }

    return this.finishFollowUpTurn(turn, {
      mode: "edit",
      summaryFallback: `Edit: ${turn.prompt.slice(0, 160)}`,
      finalMessage: loop.finalMessage,
      routes: spec.routes,
      designHash: lastAppliedDesignHash(state.conversationTurns),
      startServer: true,
    });
  }

  /** MD1 "feature": today's full path with merged specs, numbered migrations and confirmations. */
  private async applyFeature(
    turn: FollowUpTurn,
    params: {
      planApproved?: boolean;
      clarificationAnswers?: Record<string, string>;
      destructiveJudgement?: { isDestructive: boolean; reason?: string };
    },
  ): Promise<{ state: RunState; server?: RunningServer }> {
    const { state, sandbox, tracker } = turn;
    const { emit, flushAll } = tracker;
    const templateCtx = loadTemplateContext();
    const agentsMd = await sandbox.readFile("AGENTS.md").catch(() => templateCtx.agentsMd);
    const uiPolicy = detectUiPolicyFromContext({
      prompt: `${state.prompt} ${turn.prompt}`,
      clarificationAnswers: state.clarificationAnswers,
      design: state.design,
    });
    const designSummary = buildDesignPromptSummary(state.design, uiPolicy);
    const hasDatabase = Boolean(
      state.supabaseProjectId ||
        state.envKeys.includes("DATABASE_URL") ||
        state.envKeys.includes("NEXT_PUBLIC_SUPABASE_URL"),
    );
    const answersBlock = formatClarificationAnswersForPrompt(params.clarificationAnswers);

    if (!(params.planApproved && state.appSpec)) {
      emit("PREFLIGHT", "Analyzing follow-up request safety & clarifying questions...");
      const preflightStart = Date.now();
      const preflight = await analyzePreflight({
        prompt: turn.prompt,
        envKeys: state.envKeys,
        hasSupabase: Boolean(state.supabaseProjectId),
        hasDbConnectionCredentials: true,
        supabaseProjectName: state.supabaseProjectName,
        clarificationAnswers: params.clarificationAnswers,
        confirmDestructive: state.confirmDestructive,
        interactiveMode: turn.interactiveMode,
        isFollowUp: true,
        hasUserProvidedSiteName: true,
        hasUserProvidedDesign: false,
        hasAssets: state.assets.length > 0,
        destructiveJudgement: params.destructiveJudgement,
        existingAppSpec: state.appSpec
          ? {
              appName: state.appSpec.appName,
              summary: state.appSpec.summary,
              routes: state.appSpec.routes,
              dbTables: state.appSpec.dbTables,
            }
          : undefined,
        router: this.router,
        signal: turn.signal,
      });
      this.recordPreflight(state, preflight, "iterate:triage", preflightStart, tracker.spanId());

      if (preflight.status === "NEEDS_CONFIRMATION") {
        state.pendingConfirmation = preflight.confirmation;
        emit("AWAITING_CONFIRMATION", preflight.confirmation.reason);
        await flushAll("OK");
        return { state };
      }
      if (preflight.status === "NEEDS_CLARIFICATION") {
        state.clarifyingQuestions = preflight.questions;
        emit(
          "AWAITING_CLARIFICATION",
          `Waiting for your answers on ${preflight.questions.length} follow-up question(s).`,
        );
        await flushAll("OK");
        return { state };
      }

      turn.checkBudget();
      emit("PLAN", `Planning follow-up changes for "${turn.prompt.slice(0, 80)}"...`);
      const context = await turn.codebaseContext();
      const files = toModelFileList(await sandbox.listFiles());
      const plannedIter = await this.runPlanner({
        state,
        spanName: "iterate:planner",
        parentSpanId: tracker.spanId(),
        hardDeadlineMs: turn.hardDeadlineMs,
        signal: turn.signal,
        onStreamChunk: turn.onStreamChunk,
        messages: [
          {
            role: "system",
            content: `${buildPlannerArchitectureContract(hasDatabase, templateCtx.agentsMd, templateCtx.dependencies)}\n\n${PLANNER_FOLLOW_UP_RULES}`,
          },
          {
            role: "user",
            content: `Follow-up Request: <user_prompt>\n${turn.prompt}\n</user_prompt>${answersBlock}${turn.memoryBlock}${context ? `\n\n${context}` : ""}\n\nCurrent AppSpec:\n${JSON.stringify(state.appSpec, null, 2)}\n\nExisting Files:\n${files.join("\n")}\n\n${designSummary}\n\n${buildAppRuntimeEnvManifest(state.envKeys)}`,
          },
        ],
      });
      const mergedBase = mergeAppSpec(state.appSpec, plannedIter.appSpec);
      const oauthFeaturePlan = applyGoogleOAuthEnvSpecs(mergedBase, {
        hasDatabase,
        supabaseProjectRef: state.supabaseProjectId,
        envKeys: state.envKeys,
        prompt: `${state.prompt}\n${turn.prompt}`,
        clarificationAnswers: state.clarificationAnswers,
      });
      const merged = oauthFeaturePlan.spec;
      state.appSpec = merged;
      state.planApproved = false;
      emit("PLAN", `Planned update "${merged.appName}" via ${plannedIter.provider}/${plannedIter.model}`);

      const unconfigured = getUnconfiguredRequiredEnvSpecs(merged.envSpecs, state.envKeys);
      const needsOptionalGooglePrompt = oauthFeaturePlan.injectedOptionalOAuthSpecs.length > 0;
      const reviewThisTurn = state.turnRequirePlanApproval ?? state.requirePlanApproval;
      if (
        reviewThisTurn ||
        (turn.interactiveMode && (unconfigured.length > 0 || needsOptionalGooglePrompt))
      ) {
        const callbackUrl = formatSupabaseAuthCallbackUrl(state.supabaseProjectId);
        emit(
          "AWAITING_PLAN_APPROVAL",
          unconfigured.length > 0 && !reviewThisTurn
            ? `Change plan requires environment variable(s) (${unconfigured.map((s) => s.name).join(", ")}). Provide them below to continue.`
            : needsOptionalGooglePrompt && !reviewThisTurn
              ? `Google Login can be auto-configured in Supabase. Enter optional Client ID & Secret below (Authorized Redirect URI: ${callbackUrl}), or leave blank to use Email + Password only.`
              : "Change plan ready for your review. Approve, edit, or revise before modifying code.",
        );
        await flushAll("OK");
        return { state };
      }
      state.planApproved = true;
    } else {
      emit("PLAN", "Applying approved follow-up plan...");
    }

    const activeSpec = finalizeSpec(
      AppSpecSchema.parse(
        state.appSpec ?? { appName: "nextai-app", summary: turn.prompt, routes: DEFAULT_SPEC_ROUTES },
      ),
    );
    state.appSpec = activeSpec;
    state.planApproved = true;

    // S10 / MD6 + C1: typed confirmation for risky SQL and unrequested model removals, whatever the review mode.
    if (!state.confirmDestructive) {
      const pendingSql = buildDestructiveSqlConfirmation(
        activeSpec.sqlMigration,
        "The planned SQL migration contains destructive or non-allowlisted statements.",
      );
      if (pendingSql) {
        state.pendingConfirmation = pendingSql;
        emit("AWAITING_CONFIRMATION", pendingSql.reason);
        await flushAll("OK");
        return { state };
      }
      if (activeSpec.prismaSchema.trim()) {
        const currentSchema = await sandbox.readFile("prisma/schema.prisma").catch(() => "");
        const requestText = [
          turn.prompt,
          ...Object.values(state.clarificationAnswers ?? {}),
        ].join("\n");
        const unrequested = diffPrismaModels(currentSchema, activeSpec.prismaSchema).removed.filter(
          (m) => !promptRequestsModelRemoval(requestText, m),
        );
        if (unrequested.length > 0) {
          const confirmation = buildModelRemovalConfirmation(unrequested);
          state.pendingConfirmation = confirmation;
          emit("AWAITING_CONFIRMATION", confirmation.reason);
          await flushAll("OK");
          return { state };
        }
      }
    }

    await turn.beginMutation();
    const envManifest = buildAppRuntimeEnvManifest(state.envKeys, activeSpec.envSpecs);
    const resolvedUiPolicy = await this.resolveGoogleOAuthUiPolicy(
      uiPolicy,
      turn.runtimeEnv ?? {},
      sandbox,
    );
    const currentDesignHash = designHash(state.design);
    const provisioned = await this.provisionWorkspace({
      sandbox,
      state,
      appSpec: activeSpec,
      effectiveEnv: turn.runtimeEnv ?? {},
      emit,
      phase: "GENERATE_CODE",
      // H5: only when the design changed since the last turn that applied one.
      writeDesign: currentDesignHash !== lastAppliedDesignHash(state.conversationTurns),
      migrationSlug: turn.prompt,
      signal: turn.signal,
    });
    if (provisioned.schemaChanged) turn.markSchemaChanged();

    const migration = provisioned.migration;
    if (migration && !migration.duplicate && turn.supabaseToken && state.supabaseProjectId) {
      try {
        await runSupabaseSql(turn.supabaseToken, state.supabaseProjectId, migration.sql, {
          allowDestructive: state.confirmDestructive,
        });
        state.migrationApplied = true;
        emit("GENERATE_CODE", `Applied SQL migration ${migration.path}.`);
      } catch (migErr) {
        state.migrationApplied = false;
        state.migrationError = redactConnectionSecrets(errorText(migErr));
        emit("GENERATE_CODE", `Migration warning: ${state.migrationError}`);
      }
    }

    turn.checkBudget();
    emit("GENERATE_CODE", `Applying follow-up edit: "${turn.prompt.slice(0, 80)}"...`);
    const files = toModelFileList(await sandbox.listFiles());
    const pkgWarning =
      provisioned.failedPackages.length > 0
        ? `\n\n<package_install_warnings>\nThese planned packages failed to install and must NOT be imported unless fixed via \`installPackage\`:\n${provisioned.failedPackages.map((p) => `- ${p}`).join("\n")}\n</package_install_warnings>`
        : "";
    const context = await turn.codebaseContext();
    const compactActiveSpec = {
      ...activeSpec,
      ...(activeSpec.prismaSchema ? { prismaSchema: "[see prisma/schema.prisma in codebase_context]" } : {}),
      ...(activeSpec.sqlMigration ? { sqlMigration: "[already provisioned to supabase/migrations]" } : {}),
    };
    const featureToolContext = buildToolContext(turn.runtimeEnv ?? {}, activeSpec, state.assets);
    const provisionedChanges =
      provisioned.schemaChanged || Boolean(provisioned.migration && !provisioned.migration.duplicate);
    const loop = await runToolLoop({
      router: this.router,
      telemetry: this.telemetry,
      role: "coder",
      usageKind: "LLM_CODER",
      spanPrefix: "coder",
      phase: "GENERATE_CODE",
      parentSpanId: tracker.spanId(),
      state,
      sandbox,
      maxSteps: this.config.maxStepsPerPhase,
      maxLoopContextChars: this.config.maxLoopContextChars,
      deadlineMs: Math.min(Date.now() + this.config.phaseBudgetsMs.generateMs, turn.hardDeadlineMs),
      hardDeadlineMs: turn.hardDeadlineMs,
      mutation: provisionedChanges ? "nudge" : "require",
      signal: turn.signal,
      uiPolicy: resolvedUiPolicy,
      toolContext: featureToolContext,
      onStreamChunk: turn.onStreamChunk,
      onTool: (name, path) => emit("GENERATE_CODE", path ? `Tool: ${name} ${path}` : `Tool: ${name}`),
      verifyBeforeFinish: async () => {
        const fast = await verifySandbox(sandbox, activeSpec.routes, {
          apiRoutes: activeSpec.apiRoutes,
          signal: turn.signal,
          uiPolicy: resolvedUiPolicy,
          guardOnly: true,
        });
        return fast.passed ? null : fast.logs.slice(0, 3_000);
      },
      messages: [
        {
          role: "system",
          content: buildCoderSystemPrompt({
            agentsMd,
            designSummary,
            envManifest,
            maxToolCallsPerPhase: this.config.maxStepsPerPhase,
            appSpec: activeSpec,
            mode: "iterate",
            googleOAuthEnabled: resolvedUiPolicy.googleOAuthEnabled,
          }),
        },
        {
          role: "user",
          content: `Follow-up Request: <user_prompt>\n${turn.prompt}\n</user_prompt>${answersBlock}${turn.memoryBlock}${context ? `\n\n${context}` : ""}${pkgWarning}\n\nApproved Updated AppSpec:\n${JSON.stringify(compactActiveSpec, null, 2)}\n\nExisting Files:\n${files.join("\n")}`,
        },
      ],
    });
    state.checkpoints.push(await sandbox.gitCheckpoint("chk-iterate"));

    turn.markBuild();
    await runVerifyAndRepairLoop({
      router: this.router,
      telemetry: this.telemetry,
      config: this.config,
      state,
      sandbox,
      appSpec: activeSpec,
      agentsMd,
      envManifest,
      designSummary,
      emit,
      checkBudget: turn.checkBudget,
      hardDeadlineMs: turn.hardDeadlineMs,
      allowDestructiveSql: () =>
        destructiveSqlAllowed(sandbox, state.confirmDestructive, turn.baseCheckpoint, lastCheckpoint(state)),
      signal: turn.signal,
      uiPolicy: resolvedUiPolicy,
      toolContext: featureToolContext,
      onStreamChunk: turn.onStreamChunk,
    });

    return this.finishFollowUpTurn(turn, {
      mode: "iterate",
      summaryFallback: activeSpec.summary,
      finalMessage: loop.finalMessage,
      routes: activeSpec.routes,
      designHash: currentDesignHash,
      startServer: true,
    });
  }
}

export { GateInfrastructureError, RepairExhaustedError } from "./repair-loop";
