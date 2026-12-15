import type {
  HitlAppSpec,
  HitlClarifyingQuestion,
  HitlDesignPreferences,
  HitlPendingConfirmation,
} from "@/components/WorkspaceHitlCards";
import type { ConversationTurnRecord } from "@/components/WorkspacePhase4Panels";

export interface ProjectRecord {
  id: string;
  name: string;
  prompt: string;
  runId: string;
  design?: HitlDesignPreferences;
  envKeys?: string[];
  assets?: string[];
  supabaseProjectId?: string;
  supabaseProjectName?: string;
  supabaseConnected?: boolean;
  githubRepoName?: string;
  githubVisibility?: "public" | "private";
  repoUrl?: string;
  vercelDeployUrl?: string;
  creditsUsed?: number;
  status: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface RunEvent {
  id?: string;
  timestamp: string;
  phase: string;
  message: string;
}

export interface RunStateSnapshot {
  id: string;
  traceId?: string;
  phase: string;
  sandboxState?: string;
  envKeys?: string[];
  design?: HitlDesignPreferences;
  assets?: string[];
  requirePlanApproval?: boolean;
  requireDbSetup?: boolean;
  dbSetupCompleted?: boolean;
  pendingFollowUpPrompt?: string;
  pendingFollowUpMode?: boolean;
  migrationApplied?: boolean;
  migrationError?: string;
  appSpec?: HitlAppSpec;
  clarifyingQuestions?: HitlClarifyingQuestion[];
  pendingConfirmation?: HitlPendingConfirmation;
  conversationTurns?: ConversationTurnRecord[];
  previewUrl?: string;
  error?: string;
  checkpoints?: string[];
  creditsUsed?: number;
  totalTokens?: number;
  events?: RunEvent[];
  snapshot?: {
    fileCount: number;
    pushedToGithub: boolean;
    githubRepoUrl?: string;
  };
}

/** Phases in which the harness is working and the user waits. */
export const ACTIVE_RUN_PHASES = new Set([
  "QUEUED",
  "PREFLIGHT",
  "PLAN",
  "PROVISION_DB",
  "BOOT_SANDBOX",
  "GENERATE_CODE",
  "GATE_CHECK",
  "REPAIR",
]);

export const TERMINAL_RUN_PHASES = new Set(["READY", "FAILED"]);

/** Server-side minimum lengths (apps/api/src/routes/runs.ts zod schemas). */
export const MIN_FOLLOW_UP_PROMPT_CHARS = 3;
export const MIN_REPLAN_FEEDBACK_CHARS = 2;
export const MIN_PROJECT_PROMPT_CHARS = 3;
