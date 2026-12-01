import { z } from "zod";
import { detectDestructiveIntent } from "./guardrails";
import type { MultiModelRouter } from "./router";

export const DesignPreferencesSchema = z.object({
  themeMode: z.enum(["light", "dark", "system"]).default("system"),
  palettePreset: z
    .enum([
      "modern-slate",
      "midnight-amber",
      "ocean-blue",
      "emerald-forest",
      "rose-editorial",
      "custom",
    ])
    .default("modern-slate"),
  primaryColor: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/)
    .optional(),
  accentColor: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/)
    .optional(),
  backgroundColor: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/)
    .optional(),
  surfaceColor: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/)
    .optional(),
  styleMood: z
    .enum(["minimal", "saas", "editorial", "playful", "brutalist"])
    .default("minimal"),
  fontStyle: z.enum(["sans", "serif", "mono"]).default("sans"),
});

export type DesignPreferences = z.infer<typeof DesignPreferencesSchema>;

export interface ResolvedPaletteTokens {
  themeMode: "light" | "dark" | "system";
  preset: string;
  styleMood: string;
  fontStyle: string;
  background: string;
  surface: string;
  foreground: string;
  muted: string;
  primary: string;
  accent: string;
  border: string;
}

const PALETTE_PRESETS: Record<
  Exclude<DesignPreferences["palettePreset"], "custom">,
  {
    light: Omit<ResolvedPaletteTokens, "themeMode" | "preset" | "styleMood" | "fontStyle">;
    dark: Omit<ResolvedPaletteTokens, "themeMode" | "preset" | "styleMood" | "fontStyle">;
  }
> = {
  "modern-slate": {
    light: {
      background: "#FFFFFF",
      surface: "#F8FAFC",
      foreground: "#0F172A",
      muted: "#64748B",
      primary: "#0F172A",
      accent: "#2563EB",
      border: "#E2E8F0",
    },
    dark: {
      background: "#09090B",
      surface: "#18181B",
      foreground: "#FAFAFA",
      muted: "#A1A1AA",
      primary: "#FAFAFA",
      accent: "#3B82F6",
      border: "#27272A",
    },
  },
  "midnight-amber": {
    light: {
      background: "#FFFDF7",
      surface: "#FEF9E7",
      foreground: "#141413",
      muted: "#6B675E",
      primary: "#D97706",
      accent: "#FFC900",
      border: "#E7DFC6",
    },
    dark: {
      background: "#08090B",
      surface: "#0F1115",
      foreground: "#F5F3EF",
      muted: "#9CA3AF",
      primary: "#FFC900",
      accent: "#F59E0B",
      border: "#1B1E24",
    },
  },
  "ocean-blue": {
    light: {
      background: "#F8FBFF",
      surface: "#EFF6FF",
      foreground: "#0C1B33",
      muted: "#526582",
      primary: "#0284C7",
      accent: "#0EA5E9",
      border: "#DBEAFE",
    },
    dark: {
      background: "#06111F",
      surface: "#0B1D33",
      foreground: "#F0F9FF",
      muted: "#94A3B8",
      primary: "#38BDF8",
      accent: "#0EA5E9",
      border: "#1E3A5F",
    },
  },
  "emerald-forest": {
    light: {
      background: "#F9FCFA",
      surface: "#ECFDF5",
      foreground: "#06281E",
      muted: "#4B6B5F",
      primary: "#059669",
      accent: "#10B981",
      border: "#D1FAE5",
    },
    dark: {
      background: "#051410",
      surface: "#0B221B",
      foreground: "#ECFDF5",
      muted: "#86EFAC",
      primary: "#10B981",
      accent: "#34D399",
      border: "#164234",
    },
  },
  "rose-editorial": {
    light: {
      background: "#FFF9FA",
      surface: "#FFF1F2",
      foreground: "#2A0A12",
      muted: "#7A4B57",
      primary: "#E11D48",
      accent: "#FB7185",
      border: "#FFE4E6",
    },
    dark: {
      background: "#13070B",
      surface: "#1F0D14",
      foreground: "#FFF1F2",
      muted: "#FDA4AF",
      primary: "#FB7185",
      accent: "#F43F5E",
      border: "#3B1824",
    },
  },
};

export function resolvePaletteTokens(design?: Partial<DesignPreferences>): ResolvedPaletteTokens {
  const parsed = DesignPreferencesSchema.parse(design ?? {});
  const presetKey = parsed.palettePreset === "custom" ? "modern-slate" : parsed.palettePreset;
  const mode = parsed.themeMode === "dark" ? "dark" : "light";
  const base = PALETTE_PRESETS[presetKey][mode];

  return {
    themeMode: parsed.themeMode,
    preset: parsed.palettePreset,
    styleMood: parsed.styleMood,
    fontStyle: parsed.fontStyle,
    background: parsed.backgroundColor ?? base.background,
    surface: parsed.surfaceColor ?? base.surface,
    foreground: base.foreground,
    muted: base.muted,
    primary: parsed.primaryColor ?? base.primary,
    accent: parsed.accentColor ?? base.accent,
    border: base.border,
  };
}

export interface ClarifyingQuestion {
  id: string;
  question: string;
  why: string;
  type: "choice" | "text" | "secrets";
  options?: string[];
  envKeys?: string[];
  defaultValue?: string;
}

export interface PendingConfirmation {
  id: string;
  action: string;
  severity: "high" | "critical";
  reason: string;
  impactSummary: string;
  requiredPhrase: string;
  matchedSignals: string[];
}

export type PreflightOutcome =
  | { status: "PROCEED" }
  | { status: "NEEDS_CONFIRMATION"; confirmation: PendingConfirmation }
  | { status: "NEEDS_CLARIFICATION"; questions: ClarifyingQuestion[] };

const LLMQuestionsSchema = z.object({
  questions: z
    .array(
      z.object({
        id: z.string(),
        question: z.string(),
        why: z.string(),
        options: z.array(z.string()).max(4).optional(),
      }),
    )
    .max(2),
});

export async function analyzePreflight(params: {
  prompt: string;
  envKeys: string[];
  hasSupabase: boolean;
  hasDbConnectionCredentials?: boolean;
  supabaseProjectName?: string;
  clarificationAnswers?: Record<string, string>;
  confirmDestructive?: boolean;
  interactiveMode?: boolean;
  router?: MultiModelRouter;
}): Promise<PreflightOutcome> {
  // 1. Always enforce destructive confirmation gate regardless of interactiveMode
  const destructive = detectDestructiveIntent(params.prompt);
  if (destructive.isDestructive && !params.confirmDestructive) {
    return {
      status: "NEEDS_CONFIRMATION",
      confirmation: {
        id: `confirm-${crypto.randomUUID().slice(0, 8)}`,
        action: "DESTRUCTIVE_DATABASE_OR_PROJECT_OPERATION",
        severity: "critical",
        reason: destructive.reason ?? "Potentially destructive command detected.",
        impactSummary: params.hasSupabase
          ? `Connected Supabase database (${params.supabaseProjectName ?? "selected project"}) and/or generated destructive endpoints/SQL could permanently delete data or tables.`
          : "The prompt requests deleting/wiping database tables, schemas, or project data.",
        requiredPhrase: "CONFIRM DELETE",
        matchedSignals: destructive.matches,
      },
    };
  }

  const dbPasswordQuestion: ClarifyingQuestion | null =
    params.interactiveMode && params.hasSupabase && !params.hasDbConnectionCredentials
      ? {
          id: "supabase_db_password",
          question: `Enter the Postgres database password for Supabase project "${params.supabaseProjectName ?? "selected project"}"`,
          why: "Used strictly to build DATABASE_URL / DIRECT_URL in sandbox .env.local for Prisma 7 server queries. Never saved in next-amber's DB.",
          type: "secrets",
          envKeys: ["SUPABASE_DB_PASSWORD"],
        }
      : null;

  // 2. Skip general clarifying questions if non-interactive or already answered,
  //    but still require Supabase DB password when a Supabase project is attached without credentials.
  if (!params.interactiveMode) {
    return { status: "PROCEED" };
  }
  if (params.clarificationAnswers) {
    if (dbPasswordQuestion) {
      return { status: "NEEDS_CLARIFICATION", questions: [dbPasswordQuestion] };
    }
    return { status: "PROCEED" };
  }

  const questions: ClarifyingQuestion[] = dbPasswordQuestion ? [dbPasswordQuestion] : [];
  const lower = params.prompt.toLowerCase();
  const envSet = new Set(params.envKeys);

  // Storage / Asset upload ambiguity
  const mentionsUpload = /\b(upload|s3|bucket|avatar|file\s+upload|image\s+upload|pdf|attachment|media\s+library)\b/i.test(
    lower,
  );
  const hasS3Keys =
    envSet.has("AWS_S3_BUCKET") || envSet.has("S3_BUCKET") || envSet.has("AWS_ACCESS_KEY_ID");
  const mentionsStorageChoice = /\b(supabase\s+storage|aws\s+s3|s3\s+bucket|cloudinary|uploadthing)\b/i.test(
    lower,
  );
  if (mentionsUpload && !hasS3Keys && !mentionsStorageChoice) {
    questions.push({
      id: "asset_storage",
      question: "Which asset storage backend should file/image uploads use?",
      why: "Prevents the agent from guessing between Supabase Storage and AWS S3 or inventing mismatched env var names.",
      type: "secrets",
      options: [
        "Supabase Storage (Recommended — uses connected Supabase)",
        "AWS S3 (provide S3 credentials below)",
        "Local metadata / URL-only placeholder",
      ],
      envKeys: ["AWS_REGION", "AWS_S3_BUCKET", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
      defaultValue: "Supabase Storage (Recommended — uses connected Supabase)",
    });
  }

  // Auth / Access ambiguity
  const mentionsAuth = /\b(auth|login|signup|sign\s+in|dashboard|admin|account|private|multi-?user)\b/i.test(
    lower,
  );
  const specifiesAuth = /\b(magic\s+link|otp|email\s+and\s+password|oauth|google\s+login|no\s+auth|public)\b/i.test(
    lower,
  );
  if (mentionsAuth && !specifiesAuth) {
    questions.push({
      id: "auth_flow",
      question: "How should authentication and data access work?",
      why: "Determines Supabase RLS policies, login routes, and src/proxy.ts protection rules.",
      type: "choice",
      options: [
        "Email + Password via Supabase Auth (Recommended)",
        "Magic Link (Email OTP)",
        "Public read access + Authenticated admin writes",
      ],
      defaultValue: "Email + Password via Supabase Auth (Recommended)",
    });
  }

  // Payments ambiguity
  const mentionsBilling = /\b(stripe|payment|checkout|subscription|billing|pricing\s+checkout)\b/i.test(
    lower,
  );
  if (mentionsBilling && !envSet.has("STRIPE_SECRET_KEY")) {
    questions.push({
      id: "billing_config",
      question: "Stripe keys are not configured yet. How should checkout/billing be built?",
      why: "Avoids runtime crashes when STRIPE_SECRET_KEY is absent.",
      type: "secrets",
      options: [
        "Build full Stripe API routes with graceful test-mode fallback (Recommended)",
        "Provide Stripe env keys now",
      ],
      envKeys: ["STRIPE_SECRET_KEY", "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY", "STRIPE_WEBHOOK_SECRET"],
      defaultValue: "Build full Stripe API routes with graceful test-mode fallback (Recommended)",
    });
  }

  // Very short / underspecified prompt
  const wordCount = params.prompt.trim().split(/\s+/).filter(Boolean).length;
  if (wordCount < 8 && questions.length < 2) {
    questions.push({
      id: "core_requirements",
      question: "Your prompt is brief — what are the 2-3 must-have user flows or pages?",
      why: "Reduces wasted code generation iterations on a vague spec.",
      type: "text",
      defaultValue: "Landing page, main interactive workspace, and API persistence.",
    });
  }

  // Optional fast LLM check for extra domain ambiguity (only if deterministic found <= 1 question)
  if (params.router && questions.length <= 1 && wordCount >= 8) {
    try {
      const llmRes = await params.router.generateJSON({
        role: "triage",
        schema: LLMQuestionsSchema,
        timeoutMs: 8_000,
        messages: [
          {
            role: "system",
            content:
              "You are a pre-flight requirements analyst for a Next.js 16 + Supabase builder. Output JSON `{ questions: [...] }` with 0 to 2 ONLY genuinely critical missing questions (such as missing third-party service choice or unclear user roles). If the prompt is already clear enough, return `{ \"questions\": [] }`.",
          },
          {
            role: "user",
            content: `Prompt: ${params.prompt}\nSupabase connected: ${params.hasSupabase}\nConfigured env keys: ${params.envKeys.join(", ") || "none"}`,
          },
        ],
      });
      for (const q of llmRes.data.questions) {
        if (!questions.some((existing) => existing.id === q.id) && questions.length < 3) {
          questions.push({
            id: q.id,
            question: q.question,
            why: q.why,
            type: q.options && q.options.length > 0 ? "choice" : "text",
            options: q.options,
          });
        }
      }
    } catch {
      // Offline or no API key — deterministic questions already cover core ambiguities
    }
  }

  if (questions.length > 0) {
    return { status: "NEEDS_CLARIFICATION", questions };
  }

  return { status: "PROCEED" };
}
