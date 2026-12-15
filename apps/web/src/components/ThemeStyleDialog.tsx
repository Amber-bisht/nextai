"use client";

import { memo, useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Layers,
  Moon,
  Palette,
  SlidersHorizontal,
  Sparkles,
  Sun,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ColorPicker } from "@/components/ui/color-picker";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type {
  HitlDesignPreferences,
  HitlThemeVariant,
  PalettePresetId,
} from "@/components/WorkspaceHitlCards";

export type ThemeWizardStep = "mode" | "colors" | "style";

export const THEME_PALETTES: Array<{
  id: Exclude<PalettePresetId, "custom">;
  label: string;
  light: { bg: string; surface: string; primary: string; accent: string; fg: string; border: string };
  dark: { bg: string; surface: string; primary: string; accent: string; fg: string; border: string };
}> = [
  {
    id: "modern-slate",
    label: "Modern Slate",
    light: { bg: "#FFFFFF", surface: "#F8FAFC", primary: "#0F172A", accent: "#2563EB", fg: "#0F172A", border: "#E2E8F0" },
    dark: { bg: "#09090B", surface: "#18181B", primary: "#FAFAFA", accent: "#3B82F6", fg: "#FAFAFA", border: "#27272A" },
  },
  {
    id: "midnight-amber",
    label: "Midnight Amber",
    light: { bg: "#FFFDF7", surface: "#FEF9E7", primary: "#D97706", accent: "#FFC900", fg: "#141413", border: "#E7DFC6" },
    dark: { bg: "#08090B", surface: "#0F1115", primary: "#FFC900", accent: "#F59E0B", fg: "#F5F3EF", border: "#1B1E24" },
  },
  {
    id: "ocean-blue",
    label: "Ocean Blue",
    light: { bg: "#F8FBFF", surface: "#EFF6FF", primary: "#0284C7", accent: "#0EA5E9", fg: "#0C1B33", border: "#DBEAFE" },
    dark: { bg: "#06111F", surface: "#0B1D33", primary: "#38BDF8", accent: "#0EA5E9", fg: "#F0F9FF", border: "#1E3A5F" },
  },
  {
    id: "emerald-forest",
    label: "Emerald",
    light: { bg: "#F9FCFA", surface: "#ECFDF5", primary: "#059669", accent: "#10B981", fg: "#06281E", border: "#D1FAE5" },
    dark: { bg: "#051410", surface: "#0B221B", primary: "#10B981", accent: "#34D399", fg: "#ECFDF5", border: "#164234" },
  },
  {
    id: "rose-editorial",
    label: "Rose Editorial",
    light: { bg: "#FFF9FA", surface: "#FFF1F2", primary: "#E11D48", accent: "#FB7185", fg: "#2A0A12", border: "#FFE4E6" },
    dark: { bg: "#13070B", surface: "#1F0D14", primary: "#FB7185", accent: "#F43F5E", fg: "#FFF1F2", border: "#3B1824" },
  },
];

export const STYLE_MOOD_OPTIONS: Array<{
  id: NonNullable<HitlDesignPreferences["styleMood"]>;
  label: string;
  tagline: string;
  radiusClass: string;
  borderClass: string;
}> = [
  {
    id: "minimal",
    label: "Minimal",
    tagline: "Airy whitespace, clean hairline borders, calm typography.",
    radiusClass: "rounded-md",
    borderClass: "border",
  },
  {
    id: "saas",
    label: "SaaS",
    tagline: "Structured dashboard cards, crisp metrics, sharp hierarchy.",
    radiusClass: "rounded-lg",
    borderClass: "border",
  },
  {
    id: "editorial",
    label: "Editorial",
    tagline: "Magazine contrast, bold headings, refined content pacing.",
    radiusClass: "rounded-sm",
    borderClass: "border",
  },
  {
    id: "playful",
    label: "Playful",
    tagline: "Soft rounded corners, friendly warmth, lively accent pills.",
    radiusClass: "rounded-2xl",
    borderClass: "border",
  },
  {
    id: "brutalist",
    label: "Brutalist",
    tagline: "Sharp corners, thick 2px borders, high-contrast grid blocks.",
    radiusClass: "rounded-none",
    borderClass: "border-2",
  },
];

export function paletteLabel(id?: PalettePresetId): string {
  if (id === "custom") return "Custom Colors";
  return THEME_PALETTES.find((p) => p.id === id)?.label ?? "Modern Slate";
}

export function getVariantPreviewColors(
  variant: HitlThemeVariant | undefined,
  mode: "light" | "dark",
): { bg: string; surface: string; primary: string; accent: string; fg: string; border: string } {
  const preset = variant?.palettePreset ?? "modern-slate";
  const base =
    THEME_PALETTES.find((p) => p.id === (preset === "custom" ? "modern-slate" : preset))?.[mode] ??
    THEME_PALETTES[0]![mode];
  if (preset !== "custom") return base;

  const bg = variant?.backgroundColor ?? base.bg;
  const r = parseInt(bg.slice(1, 3), 16);
  const g = parseInt(bg.slice(3, 5), 16);
  const b = parseInt(bg.slice(5, 7), 16);
  const isDarkBg = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.45;
  const fallbackMode = THEME_PALETTES[0]![isDarkBg ? "dark" : "light"];
  return {
    bg,
    surface: fallbackMode.surface,
    primary: variant?.primaryColor ?? fallbackMode.primary,
    accent: variant?.accentColor ?? fallbackMode.accent,
    fg: fallbackMode.fg,
    border: fallbackMode.border,
  };
}

const STEP_ITEMS: Array<{ id: ThemeWizardStep; num: number; label: string }> = [
  { id: "mode", num: 1, label: "Theme Mode" },
  { id: "colors", num: 2, label: "Colors" },
  { id: "style", num: 3, label: "Visual Style" },
];

function ColorColumn({
  title,
  mode,
  variant,
  onChange,
}: {
  title: string;
  mode: "light" | "dark";
  variant: HitlThemeVariant;
  onChange: (next: HitlThemeVariant) => void;
}) {
  const activePreset = variant.palettePreset ?? "modern-slate";
  const preview = getVariantPreviewColors(variant, mode);
  const defaultBg = mode === "dark" ? "#08090B" : "#FFFFFF";
  const defaultPrimary = mode === "dark" ? "#FFC900" : "#0F172A";
  const defaultAccent = mode === "dark" ? "#F59E0B" : "#2563EB";
  const Icon = mode === "dark" ? Moon : Sun;

  return (
    <div className="rounded-xl border border-border bg-background p-3.5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Icon className="w-3.5 h-3.5 text-primary" />
          {title}
        </span>
        <div
          className="flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px]"
          style={{
            backgroundColor: preview.bg,
            borderColor: preview.border,
            color: preview.fg,
          }}
        >
          <span
            className="w-2 h-2 rounded-full"
            style={{ backgroundColor: preview.primary }}
          />
          <span
            className="w-2 h-2 rounded-full"
            style={{ backgroundColor: preview.accent }}
          />
          <span className="font-medium">{paletteLabel(activePreset)}</span>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        {THEME_PALETTES.map((preset) => {
          const selected = activePreset === preset.id;
          const colors = preset[mode];
          return (
            <button
              key={preset.id}
              type="button"
              aria-pressed={selected}
              onClick={() =>
                onChange({
                  palettePreset: preset.id,
                  primaryColor: undefined,
                  accentColor: undefined,
                  backgroundColor: undefined,
                })
              }
              className={`flex items-center gap-2 rounded-lg border px-2.5 h-9 text-[11px] font-medium text-left transition cursor-pointer ${
                selected
                  ? "border-primary bg-primary/15 text-foreground ring-1 ring-primary/50"
                  : "border-border bg-card text-neutral-300 hover:border-neutral-600 hover:bg-accent/40"
              }`}
            >
              <span className="flex -space-x-1 shrink-0">
                {[colors.bg, colors.primary, colors.accent].map((hex) => (
                  <span
                    key={hex}
                    className="w-3 h-3 rounded-full border border-white/25 ring-1 ring-black/50"
                    style={{ backgroundColor: hex }}
                  />
                ))}
              </span>
              <span className="truncate flex-1">{preset.label}</span>
              {selected && <Check className="w-3.5 h-3.5 text-primary shrink-0" />}
            </button>
          );
        })}

        <button
          type="button"
          aria-pressed={activePreset === "custom"}
          onClick={() =>
            onChange({
              palettePreset: "custom",
              primaryColor: variant.primaryColor ?? defaultPrimary,
              accentColor: variant.accentColor ?? defaultAccent,
              backgroundColor: variant.backgroundColor ?? defaultBg,
            })
          }
          className={`flex items-center gap-2 rounded-lg border px-2.5 h-9 text-[11px] font-medium text-left transition cursor-pointer ${
            activePreset === "custom"
              ? "border-primary bg-primary/15 text-foreground ring-1 ring-primary/50"
              : "border-border bg-card text-neutral-300 hover:border-neutral-600 hover:bg-accent/40"
          }`}
        >
          <SlidersHorizontal className="w-3.5 h-3.5 text-primary shrink-0" />
          <span className="truncate flex-1">Custom Colors</span>
          {activePreset === "custom" && <Check className="w-3.5 h-3.5 text-primary shrink-0" />}
        </button>
      </div>

      {activePreset === "custom" && (
        <div className="space-y-2 rounded-lg border border-border bg-card/60 p-2.5">
          <ColorPicker
            inline
            label="Primary"
            value={variant.primaryColor ?? defaultPrimary}
            onChange={(hex) =>
              onChange({ ...variant, palettePreset: "custom", primaryColor: hex })
            }
          />
          <ColorPicker
            inline
            label="Accent"
            value={variant.accentColor ?? defaultAccent}
            onChange={(hex) =>
              onChange({ ...variant, palettePreset: "custom", accentColor: hex })
            }
          />
          <ColorPicker
            inline
            label="Background"
            value={variant.backgroundColor ?? defaultBg}
            onChange={(hex) =>
              onChange({ ...variant, palettePreset: "custom", backgroundColor: hex })
            }
          />
        </div>
      )}
    </div>
  );
}

export const ThemeStyleDialog = memo(function ThemeStyleDialog({
  open,
  value,
  onClose,
  onSave,
}: {
  open: boolean;
  value: HitlDesignPreferences;
  onClose: () => void;
  onSave: (next: HitlDesignPreferences) => void;
}) {
  const [step, setStep] = useState<ThemeWizardStep>("mode");
  const [draft, setDraft] = useState<HitlDesignPreferences>(value);

  useEffect(() => {
    if (open) {
      setDraft(value);
      setStep("mode");
    }
  }, [open, value]);

  const isMultiTheme = Boolean(draft.multiTheme ?? draft.themeMode === "system");
  const singleMode: "light" | "dark" = draft.themeMode === "dark" ? "dark" : "light";
  const singleVariant: HitlThemeVariant = {
    palettePreset: draft.palettePreset ?? "modern-slate",
    primaryColor: draft.primaryColor,
    accentColor: draft.accentColor,
    backgroundColor: draft.backgroundColor,
  };
  const lightVariant: HitlThemeVariant = draft.lightTheme ?? {
    palettePreset: draft.palettePreset ?? "modern-slate",
    primaryColor: draft.primaryColor,
    accentColor: draft.accentColor,
    backgroundColor: draft.backgroundColor,
  };
  const darkVariant: HitlThemeVariant = draft.darkTheme ?? {
    palettePreset:
      draft.palettePreset && draft.palettePreset !== "custom"
        ? draft.palettePreset
        : "midnight-amber",
  };

  const stepIdx = step === "mode" ? 0 : step === "colors" ? 1 : 2;
  const previewColors = isMultiTheme
    ? getVariantPreviewColors(darkVariant, "dark")
    : getVariantPreviewColors(singleVariant, singleMode);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent
        className={`${
          step === "colors" && isMultiTheme ? "sm:max-w-[44rem]" : "sm:max-w-[36rem]"
        } border-border bg-card p-6 gap-5 max-h-[90vh] overflow-y-auto`}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Palette className="w-4 h-4 text-primary" />
            Theme, Colors &amp; Visual Style
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            {step === "mode" &&
              "Step 1: Choose whether your app uses one fixed theme or supports Light + Dark mode."}
            {step === "colors" &&
              (isMultiTheme
                ? "Step 2: Pick or customize both your Light theme and Dark theme colors separately."
                : `Step 2: Pick a color palette or custom hex colors for your ${singleMode} theme.`)}
            {step === "style" &&
              "Step 3: Choose the overall layout style and feel for your generated interface."}
          </DialogDescription>
        </DialogHeader>

        {/* 3-Step Clickable Indicator */}
        <div className="flex items-center gap-2 text-[11px]">
          {STEP_ITEMS.map((s, idx) => {
            const active = stepIdx === idx;
            const passed = stepIdx > idx;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => setStep(s.id)}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border flex-1 min-w-0 transition cursor-pointer ${
                  active
                    ? "border-primary/60 bg-primary/15 text-primary font-medium"
                    : passed
                      ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                      : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                <span className="w-4 h-4 rounded-full border border-current/35 flex items-center justify-center text-[10px] shrink-0">
                  {passed ? <Check className="w-2.5 h-2.5" /> : s.num}
                </span>
                <span className="truncate">{s.label}</span>
              </button>
            );
          })}
        </div>

        {/* STEP 1: Simple Single Theme vs Multi-Theme */}
        {step === "mode" && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                type="button"
                aria-pressed={!isMultiTheme}
                onClick={() =>
                  setDraft((prev) => ({
                    ...prev,
                    multiTheme: false,
                    themeMode: prev.themeMode === "dark" ? "dark" : "light",
                  }))
                }
                className={`rounded-xl border p-4 text-left space-y-2 transition cursor-pointer ${
                  !isMultiTheme
                    ? "border-primary bg-primary/10 ring-1 ring-primary/50"
                    : "border-border bg-background hover:border-neutral-600"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <Sun className="w-4 h-4 text-primary" />
                    Simple Single Theme
                  </span>
                  {!isMultiTheme && <Check className="w-4 h-4 text-primary shrink-0" />}
                </div>
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  One consistent Light or Dark design across every page. Fastest and cleanest for
                  branded products.
                </p>
              </button>

              <button
                type="button"
                aria-pressed={isMultiTheme}
                onClick={() =>
                  setDraft((prev) => ({
                    ...prev,
                    multiTheme: true,
                    themeMode: "system",
                    lightTheme: prev.lightTheme ?? {
                      palettePreset: prev.palettePreset ?? "modern-slate",
                      primaryColor: prev.primaryColor,
                      accentColor: prev.accentColor,
                      backgroundColor: prev.backgroundColor,
                    },
                    darkTheme: prev.darkTheme ?? {
                      palettePreset:
                        prev.palettePreset && prev.palettePreset !== "custom"
                          ? prev.palettePreset
                          : "midnight-amber",
                    },
                  }))
                }
                className={`rounded-xl border p-4 text-left space-y-2 transition cursor-pointer ${
                  isMultiTheme
                    ? "border-primary bg-primary/10 ring-1 ring-primary/50"
                    : "border-border bg-background hover:border-neutral-600"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <Layers className="w-4 h-4 text-primary" />
                    Multi-Theme (Light + Dark)
                  </span>
                  {isMultiTheme && <Check className="w-4 h-4 text-primary shrink-0" />}
                </div>
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  Configure both Light and Dark themes separately and include a live Light/Dark
                  switcher for users.
                </p>
              </button>
            </div>

            {!isMultiTheme && (
              <div className="rounded-xl border border-border bg-background p-3.5 flex items-center justify-between gap-3">
                <div>
                  <p className="text-xs font-medium text-foreground">Choose Base Mode</p>
                  <p className="text-[11px] text-muted-foreground">
                    Will your single theme use a Light or Dark surface?
                  </p>
                </div>
                <div className="flex gap-1.5 shrink-0">
                  {(
                    [
                      { id: "light", label: "Light", Icon: Sun },
                      { id: "dark", label: "Dark", Icon: Moon },
                    ] as const
                  ).map(({ id, label, Icon }) => {
                    const selected = singleMode === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            multiTheme: false,
                            themeMode: id,
                          }))
                        }
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-3 h-8 text-xs font-medium transition cursor-pointer ${
                          selected
                            ? "border-primary bg-primary/15 text-primary ring-1 ring-primary/40"
                            : "border-border bg-card text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* STEP 2: Colors (1 Column for Single Theme, 2 Side-by-Side Columns for Multi-Theme) */}
        {step === "colors" && (
          <div className="space-y-3">
            {isMultiTheme && (
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  Pick Light and Dark color palettes independently:
                </span>
                <Badge
                  variant="outline"
                  className="text-[10px] border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                >
                  2 themes selected
                </Badge>
              </div>
            )}

            <div
              className={`grid gap-3 ${
                isMultiTheme ? "grid-cols-1 md:grid-cols-2" : "grid-cols-1"
              }`}
            >
              {isMultiTheme ? (
                <>
                  <ColorColumn
                    title="Light Theme"
                    mode="light"
                    variant={lightVariant}
                    onChange={(next) =>
                      setDraft((prev) => ({
                        ...prev,
                        multiTheme: true,
                        themeMode: "system",
                        palettePreset: next.palettePreset,
                        primaryColor: next.primaryColor,
                        accentColor: next.accentColor,
                        backgroundColor: next.backgroundColor,
                        lightTheme: next,
                        darkTheme: prev.darkTheme ?? darkVariant,
                      }))
                    }
                  />
                  <ColorColumn
                    title="Dark Theme"
                    mode="dark"
                    variant={darkVariant}
                    onChange={(next) =>
                      setDraft((prev) => ({
                        ...prev,
                        multiTheme: true,
                        themeMode: "system",
                        lightTheme: prev.lightTheme ?? lightVariant,
                        darkTheme: next,
                      }))
                    }
                  />
                </>
              ) : (
                <ColorColumn
                  title={`${singleMode === "dark" ? "Dark" : "Light"} Theme Palette`}
                  mode={singleMode}
                  variant={singleVariant}
                  onChange={(next) =>
                    setDraft((prev) => ({
                      ...prev,
                      multiTheme: false,
                      themeMode: singleMode,
                      palettePreset: next.palettePreset,
                      primaryColor: next.primaryColor,
                      accentColor: next.accentColor,
                      backgroundColor: next.backgroundColor,
                    }))
                  }
                />
              )}
            </div>
          </div>
        )}

        {/* STEP 3: Visual Style with Live Preview */}
        {step === "style" && (
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {STYLE_MOOD_OPTIONS.map((styleOpt) => {
                const selected = (draft.styleMood ?? "minimal") === styleOpt.id;
                return (
                  <button
                    key={styleOpt.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setDraft((prev) => ({ ...prev, styleMood: styleOpt.id }))}
                    className={`rounded-xl border p-3 text-left space-y-2.5 transition cursor-pointer ${
                      selected
                        ? "border-primary bg-primary/10 ring-1 ring-primary/50"
                        : "border-border bg-background hover:border-neutral-600"
                    }`}
                  >
                    {/* Live Mini Preview rendered with user's chosen colors + style geometry */}
                    <div
                      className={`p-2.5 space-y-2 ${styleOpt.radiusClass} ${styleOpt.borderClass}`}
                      style={{
                        backgroundColor: previewColors.bg,
                        borderColor: previewColors.border,
                        color: previewColors.fg,
                      }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className="h-2 w-12 rounded-full opacity-80"
                          style={{ backgroundColor: previewColors.fg }}
                        />
                        <span
                          className={`px-2 py-0.5 text-[9px] font-semibold ${styleOpt.radiusClass}`}
                          style={{
                            backgroundColor: previewColors.primary,
                            color: previewColors.bg,
                          }}
                        >
                          Action
                        </span>
                      </div>
                      <div
                        className={`p-2 flex items-center gap-2 ${styleOpt.radiusClass} ${styleOpt.borderClass}`}
                        style={{
                          backgroundColor: previewColors.surface,
                          borderColor: previewColors.border,
                        }}
                      >
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: previewColors.accent }}
                        />
                        <span
                          className="h-1.5 flex-1 rounded-full opacity-45"
                          style={{ backgroundColor: previewColors.fg }}
                        />
                      </div>
                    </div>

                    <div className="space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-foreground">
                          {styleOpt.label}
                        </span>
                        {selected && <Check className="w-3.5 h-3.5 text-primary shrink-0" />}
                      </div>
                      <p className="text-[11px] text-muted-foreground leading-snug">
                        {styleOpt.tagline}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <DialogFooter className="bg-transparent border-t-0 p-0 sm:justify-between items-center">
          {step === "mode" ? (
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              Cancel
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setStep(step === "style" ? "colors" : "mode")}
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back
            </Button>
          )}

          {step !== "style" ? (
            <Button
              type="button"
              onClick={() => setStep(step === "mode" ? "colors" : "style")}
            >
              {step === "mode" ? "Next: Select Colors" : "Next: Select Style"}
              <ArrowRight className="w-3.5 h-3.5" />
            </Button>
          ) : (
            <Button type="button" onClick={() => onSave(draft)}>
              <Sparkles className="w-3.5 h-3.5" />
              Save Theme &amp; Style
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
