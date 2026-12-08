"use client";

import { memo, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  Check,
  Database,
  Eye,
  EyeOff,
  HelpCircle,
  ImagePlus,
  KeyRound,
  Palette,
  Sparkles,
  X,
} from "lucide-react";
import { MIN_REPLAN_FEEDBACK_CHARS } from "@/lib/types";

export interface HitlDesignPreferences {
  themeMode?: "light" | "dark" | "system";
  palettePreset?:
    | "modern-slate"
    | "midnight-amber"
    | "ocean-blue"
    | "emerald-forest"
    | "rose-editorial"
    | "custom";
  styleMood?: "minimal" | "saas" | "editorial" | "playful" | "brutalist";
  primaryColor?: string;
  accentColor?: string;
  backgroundColor?: string;
}

export interface HitlAssetUpload {
  filename: string;
  base64: string;
  mimeType: string;
}

export interface HitlClarifyingQuestion {
  id: string;
  question: string;
  why: string;
  type: "choice" | "text" | "secrets" | "design" | "asset";
  options?: string[];
  envKeys?: string[];
  defaultValue?: string;
}

export interface HitlPendingConfirmation {
  id: string;
  action: string;
  severity: "high" | "critical";
  reason: string;
  impactSummary: string;
  requiredPhrase: string;
  matchedSignals: string[];
}

export type HitlEnvVarValueType = "secret" | "public" | "url" | "string" | "number" | "boolean";

export interface HitlEnvVarSpec {
  name: string;
  valueType: HitlEnvVarValueType;
  required?: boolean;
  description?: string;
  example?: string;
}

export interface HitlAppSpec {
  appName: string;
  summary: string;
  routes: string[];
  apiRoutes: string[];
  dbTables: string[];
  prismaSchema: string;
  storageBuckets: string[];
  sqlMigration: string;
  envSpecs?: HitlEnvVarSpec[];
  packages: string[];
  implementationPlan: string[];
}

function splitList(text: string, sep: string): string[] {
  return text
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

const PALETTE_PRESETS = [
  { id: "modern-slate", label: "Modern Slate", swatches: ["#FFFFFF", "#0F172A", "#2563EB"] },
  { id: "midnight-amber", label: "Midnight Amber", swatches: ["#08090B", "#0F1115", "#FFC900"] },
  { id: "ocean-blue", label: "Ocean Blue", swatches: ["#F8FBFF", "#0284C7", "#0EA5E9"] },
  { id: "emerald-forest", label: "Emerald", swatches: ["#F9FCFA", "#059669", "#10B981"] },
  { id: "rose-editorial", label: "Rose Editorial", swatches: ["#FFF9FA", "#E11D48", "#FB7185"] },
  { id: "custom", label: "Custom Hex", swatches: ["#111827", "#6366F1", "#EC4899"] },
] as const;

export const DbSetupBannerCard = memo(function DbSetupBannerCard({
  submittingDb,
  onOpenPopup,
  onSkipDb,
}: {
  submittingDb: boolean;
  onOpenPopup: () => void;
  onSkipDb: () => void;
}) {
  return (
    <div className="rounded-xl border border-[#FFC900]/45 bg-[#0F1115] p-4 space-y-3 font-sans">
      <div className="flex items-start gap-2.5">
        <Database className="w-4 h-4 text-[#FFC900] shrink-0 mt-0.5" />
        <div>
          <p className="text-xs font-semibold text-[#F5F3EF]">
            Step 1: Connect Database
          </p>
          <p className="text-xs text-neutral-400 mt-1">
            Select a Supabase project + enter your DB password (encrypted at rest via
            AES-256-GCM), paste custom Postgres credentials, or skip DB.
          </p>
        </div>
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={onOpenPopup}
          className="flex-1 py-2 px-3 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 transition"
        >
          Open Database Popup
        </button>
        <button
          type="button"
          onClick={onSkipDb}
          disabled={submittingDb}
          className="py-2 px-3 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-neutral-300 hover:text-white transition"
        >
          Skip DB
        </button>
      </div>
    </div>
  );
});

export const DestructiveConfirmCard = memo(function DestructiveConfirmCard({
  confirmation,
  confirmPhrase,
  submittingConfirm,
  onChangePhrase,
  onConfirm,
}: {
  confirmation: HitlPendingConfirmation;
  confirmPhrase: string;
  submittingConfirm: boolean;
  onChangePhrase: (val: string) => void;
  onConfirm: (confirmed: boolean) => void;
}) {
  const phraseMatches = confirmPhrase.trim() === confirmation.requiredPhrase;
  return (
    <div className="rounded-xl border border-rose-500/50 bg-[#0F1115] p-4 space-y-3 font-sans">
      <div className="flex items-start gap-2">
        <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
        <div>
          <p className="text-xs font-semibold text-rose-300">
            Destructive Action Requires Explicit Confirmation
          </p>
          <p className="text-xs text-neutral-300 mt-1">{confirmation.impactSummary}</p>
        </div>
      </div>
      <div className="text-[11px] text-neutral-400">
        Type <code className="text-[#FFC900]">{confirmation.requiredPhrase}</code> to proceed:
      </div>
      <input
        type="text"
        value={confirmPhrase}
        onChange={(e) => onChangePhrase(e.target.value)}
        placeholder={confirmation.requiredPhrase}
        aria-label={`Type ${confirmation.requiredPhrase} to confirm`}
        autoComplete="off"
        spellCheck={false}
        className="w-full px-3 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-[#F5F3EF] focus:outline-none focus:border-rose-400"
      />
      {confirmPhrase.trim().length > 0 && !phraseMatches && (
        <p className="text-[11px] text-rose-300">
          The text must match <code>{confirmation.requiredPhrase}</code> exactly.
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={submittingConfirm || !phraseMatches}
          onClick={() => onConfirm(true)}
          className="flex-1 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white disabled:opacity-50"
        >
          Confirm &amp; Execute
        </button>
        <button
          type="button"
          disabled={submittingConfirm}
          onClick={() => onConfirm(false)}
          className="px-3 py-2 rounded-lg border border-[#1B1E24] text-xs text-neutral-300 hover:text-white"
        >
          Cancel
        </button>
      </div>
    </div>
  );
});

export const ClarifyingQuestionsCard = memo(function ClarifyingQuestionsCard({
  pendingFollowUpMode,
  questions,
  answers,
  clarifySiteName,
  clarifyDesign,
  clarifyAssets,
  logoMode,
  clarifyEnvVars,
  revealedSecrets,
  submittingClarify,
  onSubmit,
  onChangeAnswer,
  onChangeSiteName,
  onChangeDesign,
  onChangeLogoMode,
  onLogoUpload,
  onClearAssets,
  onChangeEnvVar,
  onToggleRevealSecret,
}: {
  pendingFollowUpMode: boolean;
  questions: HitlClarifyingQuestion[];
  answers: Record<string, string>;
  clarifySiteName: string;
  clarifyDesign: HitlDesignPreferences;
  clarifyAssets: HitlAssetUpload[];
  logoMode: "auto" | "upload";
  clarifyEnvVars: Record<string, string>;
  revealedSecrets: Record<string, boolean>;
  submittingClarify: boolean;
  onSubmit: (e: FormEvent) => void;
  onChangeAnswer: (qId: string, val: string) => void;
  onChangeSiteName: (val: string) => void;
  onChangeDesign: (updater: (prev: HitlDesignPreferences) => HitlDesignPreferences) => void;
  onChangeLogoMode: (mode: "auto" | "upload") => void;
  onLogoUpload: (files: FileList | null) => void;
  onClearAssets: () => void;
  onChangeEnvVar: (envKey: string, val: string) => void;
  onToggleRevealSecret: (envKey: string) => void;
}) {
  return (
    <form
      onSubmit={onSubmit}
      className="rounded-xl border border-[#FFC900]/45 bg-[#0F1115] p-4 space-y-4 font-sans"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-[#FFC900]">
          <HelpCircle className="w-4 h-4 shrink-0" />
          <span>{pendingFollowUpMode ? "Follow-Up Clarifications" : "Brand & Feature Questions"}</span>
        </div>
        <span className="text-[11px] text-neutral-400">{questions.length} question(s)</span>
      </div>

      {questions.map((q) => (
        <div key={q.id} className="space-y-2 border-t border-[#1B1E24] pt-3 first:border-t-0 first:pt-0">
          <label className="block text-xs font-semibold text-[#F5F3EF]">{q.question}</label>
          <p className="text-[11px] text-neutral-400 leading-relaxed">{q.why}</p>

          {q.id === "site_name" && (
            <input
              type="text"
              value={clarifySiteName}
              onChange={(e) => {
                onChangeSiteName(e.target.value);
                onChangeAnswer(q.id, e.target.value);
              }}
              placeholder={q.defaultValue || "e.g. Acme Studio"}
              className="w-full px-3 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
            />
          )}

          {q.type === "design" && (
            <div className="space-y-3 rounded-lg border border-[#1B1E24] bg-[#08090B] p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-neutral-400 flex items-center gap-1">
                  <Palette className="w-3.5 h-3.5 text-[#FFC900]" />
                  Theme Mode
                </span>
                <div className="flex gap-1">
                  {(["system", "light", "dark"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => onChangeDesign((prev) => ({ ...prev, themeMode: m }))}
                      className={`px-2 py-1 rounded text-[11px] capitalize border ${
                        clarifyDesign.themeMode === m
                          ? "border-[#FFC900] bg-[#FFC900]/15 text-[#FFC900]"
                          : "border-[#1B1E24] text-neutral-400 hover:text-white"
                      }`}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="text-[11px] text-neutral-400 block">Color Palette</span>
                <div className="grid grid-cols-2 gap-1.5">
                  {PALETTE_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() =>
                        onChangeDesign((prev) => ({ ...prev, palettePreset: preset.id }))
                      }
                      className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-left text-[11px] ${
                        clarifyDesign.palettePreset === preset.id
                          ? "border-[#FFC900] bg-[#FFC900]/10 text-[#F5F3EF]"
                          : "border-[#1B1E24] bg-[#0F1115] text-neutral-300 hover:border-neutral-700"
                      }`}
                    >
                      <span className="flex -space-x-1 shrink-0">
                        {preset.swatches.map((hex) => (
                          <span
                            key={hex}
                            className="w-3 h-3 rounded-full border border-black/40"
                            style={{ backgroundColor: hex }}
                          />
                        ))}
                      </span>
                      <span className="truncate">{preset.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              {clarifyDesign.palettePreset === "custom" && (
                <div className="grid grid-cols-3 gap-2 pt-1">
                  {(
                    [
                      { label: "Primary", key: "primaryColor" },
                      { label: "Accent", key: "accentColor" },
                      { label: "Background", key: "backgroundColor" },
                    ] as const
                  ).map((c) => (
                    <label
                      key={c.key}
                      className="flex items-center gap-1.5 text-[10px] text-neutral-300 bg-[#0F1115] border border-[#1B1E24] rounded px-2 py-1"
                    >
                      <input
                        type="color"
                        value={clarifyDesign[c.key] ?? "#2563EB"}
                        onChange={(e) =>
                          onChangeDesign((prev) => ({ ...prev, [c.key]: e.target.value }))
                        }
                        className="w-4 h-4 bg-transparent border-0 cursor-pointer"
                      />
                      <span>{c.label}</span>
                    </label>
                  ))}
                </div>
              )}

              <div className="space-y-1.5">
                <span className="text-[11px] text-neutral-400 block">Visual Style</span>
                <div className="flex flex-wrap gap-1.5">
                  {(["minimal", "saas", "editorial", "playful", "brutalist"] as const).map(
                    (mood) => (
                      <button
                        key={mood}
                        type="button"
                        onClick={() => onChangeDesign((prev) => ({ ...prev, styleMood: mood }))}
                        className={`px-2.5 py-1 rounded text-[11px] capitalize border ${
                          clarifyDesign.styleMood === mood
                            ? "border-[#FFC900] bg-[#FFC900]/15 text-[#FFC900]"
                            : "border-[#1B1E24] text-neutral-400 hover:text-white"
                        }`}
                      >
                        {mood}
                      </button>
                    ),
                  )}
                </div>
              </div>
            </div>
          )}

          {q.type === "asset" && (
            <div className="space-y-2 rounded-lg border border-[#1B1E24] bg-[#08090B] p-3">
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    onChangeLogoMode("auto");
                    onChangeAnswer(q.id, "auto-generate-svg");
                  }}
                  className={`px-2.5 py-2 rounded-lg border text-[11px] flex items-center justify-center gap-1.5 ${
                    logoMode === "auto"
                      ? "border-[#FFC900] bg-[#FFC900]/15 text-[#FFC900]"
                      : "border-[#1B1E24] text-neutral-300"
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  Auto-create SVG
                </button>

                <label
                  className={`px-2.5 py-2 rounded-lg border text-[11px] flex items-center justify-center gap-1.5 cursor-pointer ${
                    logoMode === "upload"
                      ? "border-[#FFC900] bg-[#FFC900]/15 text-[#FFC900]"
                      : "border-[#1B1E24] text-neutral-300 hover:border-neutral-600"
                  }`}
                >
                  <ImagePlus className="w-3.5 h-3.5" />
                  Upload Logo
                  <input
                    type="file"
                    accept="image/*,.svg"
                    className="sr-only"
                    onChange={(e) => onLogoUpload(e.target.files)}
                  />
                </label>
              </div>

              {logoMode === "upload" && clarifyAssets[0] && (
                <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-300 bg-[#0F1115] px-2.5 py-1.5 rounded border border-[#1B1E24]">
                  <span className="truncate">{clarifyAssets[0].filename} ready</span>
                  <button
                    type="button"
                    onClick={onClearAssets}
                    className="text-neutral-400 hover:text-white"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>
          )}

          {q.type === "choice" && q.options && (
            <div className="space-y-1.5">
              {q.options.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => onChangeAnswer(q.id, opt)}
                  className={`w-full text-left px-3 py-2 rounded-lg border text-xs flex items-center justify-between gap-2 transition ${
                    answers[q.id] === opt
                      ? "border-[#FFC900] bg-[#FFC900]/15 text-[#FFC900]"
                      : "border-[#1B1E24] bg-[#08090B] text-neutral-300 hover:border-neutral-600"
                  }`}
                >
                  <span>{opt}</span>
                  {answers[q.id] === opt && <Check className="w-3.5 h-3.5 shrink-0" />}
                </button>
              ))}
            </div>
          )}

          {q.type === "text" && q.id !== "site_name" && (
            <input
              type="text"
              value={answers[q.id] ?? ""}
              onChange={(e) => onChangeAnswer(q.id, e.target.value)}
              placeholder={q.defaultValue ?? "Your answer..."}
              className="w-full px-3 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
            />
          )}

          {q.type === "secrets" &&
            (q.envKeys ?? []).map((envKey) => {
              const revealed = Boolean(revealedSecrets[envKey]);
              return (
                <div key={envKey} className="space-y-1">
                  <span className="text-[11px] font-mono text-neutral-300 flex items-center gap-1">
                    <KeyRound className="w-3 h-3 text-[#FFC900]" />
                    {envKey}
                  </span>
                  <div className="relative flex items-center">
                    <input
                      type={revealed ? "text" : "password"}
                      autoComplete="new-password"
                      value={clarifyEnvVars[envKey] ?? ""}
                      onChange={(e) => {
                        onChangeEnvVar(envKey, e.target.value);
                        onChangeAnswer(q.id, "provided");
                      }}
                      placeholder={`Enter ${envKey}`}
                      className="w-full pl-3 pr-9 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                    />
                    <button
                      type="button"
                      aria-pressed={revealed}
                      aria-label={revealed ? `Hide ${envKey}` : `Show ${envKey}`}
                      onClick={() => onToggleRevealSecret(envKey)}
                      className="absolute right-2.5 text-neutral-400 hover:text-white"
                    >
                      {revealed ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>
              );
            })}
        </div>
      ))}

      <button
        type="submit"
        disabled={submittingClarify}
        className="w-full py-2.5 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 disabled:opacity-50 transition"
      >
        {submittingClarify ? "Planning Architecture..." : "Continue to Plan →"}
      </button>
    </form>
  );
});

export const PlanApprovalCard = memo(function PlanApprovalCard({
  pendingFollowUpMode,
  pendingFollowUpPrompt,
  editedPlan,
  configuredEnvKeys = [],
  planEnvVars,
  revealedPlanSecrets,
  planFeedback,
  replanning,
  submittingPlan,
  onChangePlan,
  onChangePlanEnvVar,
  onToggleRevealPlanSecret,
  onChangeFeedback,
  onReplan,
  onApprove,
}: {
  pendingFollowUpMode: boolean;
  pendingFollowUpPrompt?: string;
  editedPlan: HitlAppSpec;
  configuredEnvKeys?: string[];
  planEnvVars: Record<string, string>;
  revealedPlanSecrets: Record<string, boolean>;
  planFeedback: string;
  replanning: boolean;
  submittingPlan: boolean;
  onChangePlan: (updater: (prev: HitlAppSpec | null) => HitlAppSpec | null) => void;
  onChangePlanEnvVar: (name: string, value: string) => void;
  onToggleRevealPlanSecret: (name: string) => void;
  onChangeFeedback: (val: string) => void;
  onReplan: (e: FormEvent) => void;
  onApprove: (approved: boolean) => void;
}) {
  const configuredSet = new Set(configuredEnvKeys);
  const envSpecs = editedPlan.envSpecs ?? [];
  // Raw text is kept while typing and only split into lists for the plan (W5); the parent
  // remounts this card (key) when the server sends a new plan.
  const [showSteps] = useState(editedPlan.implementationPlan.length > 0);
  const [stepsText, setStepsText] = useState(editedPlan.implementationPlan.join("\n"));
  const [routesText, setRoutesText] = useState(editedPlan.routes.join(", "));
  const [tablesText, setTablesText] = useState(editedPlan.dbTables.join(", "));
  const feedbackTooShort = planFeedback.trim().length < MIN_REPLAN_FEEDBACK_CHARS;

  return (
    <div className="rounded-xl border border-[#FFC900]/50 bg-[#0F1115] p-4 space-y-3 font-sans">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-semibold text-[#FFC900]">
            {pendingFollowUpMode
              ? "Plan Mode: Review Change Plan"
              : "Plan Mode: Review Architecture Plan"}
          </p>
          <p className="text-[11px] text-neutral-400 mt-0.5">
            {pendingFollowUpPrompt
              ? `Request: "${pendingFollowUpPrompt}"`
              : "Inspect routes, Prisma models, and steps before code generation."}
          </p>
        </div>
        <span className="text-[10px] px-2 py-0.5 rounded bg-[#FFC900]/15 text-[#FFC900] border border-[#FFC900]/30 shrink-0">
          {editedPlan.appName}
        </span>
      </div>

      <p className="text-xs text-neutral-200 leading-relaxed">{editedPlan.summary}</p>

      {showSteps && (
        <div className="space-y-1">
          <span className="text-[11px] font-medium text-neutral-400">
            Implementation Steps (one per line)
          </span>
          <textarea
            rows={Math.min(7, Math.max(3, stepsText.split("\n").length))}
            value={stepsText}
            onChange={(e) => {
              const text = e.target.value;
              setStepsText(text);
              onChangePlan((prev) =>
                prev ? { ...prev, implementationPlan: splitList(text, "\n") } : prev,
              );
            }}
            className="w-full px-2.5 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-[11px] text-[#F5F3EF] leading-relaxed focus:outline-none focus:border-[#FFC900]"
          />
        </div>
      )}

      <div className="grid grid-cols-2 gap-2 text-[11px]">
        <div className="space-y-1">
          <span className="text-neutral-400">Pages / Routes</span>
          <input
            type="text"
            aria-label="Pages / Routes (comma separated)"
            value={routesText}
            onChange={(e) => {
              const text = e.target.value;
              setRoutesText(text);
              onChangePlan((prev) => (prev ? { ...prev, routes: splitList(text, ",") } : prev));
            }}
            className="w-full px-2 py-1.5 rounded border border-[#1B1E24] bg-[#08090B] text-[11px] font-mono text-[#F5F3EF]"
          />
        </div>
        <div className="space-y-1">
          <span className="text-neutral-400">DB Models</span>
          <input
            type="text"
            aria-label="DB Models (comma separated)"
            value={tablesText}
            onChange={(e) => {
              const text = e.target.value;
              setTablesText(text);
              onChangePlan((prev) => (prev ? { ...prev, dbTables: splitList(text, ",") } : prev));
            }}
            className="w-full px-2 py-1.5 rounded border border-[#1B1E24] bg-[#08090B] text-[11px] font-mono text-[#F5F3EF]"
          />
        </div>
      </div>

      {editedPlan.prismaSchema.trim() && (
        <details className="rounded-lg border border-[#1B1E24] bg-[#08090B] p-2">
          <summary className="text-[11px] text-neutral-300 cursor-pointer select-none">
            Edit Prisma 7 Schema
          </summary>
          <textarea
            rows={8}
            value={editedPlan.prismaSchema}
            onChange={(e) =>
              onChangePlan((prev) => (prev ? { ...prev, prismaSchema: e.target.value } : prev))
            }
            className="mt-2 w-full px-2 py-1.5 rounded border border-[#1B1E24] bg-[#0F1115] text-[11px] font-mono text-[#F5F3EF]"
          />
        </details>
      )}

      {envSpecs.length > 0 && (
        <fieldset className="rounded-lg border border-[#FFC900]/30 bg-[#08090B] p-3 space-y-2.5">
          <legend className="px-1.5 text-[11px] font-semibold text-[#FFC900] inline-flex items-center gap-1.5">
            <KeyRound className="w-3.5 h-3.5" />
            Environment Vault (Name : Value)
          </legend>
          <p className="text-[11px] text-neutral-400">
            AI declared these typed keys for your planned architecture. Values are encrypted at rest
            with AES-256-GCM before sandbox injection.
          </p>

          <div className="space-y-3">
            {envSpecs.map((spec) => {
              const inputId = `plan-env-${spec.name}`;
              const descId = `plan-env-desc-${spec.name}`;
              const isConfigured = configuredSet.has(spec.name);
              const isSecret = spec.valueType === "secret";
              const revealed = Boolean(revealedPlanSecrets[spec.name]);
              const val = planEnvVars[spec.name] ?? "";
              const typePlaceholder =
                spec.example ||
                (spec.valueType === "url"
                  ? "https://example.com"
                  : spec.valueType === "number"
                    ? "100"
                    : spec.valueType === "public"
                      ? `Enter public value for ${spec.name}`
                      : `Enter ${spec.valueType} value`);

              return (
                <div
                  key={spec.name}
                  className="rounded-lg border border-[#1B1E24] bg-[#0F1115] p-2.5 space-y-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <label
                      htmlFor={inputId}
                      className="text-[11px] font-mono font-medium text-[#F5F3EF] flex items-center gap-1.5"
                    >
                      <span>{spec.name}</span>
                      <span className="text-neutral-500" aria-hidden="true">
                        :
                      </span>
                      {spec.required && !isConfigured && (
                        <span className="text-rose-400 font-sans font-semibold">
                          * Required
                        </span>
                      )}
                    </label>
                    <div className="flex items-center gap-1.5">
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-neutral-300 font-mono">
                        {spec.valueType}
                      </span>
                      {isConfigured ? (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-950/60 border border-emerald-500/35 text-emerald-300">
                          Configured (leave blank to keep)
                        </span>
                      ) : !spec.required ? (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-neutral-900 border border-[#1B1E24] text-neutral-400">
                          Optional (fallback if blank)
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {spec.description && (
                    <p id={descId} className="text-[11px] text-neutral-400 leading-snug">
                      {spec.description}
                    </p>
                  )}

                  {spec.valueType === "boolean" ? (
                    <select
                      id={inputId}
                      value={val}
                      aria-required={Boolean(spec.required && !isConfigured)}
                      aria-describedby={spec.description ? descId : undefined}
                      onChange={(e) => onChangePlanEnvVar(spec.name, e.target.value)}
                      className="w-full px-2.5 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs font-mono text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
                    >
                      <option value="">
                        {isConfigured ? "Keep current value" : "Not set (use default fallback)"}
                      </option>
                      <option value="true">true</option>
                      <option value="false">false</option>
                    </select>
                  ) : isSecret ? (
                    <div className="relative flex items-center">
                      <input
                        id={inputId}
                        type={revealed ? "text" : "password"}
                        autoComplete="new-password"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        aria-required={Boolean(spec.required && !isConfigured)}
                        aria-describedby={spec.description ? descId : undefined}
                        value={val}
                        onChange={(e) => onChangePlanEnvVar(spec.name, e.target.value)}
                        placeholder={isConfigured ? "•••••••• (leave blank to keep)" : typePlaceholder}
                        className="w-full pl-2.5 pr-9 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs font-mono text-[#F5F3EF] placeholder:text-neutral-600 focus:outline-none focus:border-[#FFC900]"
                      />
                      <button
                        type="button"
                        aria-pressed={revealed}
                        aria-label={revealed ? `Hide ${spec.name}` : `Show ${spec.name}`}
                        onClick={() => onToggleRevealPlanSecret(spec.name)}
                        className="absolute right-2.5 p-1 text-neutral-400 hover:text-white"
                      >
                        {revealed ? (
                          <EyeOff className="w-3.5 h-3.5" />
                        ) : (
                          <Eye className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  ) : (
                    <input
                      id={inputId}
                      type={
                        spec.valueType === "url"
                          ? "url"
                          : spec.valueType === "number"
                            ? "number"
                            : "text"
                      }
                      step={spec.valueType === "number" ? "any" : undefined}
                      inputMode={spec.valueType === "number" ? "decimal" : undefined}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-required={Boolean(spec.required && !isConfigured)}
                      aria-describedby={spec.description ? descId : undefined}
                      value={val}
                      onChange={(e) => onChangePlanEnvVar(spec.name, e.target.value)}
                      placeholder={isConfigured ? "(configured — enter value to replace)" : typePlaceholder}
                      className="w-full px-2.5 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs font-mono text-[#F5F3EF] placeholder:text-neutral-600 focus:outline-none focus:border-[#FFC900]"
                    />
                  )}
                </div>
              );
            })}
          </div>
        </fieldset>
      )}

      <form onSubmit={onReplan} className="flex gap-1.5 pt-1">
        <input
          type="text"
          value={planFeedback}
          onChange={(e) => onChangeFeedback(e.target.value)}
          placeholder="Request change to plan (e.g. add admin role)"
          className="flex-1 px-2.5 py-1.5 rounded-lg border border-[#1B1E24] bg-[#08090B] text-[11px] text-[#F5F3EF] focus:outline-none focus:border-[#FFC900]"
        />
        <button
          type="submit"
          disabled={replanning || feedbackTooShort}
          title={feedbackTooShort ? `Enter at least ${MIN_REPLAN_FEEDBACK_CHARS} characters` : undefined}
          className="px-2.5 py-1.5 rounded-lg border border-[#1B1E24] bg-[#08090B] hover:border-[#FFC900] text-[11px] text-neutral-200 disabled:opacity-40"
        >
          {replanning ? "Revising..." : "Revise"}
        </button>
      </form>

      <div className="flex gap-2 pt-1">
        <button
          type="button"
          disabled={submittingPlan || replanning}
          onClick={() => onApprove(true)}
          className="flex-1 py-2.5 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 disabled:opacity-50 transition"
        >
          {submittingPlan
            ? "Starting..."
            : pendingFollowUpMode
              ? "Approve & Apply Changes →"
              : "Approve & Build App →"}
        </button>
        <button
          type="button"
          disabled={submittingPlan}
          onClick={() => onApprove(false)}
          className="px-3 py-2 rounded-lg border border-[#1B1E24] text-xs text-neutral-400 hover:text-white"
        >
          Cancel
        </button>
      </div>
    </div>
  );
});
