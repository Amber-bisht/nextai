import { z } from "zod";
import type { CompactedAttempt } from "./compaction";
import { ENV_KEY_RE, type EnvVarSpec } from "./guardrails";
import type { ClarifyingQuestion, DesignPreferences, PendingConfirmation } from "./preflight";
import type { AgentRole } from "./router";

export const EnvVarValueTypeSchema = z.enum([
  "secret",
  "public",
  "url",
  "string",
  "number",
  "boolean",
]);

export const EnvVarSpecSchema = z.object({
  name: z.string(),
  valueType: EnvVarValueTypeSchema.default("secret"),
  required: z.boolean().default(false),
  description: z.string().default(""),
  example: z.string().optional(),
});

export type PlannedEnvVarSpec = z.infer<typeof EnvVarSpecSchema>;

const PLATFORM_MANAGED_ENV_KEYS = new Set([
  "DATABASE_URL",
  "DIRECT_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_DB_PASSWORD",
]);

/**
 * Normalizes AI-planned `envSpecs`: enforces valid UPPER_SNAKE_CASE names,
 * strips platform-managed DB/Supabase keys, promotes `NEXT_PUBLIC_*` `"secret"`
 * fields to `"public"`, and deduplicates by key name.
 */
export function normalizePlannedEnvSpecs(specs?: EnvVarSpec[]): PlannedEnvVarSpec[] {
  if (!specs || specs.length === 0) return [];
  const seen = new Map<string, PlannedEnvVarSpec>();
  for (const spec of specs) {
    const name = String(spec.name ?? "").trim().toUpperCase();
    if (!ENV_KEY_RE.test(name) || PLATFORM_MANAGED_ENV_KEYS.has(name)) {
      continue;
    }
    const normalizedType =
      name.startsWith("NEXT_PUBLIC_") && spec.valueType === "secret"
        ? "public"
        : spec.valueType;
    const prev = seen.get(name);
    if (prev) {
      seen.set(name, {
        ...prev,
        required: Boolean(prev.required || spec.required),
        description: prev.description || spec.description?.trim() || "",
        example: prev.example ?? (spec.example?.trim() || undefined),
      });
    } else {
      seen.set(name, {
        name,
        valueType: normalizedType,
        required: Boolean(spec.required),
        description: spec.description?.trim() ?? "",
        example: spec.example?.trim() || undefined,
      });
    }
  }
  return Array.from(seen.values());
}

export function getUnconfiguredRequiredEnvSpecs(
  envSpecs: EnvVarSpec[] | undefined,
  envKeys: Iterable<string>,
): EnvVarSpec[] {
  if (!envSpecs || envSpecs.length === 0) return [];
  const configured = new Set(envKeys);
  return envSpecs.filter((spec) => Boolean(spec.required) && !configured.has(spec.name));
}

export const AppSpecSchema = z.object({
  appName: z.string(),
  summary: z.string(),
  routes: z.array(z.string()).min(1),
  apiRoutes: z.array(z.string()).default(["/api/health"]),
  dbTables: z.array(z.string()).default([]),
  prismaSchema: z.string().default(""),
  storageBuckets: z.array(z.string()).default([]),
  sqlMigration: z.string().default(""),
  envSpecs: z.array(EnvVarSpecSchema).default([]),
  packages: z.array(z.string()).default([]),
  implementationPlan: z.array(z.string()).default([]),
  /** Verifiable end-user feature requirements (route flows, seeding, UI actions). */
  featureChecklist: z.array(z.string()).optional(),
  /** Follow-up plans only: routes / API routes this change removes (merged away, then dropped). */
  removedRoutes: z.array(z.string()).optional(),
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

/**
 * `channel: "reset"` carries an empty `delta` and means: the model call for this
 * run/role is starting over, discard the partial streamed text.
 */
export interface StreamChunkEvent {
  runId: string;
  phase: RunPhase;
  role: AgentRole;
  channel: "content" | "tool_args" | "reset";
  delta: string;
  timestamp: string;
}

export type TurnMode = "initial" | "iterate" | "replan" | "ask" | "edit";

export interface ConversationTurn {
  id: string;
  timestamp: string;
  mode: TurnMode;
  prompt: string;
  summary: string;
  routes: string[];
  filesChanged: string[];
  checkpoint?: string;
  status: "READY" | "FAILED";
  creditsUsed: number;
  /** The reply of an "ask" turn. */
  answer?: string;
  /** Hash of the design preferences applied to `globals.css` as of this turn. */
  designHash?: string;
}

export interface UploadedAsset {
  filename: string;
  base64: string;
  mimeType?: string;
}

export interface RunState {
  id: string;
  traceId?: string;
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
  /** Single-use: authorizes destructive actions for the current turn only; cleared when a turn ends. */
  confirmDestructive?: boolean;
  requirePlanApproval?: boolean;
  /**
   * Per-turn plan-review override held while a follow-up is paused. In memory only
   * (not a persisted column): after an API restart the project default applies.
   */
  turnRequirePlanApproval?: boolean;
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
  conversationTurns?: ConversationTurn[];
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

export const MAX_RUN_EVENTS = 500;
export const MAX_CONVERSATION_TURNS = 25;

function trailingNumber(id: string | undefined): number {
  if (!id) return Number.NaN;
  const m = /-(\d+)$/.exec(id);
  return m ? Number(m[1]) : Number.NaN;
}

/**
 * Pushes an event with a monotonic id `${state.id}-${n}` (never reused, also after
 * trimming), keeps at most the last 500 events, and updates phase + lastActivityAt.
 */
export function appendRunEvent(state: RunState, phase: RunPhase, message: string): RunEvent {
  const lastN = trailingNumber(state.events[state.events.length - 1]?.id);
  const n = Math.max(state.events.length, Number.isFinite(lastN) ? lastN : 0) + 1;
  const evt: RunEvent = {
    id: `${state.id}-${n}`,
    timestamp: new Date().toISOString(),
    phase,
    message,
  };
  state.events.push(evt);
  if (state.events.length > MAX_RUN_EVENTS) {
    state.events.splice(0, state.events.length - MAX_RUN_EVENTS);
  }
  state.phase = phase;
  state.lastActivityAt = Date.now();
  return evt;
}

/** Turn ids stay unique after old turns are trimmed: max existing number + 1. */
export function nextTurnId(state: RunState): string {
  let max = 0;
  for (const t of state.conversationTurns ?? []) {
    const m = /^turn-(\d+)$/.exec(t.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `turn-${Math.max(max, state.conversationTurns?.length ?? 0) + 1}`;
}

export function appendConversationTurn(
  state: RunState,
  turn: Omit<ConversationTurn, "id" | "timestamp">,
): ConversationTurn {
  const full: ConversationTurn = { id: nextTurnId(state), timestamp: new Date().toISOString(), ...turn };
  const existing = state.conversationTurns ?? [];
  existing.push(full);
  state.conversationTurns =
    existing.length > MAX_CONVERSATION_TURNS ? existing.slice(-MAX_CONVERSATION_TURNS) : existing;
  return full;
}

export interface PhaseBudgets {
  /** One planner / clarifier / triage call (router deadline). */
  planMs: number;
  /** DB provisioning and planned package installs. */
  provisionMs: number;
  /** The coder loop of one turn. */
  generateMs: number;
  /** One fixer loop (per repair attempt). */
  repairAttemptMs: number;
  /** The read-only loop of an "ask" turn. */
  askMs: number;
}

export interface HarnessConfig {
  maxRepairRetries: number;
  /** Model steps per tool loop (one step may run several tool calls). */
  maxStepsPerPhase: number;
  /** @deprecated alias of `maxStepsPerPhase`, still accepted. */
  maxToolCallsPerPhase?: number;
  /** Overall cap for one turn (run / iterate), from turn start. */
  maxWallTimeMs: number;
  maxLoopContextChars: number;
  phaseBudgetsMs: PhaseBudgets;
  /** Model steps for an "ask" turn. */
  maxAskSteps: number;
}

export type HarnessConfigInput = Partial<Omit<HarnessConfig, "phaseBudgetsMs">> & {
  phaseBudgetsMs?: Partial<PhaseBudgets>;
};

export const DEFAULT_PHASE_BUDGETS: PhaseBudgets = {
  planMs: 150_000,
  provisionMs: 300_000,
  generateMs: 600_000,
  repairAttemptMs: 300_000,
  askMs: 120_000,
};

export const DEFAULT_CONFIG: HarnessConfig = {
  maxRepairRetries: 4,
  maxStepsPerPhase: 40,
  maxWallTimeMs: 1_200_000,
  // ~210K tokens headroom for 1M-context models while remaining safe for 256K fallbacks.
  maxLoopContextChars: 850_000,
  phaseBudgetsMs: DEFAULT_PHASE_BUDGETS,
  maxAskSteps: 8,
};

export function resolveHarnessConfig(input?: HarnessConfigInput): HarnessConfig {
  const steps = input?.maxStepsPerPhase ?? input?.maxToolCallsPerPhase ?? DEFAULT_CONFIG.maxStepsPerPhase;
  return {
    maxRepairRetries: input?.maxRepairRetries ?? DEFAULT_CONFIG.maxRepairRetries,
    maxStepsPerPhase: steps,
    maxToolCallsPerPhase: steps,
    maxWallTimeMs: input?.maxWallTimeMs ?? DEFAULT_CONFIG.maxWallTimeMs,
    maxLoopContextChars: input?.maxLoopContextChars ?? DEFAULT_CONFIG.maxLoopContextChars,
    phaseBudgetsMs: { ...DEFAULT_PHASE_BUDGETS, ...(input?.phaseBudgetsMs ?? {}) },
    maxAskSteps: input?.maxAskSteps ?? DEFAULT_CONFIG.maxAskSteps,
  };
}
