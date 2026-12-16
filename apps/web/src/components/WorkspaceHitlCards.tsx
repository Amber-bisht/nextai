"use client";

import { memo, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Copy,
  Eye,
  EyeOff,
  HelpCircle,
  ImagePlus,
  KeyRound,
  Palette,
  Sparkles,
  X,
} from "lucide-react";
import { SupabaseLogoIcon } from "@/components/BrandLogo";
import { getVariantPreviewColors, paletteLabel } from "@/components/ThemeStyleDialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { MIN_REPLAN_FEEDBACK_CHARS } from "@/lib/types";

export type PalettePresetId =
  | "modern-slate"
  | "midnight-amber"
  | "ocean-blue"
  | "emerald-forest"
  | "rose-editorial"
  | "custom";

export interface HitlThemeVariant {
  palettePreset: PalettePresetId;
  primaryColor?: string;
  accentColor?: string;
  backgroundColor?: string;
}

export interface HitlDesignPreferences {
  multiTheme?: boolean;
  themeMode?: "light" | "dark" | "system";
  palettePreset?: PalettePresetId;
  styleMood?: "minimal" | "saas" | "editorial" | "playful" | "brutalist";
  primaryColor?: string;
  accentColor?: string;
  backgroundColor?: string;
  lightTheme?: HitlThemeVariant;
  darkTheme?: HitlThemeVariant;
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

export const DbSetupBannerCard = memo(function DbSetupBannerCard({
  onOpenPopup,
}: {
  onOpenPopup: () => void;
}) {
  return (
    <Card size="sm" className="border-primary/45 ring-primary/30 bg-card font-sans">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-xs text-foreground">
          <SupabaseLogoIcon size={16} />
          Step 1: Connect Supabase
        </CardTitle>
        <CardDescription className="text-xs leading-relaxed">
          Connect Supabase for this project + enter your DB password (encrypted at rest via
          AES-256-GCM) for Postgres, Auth, and Storage.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Button type="button" size="sm" onClick={onOpenPopup} className="w-full">
          <SupabaseLogoIcon size={14} />
          Open Supabase Setup
        </Button>
      </CardContent>
    </Card>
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
    <Card size="sm" className="border-rose-500/50 ring-rose-500/35 bg-card font-sans">
      <CardHeader>
        <Alert variant="destructive" className="border-rose-500/30 bg-rose-950/30 p-2.5">
          <AlertTriangle className="w-4 h-4 text-rose-400" />
          <AlertTitle className="text-xs text-rose-300">
            Destructive Action Requires Explicit Confirmation
          </AlertTitle>
          <AlertDescription className="text-xs text-neutral-300">
            {confirmation.impactSummary}
          </AlertDescription>
        </Alert>
      </CardHeader>
      <CardContent className="space-y-2.5">
        <div className="text-[11px] text-muted-foreground">
          Type <code className="text-primary">{confirmation.requiredPhrase}</code> to proceed:
        </div>
        <Input
          type="text"
          value={confirmPhrase}
          onChange={(e) => onChangePhrase(e.target.value)}
          placeholder={confirmation.requiredPhrase}
          aria-label={`Type ${confirmation.requiredPhrase} to confirm`}
          autoComplete="off"
          spellCheck={false}
          className="h-9 bg-background text-xs focus-visible:border-rose-400"
        />
        {confirmPhrase.trim().length > 0 && !phraseMatches && (
          <p className="text-[11px] text-rose-300">
            The text must match <code>{confirmation.requiredPhrase}</code> exactly.
          </p>
        )}
      </CardContent>
      <CardFooter className="bg-transparent border-t-0 pt-0 flex gap-2">
        <Button
          type="button"
          variant="destructive"
          size="sm"
          disabled={submittingConfirm || !phraseMatches}
          onClick={() => onConfirm(true)}
          className="flex-1 bg-rose-600 text-white hover:bg-rose-500"
        >
          Confirm &amp; Execute
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={submittingConfirm}
          onClick={() => onConfirm(false)}
        >
          Cancel
        </Button>
      </CardFooter>
    </Card>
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
  onOpenDesignModal,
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
  onOpenDesignModal: () => void;
  onChangeLogoMode: (mode: "auto" | "upload") => void;
  onLogoUpload: (files: FileList | null) => void;
  onClearAssets: () => void;
  onChangeEnvVar: (envKey: string, val: string) => void;
  onToggleRevealSecret: (envKey: string) => void;
}) {
  const isMultiTheme = Boolean(clarifyDesign.multiTheme ?? clarifyDesign.themeMode === "system");
  const singleMode: "light" | "dark" = clarifyDesign.themeMode === "dark" ? "dark" : "light";
  const singleVariant: HitlThemeVariant = {
    palettePreset: clarifyDesign.palettePreset ?? "modern-slate",
    primaryColor: clarifyDesign.primaryColor,
    accentColor: clarifyDesign.accentColor,
    backgroundColor: clarifyDesign.backgroundColor,
  };
  const lightVariant: HitlThemeVariant = clarifyDesign.lightTheme ?? singleVariant;
  const darkVariant: HitlThemeVariant = clarifyDesign.darkTheme ?? {
    palettePreset:
      clarifyDesign.palettePreset && clarifyDesign.palettePreset !== "custom"
        ? clarifyDesign.palettePreset
        : "midnight-amber",
  };
  const singleColors = getVariantPreviewColors(singleVariant, singleMode);
  const lightColors = getVariantPreviewColors(lightVariant, "light");
  const darkColors = getVariantPreviewColors(darkVariant, "dark");

  return (
    <Card size="sm" className="border-primary/45 ring-primary/25 bg-card font-sans">
      <form onSubmit={onSubmit}>
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-xs text-primary">
              <HelpCircle className="w-4 h-4 shrink-0" />
              <span>{pendingFollowUpMode ? "Follow-Up Clarifications" : "Brand & Feature Questions"}</span>
            </CardTitle>
            <Badge variant="outline" className="text-[10px] text-muted-foreground">
              {questions.length} {questions.length === 1 ? "question" : "questions"}
            </Badge>
          </div>
          <CardDescription className="text-[11px] leading-relaxed">
            Personalize your app before generating the architecture plan.
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4 pt-2">
          {questions.map((q, idx) => (
            <div key={q.id} className="space-y-2">
              {idx > 0 && <Separator className="mb-4" />}
              <label className="block text-xs font-semibold text-foreground">{q.question}</label>
              <p className="text-[11px] text-muted-foreground leading-relaxed">{q.why}</p>

              {q.id === "site_name" && (
                <Input
                  type="text"
                  value={clarifySiteName}
                  onChange={(e) => {
                    onChangeSiteName(e.target.value);
                    onChangeAnswer(q.id, e.target.value);
                  }}
                  placeholder={q.defaultValue || "e.g. Acme Studio"}
                  className="h-9 bg-background text-xs"
                />
              )}

              {q.type === "design" && (
                <div className="rounded-xl border border-border bg-background p-3 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-foreground inline-flex items-center gap-1.5">
                      <Palette className="w-3.5 h-3.5 text-primary" />
                      {isMultiTheme
                        ? "Multi-Theme (Light + Dark)"
                        : `Single Theme (${singleMode === "dark" ? "Dark" : "Light"})`}
                    </span>
                    <Badge variant="outline" className="text-[10px] capitalize">
                      {clarifyDesign.styleMood === "saas"
                        ? "SaaS"
                        : clarifyDesign.styleMood ?? "minimal"}
                    </Badge>
                  </div>

                  {isMultiTheme ? (
                    <div className="grid grid-cols-2 gap-2 text-[11px]">
                      <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5">
                        <span className="flex -space-x-1 shrink-0">
                          {[lightColors.bg, lightColors.primary, lightColors.accent].map((hex) => (
                            <span
                              key={hex}
                              className="w-2.5 h-2.5 rounded-full border border-white/25"
                              style={{ backgroundColor: hex }}
                            />
                          ))}
                        </span>
                        <span className="truncate text-neutral-300">
                          Light: {paletteLabel(lightVariant.palettePreset)}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5">
                        <span className="flex -space-x-1 shrink-0">
                          {[darkColors.bg, darkColors.primary, darkColors.accent].map((hex) => (
                            <span
                              key={hex}
                              className="w-2.5 h-2.5 rounded-full border border-white/25"
                              style={{ backgroundColor: hex }}
                            />
                          ))}
                        </span>
                        <span className="truncate text-neutral-300">
                          Dark: {paletteLabel(darkVariant.palettePreset)}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-[11px]">
                      <span className="flex -space-x-1 shrink-0">
                        {[singleColors.bg, singleColors.primary, singleColors.accent].map((hex) => (
                          <span
                            key={hex}
                            className="w-3 h-3 rounded-full border border-white/25 ring-1 ring-black/40"
                            style={{ backgroundColor: hex }}
                          />
                        ))}
                      </span>
                      <span className="truncate text-neutral-200 font-medium">
                        {paletteLabel(singleVariant.palettePreset)}
                      </span>
                    </div>
                  )}

                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={onOpenDesignModal}
                    className="w-full h-8 text-xs border-primary/40 bg-primary/10 text-primary hover:bg-primary/20 hover:text-primary"
                  >
                    <Palette className="w-3.5 h-3.5" />
                    Choose Theme, Colors &amp; Style
                    <ArrowRight className="w-3.5 h-3.5" />
                  </Button>
                </div>
              )}

              {q.type === "asset" && (
                <div className="space-y-2 rounded-xl border border-border bg-background p-3">
                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        onChangeLogoMode("auto");
                        onChangeAnswer(q.id, "auto-generate-logo");
                      }}
                      className={`h-9 text-xs ${
                        logoMode === "auto"
                          ? "border-primary dark:border-primary bg-primary/15 dark:bg-primary/15 text-primary hover:text-primary ring-1 ring-primary/40"
                          : "bg-card text-neutral-300"
                      }`}
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      Auto-generate Logo
                    </Button>

                    <label
                      className={`h-9 px-3 rounded-lg border text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer transition ${
                        logoMode === "upload"
                          ? "border-primary bg-primary/15 text-primary"
                          : "border-border bg-card text-neutral-300 hover:bg-input/50"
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
                    <div className="flex items-center justify-between gap-2 text-xs text-neutral-200 bg-card px-2.5 py-2 rounded-lg border border-border">
                      <div className="flex items-center gap-2 min-w-0">
                        <img
                          src={`data:${clarifyAssets[0].mimeType};base64,${clarifyAssets[0].base64}`}
                          alt={clarifyAssets[0].filename}
                          className="w-6 h-6 rounded object-contain bg-background border border-border shrink-0"
                        />
                        <span className="truncate">{clarifyAssets[0].filename}</span>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        onClick={onClearAssets}
                        aria-label="Remove uploaded logo"
                      >
                        <X className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {q.type === "choice" && q.options && (
                <div className="space-y-1.5">
                  {q.options.map((opt) => (
                    <Button
                      key={opt}
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => onChangeAnswer(q.id, opt)}
                      className={`w-full justify-between px-3 py-2 h-auto text-xs ${
                        answers[q.id] === opt
                          ? "border-primary dark:border-primary bg-primary/15 dark:bg-primary/15 text-primary hover:text-primary ring-1 ring-primary/40"
                          : "bg-background text-neutral-300"
                      }`}
                    >
                      <span className="text-left whitespace-normal">{opt}</span>
                      {answers[q.id] === opt && <Check className="w-3.5 h-3.5 shrink-0" />}
                    </Button>
                  ))}
                </div>
              )}

              {q.type === "text" && q.id !== "site_name" && (
                <Input
                  type="text"
                  value={answers[q.id] ?? ""}
                  onChange={(e) => onChangeAnswer(q.id, e.target.value)}
                  placeholder={q.defaultValue ?? "Your answer..."}
                  className="h-9 bg-background text-xs"
                />
              )}

              {q.type === "secrets" &&
                (q.envKeys ?? []).map((envKey) => {
                  const revealed = Boolean(revealedSecrets[envKey]);
                  return (
                    <div key={envKey} className="space-y-1">
                      <span className="text-[11px] font-mono text-neutral-300 flex items-center gap-1">
                        <KeyRound className="w-3 h-3 text-primary" />
                        {envKey}
                      </span>
                      <div className="relative flex items-center">
                        <Input
                          type={revealed ? "text" : "password"}
                          autoComplete="new-password"
                          value={clarifyEnvVars[envKey] ?? ""}
                          onChange={(e) => {
                            onChangeEnvVar(envKey, e.target.value);
                            onChangeAnswer(q.id, "provided");
                          }}
                          placeholder={`Enter ${envKey}`}
                          className="h-9 pr-9 bg-background text-xs font-mono"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-pressed={revealed}
                          aria-label={revealed ? `Hide ${envKey}` : `Show ${envKey}`}
                          onClick={() => onToggleRevealSecret(envKey)}
                          className="absolute right-1.5 text-muted-foreground hover:text-foreground"
                        >
                          {revealed ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        </Button>
                      </div>
                    </div>
                  );
                })}
            </div>
          ))}
        </CardContent>

        <CardFooter className="bg-transparent border-t-0 pt-3">
          <Button type="submit" disabled={submittingClarify} className="w-full h-9 text-xs font-semibold">
            {submittingClarify ? "Planning Architecture..." : "Continue to Plan →"}
          </Button>
        </CardFooter>
      </form>
    </Card>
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
  onChangePlanEnvVar: (name: string, value: string) => void;
  onToggleRevealPlanSecret: (name: string) => void;
  onChangeFeedback: (val: string) => void;
  onReplan: (e: FormEvent) => void;
  onApprove: (approved: boolean) => void;
}) {
  const configuredSet = new Set(configuredEnvKeys);
  const envSpecs = editedPlan.envSpecs ?? [];
  const steps = editedPlan.implementationPlan ?? [];
  const routes = editedPlan.routes ?? [];
  const dbTables = editedPlan.dbTables ?? [];
  const feedbackTooShort = planFeedback.trim().length < MIN_REPLAN_FEEDBACK_CHARS;
  const [copiedCallbackUrl, setCopiedCallbackUrl] = useState(false);

  const handleCopyCallbackUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedCallbackUrl(true);
      setTimeout(() => setCopiedCallbackUrl(false), 2000);
    } catch {
      // Clipboard API unavailable
    }
  };

  return (
    <Card size="sm" className="border-primary/50 ring-primary/30 bg-card font-sans">
      <CardHeader>
        <div className="flex items-start justify-between gap-2">
          <div>
            <CardTitle className="text-xs text-primary">
              {pendingFollowUpMode ? "Review Change Plan" : "Review Architecture Plan"}
            </CardTitle>
            <CardDescription className="text-[11px] mt-0.5">
              {pendingFollowUpPrompt
                ? `Request: "${pendingFollowUpPrompt}"`
                : "Review the planned steps below, or ask for changes before building."}
            </CardDescription>
          </div>
          <Badge variant="outline" className="text-[10px] bg-primary/15 text-primary border-primary/30 shrink-0">
            {editedPlan.appName}
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="space-y-3">
        <p className="text-xs text-neutral-200 leading-relaxed">{editedPlan.summary}</p>

        {steps.length > 0 && (
          <div className="rounded-lg border border-border bg-background p-3 space-y-2">
            <span className="text-[11px] font-medium text-muted-foreground block">
              Build Steps
            </span>
            <ol className="space-y-1.5">
              {steps.map((stepText, idx) => (
                <li key={`${idx}-${stepText.slice(0, 24)}`} className="flex items-start gap-2 text-[11px] text-neutral-200 leading-relaxed">
                  <span className="w-4 h-4 rounded-full bg-card border border-border text-[10px] text-muted-foreground flex items-center justify-center shrink-0 mt-0.5 tabular-nums">
                    {idx + 1}
                  </span>
                  <span>{stepText}</span>
                </li>
              ))}
            </ol>
          </div>
        )}

        {(routes.length > 0 || dbTables.length > 0) && (
          <div className="rounded-lg border border-border bg-background p-3 space-y-2.5 text-[11px]">
            {routes.length > 0 && (
              <div className="space-y-1.5">
                <span className="text-muted-foreground block">Pages</span>
                <div className="flex flex-wrap gap-1.5">
                  {routes.map((route) => (
                    <Badge
                      key={route}
                      variant="outline"
                      className="h-5 px-2 text-[10px] font-mono bg-card text-neutral-200"
                    >
                      {route}
                    </Badge>
                  ))}
                </div>
              </div>
            )}

            {dbTables.length > 0 && (
              <div className="space-y-1.5">
                <span className="text-muted-foreground block">Database Models</span>
                <div className="flex flex-wrap gap-1.5">
                  {dbTables.map((table) => (
                    <Badge
                      key={table}
                      variant="outline"
                      className="h-5 px-2 text-[10px] font-mono bg-card text-emerald-300 border-emerald-500/30"
                    >
                      {table}
                    </Badge>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {editedPlan.prismaSchema.trim() && (
          <details className="rounded-lg border border-border bg-background p-2.5">
            <summary className="text-[11px] text-neutral-300 cursor-pointer select-none">
              View Database Schema
            </summary>
            <pre className="mt-2 max-h-48 overflow-y-auto rounded bg-card p-2.5 text-[11px] font-mono text-neutral-300 whitespace-pre-wrap break-words border border-border">
              {editedPlan.prismaSchema}
            </pre>
          </details>
        )}

        {envSpecs.length > 0 && (
          <fieldset className="rounded-lg border border-primary/30 bg-background p-3 space-y-2.5">
            <legend className="px-1.5 text-[11px] font-semibold text-primary inline-flex items-center gap-1.5">
              <KeyRound className="w-3.5 h-3.5" />
              Environment Vault (Name : Value)
            </legend>
            <p className="text-[11px] text-muted-foreground">
              AI declared these typed keys for your planned architecture. Values are encrypted at
              rest with AES-256-GCM before sandbox injection.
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
                    className="rounded-lg border border-border bg-card p-2.5 space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <label
                        htmlFor={inputId}
                        className="text-[11px] font-mono font-medium text-foreground flex items-center gap-1.5"
                      >
                        <span>{spec.name}</span>
                        <span className="text-muted-foreground" aria-hidden="true">
                          :
                        </span>
                        {spec.required && !isConfigured && (
                          <span className="text-rose-400 font-sans font-semibold">
                            * Required
                          </span>
                        )}
                      </label>
                      <div className="flex items-center gap-1.5">
                        <Badge variant="outline" className="h-4 px-1.5 text-[10px] font-mono">
                          {spec.valueType}
                        </Badge>
                        {isConfigured ? (
                          <Badge
                            variant="outline"
                            className="h-4 px-1.5 text-[10px] bg-emerald-950/60 border-emerald-500/35 text-emerald-300"
                          >
                            Configured (leave blank to keep)
                          </Badge>
                        ) : !spec.required ? (
                          <Badge variant="secondary" className="h-4 px-1.5 text-[10px] text-muted-foreground">
                            Optional (fallback if blank)
                          </Badge>
                        ) : null}
                      </div>
                    </div>

                    {spec.description && (
                      <p id={descId} className="text-[11px] text-muted-foreground leading-snug">
                        {spec.description}
                      </p>
                    )}

                    {spec.name === "SUPABASE_GOOGLE_CLIENT_ID" &&
                      (() => {
                        const cbMatch = spec.description?.match(/https:\/\/[^\s]+\/auth\/v1\/callback/);
                        if (!cbMatch) return null;
                        const callbackUrl = cbMatch[0];
                        return (
                          <div className="flex items-center justify-between gap-2 rounded border border-border/80 bg-background px-2.5 py-1.5 text-[11px]">
                            <div className="min-w-0 flex-1">
                              <span className="text-[10px] uppercase tracking-wider text-muted-foreground block">
                                Authorized Redirect URI (Google Cloud Console)
                              </span>
                              <code className="block truncate font-mono text-primary select-all">
                                {callbackUrl}
                              </code>
                            </div>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => handleCopyCallbackUrl(callbackUrl)}
                              className="h-7 px-2 text-[10px] gap-1 shrink-0"
                            >
                              {copiedCallbackUrl ? (
                                <>
                                  <Check className="w-3 h-3 text-emerald-400" />
                                  Copied
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3 h-3" />
                                  Copy URI
                                </>
                              )}
                            </Button>
                          </div>
                        );
                      })()}

                    {spec.valueType === "boolean" ? (
                      <Select
                        value={val || "__unset__"}
                        onValueChange={(nextVal) =>
                          onChangePlanEnvVar(spec.name, nextVal === "__unset__" ? "" : nextVal)
                        }
                      >
                        <SelectTrigger
                          id={inputId}
                          aria-required={Boolean(spec.required && !isConfigured)}
                          aria-describedby={spec.description ? descId : undefined}
                          className="w-full h-9 bg-background text-xs font-mono"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__unset__">
                            {isConfigured ? "Keep current value" : "Not set (use default fallback)"}
                          </SelectItem>
                          <SelectItem value="true">true</SelectItem>
                          <SelectItem value="false">false</SelectItem>
                        </SelectContent>
                      </Select>
                    ) : isSecret ? (
                      <div className="relative flex items-center">
                        <Input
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
                          className="h-9 pr-9 bg-background text-xs font-mono"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-pressed={revealed}
                          aria-label={revealed ? `Hide ${spec.name}` : `Show ${spec.name}`}
                          onClick={() => onToggleRevealPlanSecret(spec.name)}
                          className="absolute right-1.5 text-muted-foreground hover:text-foreground"
                        >
                          {revealed ? (
                            <EyeOff className="w-3.5 h-3.5" />
                          ) : (
                            <Eye className="w-3.5 h-3.5" />
                          )}
                        </Button>
                      </div>
                    ) : (
                      <Input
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
                        className="h-9 bg-background text-xs font-mono"
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </fieldset>
        )}

        <form onSubmit={onReplan} className="flex gap-1.5 pt-1">
          <Input
            type="text"
            value={planFeedback}
            onChange={(e) => onChangeFeedback(e.target.value)}
            placeholder="Request change to plan (e.g. add admin role)"
            className="h-8 flex-1 bg-background text-[11px]"
          />
          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={replanning || feedbackTooShort}
            title={feedbackTooShort ? `Enter at least ${MIN_REPLAN_FEEDBACK_CHARS} characters` : undefined}
            className="text-[11px]"
          >
            {replanning ? "Revising..." : "Revise"}
          </Button>
        </form>
      </CardContent>

      <CardFooter className="bg-transparent border-t-0 pt-0 flex gap-2">
        <Button
          type="button"
          disabled={submittingPlan || replanning}
          onClick={() => onApprove(true)}
          className="flex-1 h-9 text-xs font-semibold"
        >
          {submittingPlan
            ? "Starting..."
            : pendingFollowUpMode
              ? "Approve & Apply Changes →"
              : "Approve & Build App →"}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={submittingPlan}
          onClick={() => onApprove(false)}
          className="h-9 text-xs text-muted-foreground"
        >
          Cancel
        </Button>
      </CardFooter>
    </Card>
  );
});
