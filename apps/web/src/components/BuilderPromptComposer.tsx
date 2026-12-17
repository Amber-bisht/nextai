"use client";

import { useId } from "react";
import {
  ArrowUp,
  CalendarClock,
  Layers,
  LayoutGrid,
  ListChecks,
  Loader2,
  ShoppingBag,
  Users,
  Zap,
} from "lucide-react";
import { STARTER_CATEGORY_TILES, type StarterCategoryTile } from "@/lib/builder-templates";

const TILE_ICON: Record<string, typeof ShoppingBag> = {
  storefront: ShoppingBag,
  saas: LayoutGrid,
  booking: CalendarClock,
  portal: Users,
};

export function BuilderPromptComposer({
  value,
  onChange,
  onSubmit,
  requirePlanApproval,
  onTogglePlanApproval,
  submitting = false,
  error = null,
  placeholder = "Describe the app or product you want to build — pages, accounts, dashboard, payments...",
  submitLabel = "Build app",
  showStarterTiles = true,
  onSelectStarter,
}: {
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  requirePlanApproval: boolean;
  onTogglePlanApproval: (next: boolean) => void;
  submitting?: boolean;
  error?: string | null;
  placeholder?: string;
  submitLabel?: string;
  showStarterTiles?: boolean;
  onSelectStarter?: (tile: StarterCategoryTile) => void;
}) {
  const inputId = useId();
  const errorId = useId();
  const canSend = value.trim().length >= 3 && !submitting;

  return (
    <div className="w-full max-w-3xl mx-auto space-y-5">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!submitting) onSubmit();
        }}
        className="text-left"
      >
        <div className="rounded-[24px] border border-white/15 bg-[#14161D]/92 shadow-[0_24px_80px_rgba(0,0,0,0.68)] backdrop-blur-xl px-4 pt-4 pb-3 sm:px-5 sm:pt-5 sm:pb-3.5 transition focus-within:border-[#FFC900]/55 focus-within:shadow-[0_24px_90px_rgba(255,201,0,0.08)]">
          <label htmlFor={inputId} className="sr-only">
            Describe the product or full-stack app you want to build
          </label>
          <textarea
            id={inputId}
            rows={3}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              const native = e.nativeEvent as KeyboardEvent;
              if (e.key === "Enter" && !e.shiftKey) {
                if (native.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                if (!submitting) onSubmit();
              }
            }}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            placeholder={placeholder}
            className="w-full min-h-[76px] max-h-[200px] bg-transparent text-[15px] sm:text-base text-[#F5F3EF] placeholder:text-neutral-400 resize-none focus:outline-none leading-relaxed overflow-y-auto"
          />

          {/* Compact Bolt/Lovable-style bottom toolbar inside composer */}
          <div className="mt-3 pt-2.5 border-t border-white/[0.07] flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg bg-white/[0.04] border border-white/10 text-[11px] font-medium text-neutral-300">
                <Layers className="w-3.5 h-3.5 text-[#FFC900]" />
                <span>Full-Stack App</span>
              </span>
            </div>

            <div className="flex items-center gap-2">
              {/* Plan First vs Fast Build toggle */}
              <div
                role="group"
                aria-label="Build workflow mode"
                className="inline-flex items-center rounded-lg border border-white/10 bg-[#0C0E13] p-0.5 text-[11px]"
              >
                <button
                  type="button"
                  aria-pressed={requirePlanApproval}
                  onClick={() => onTogglePlanApproval(true)}
                  className={`inline-flex items-center gap-1 h-7 px-2.5 rounded-md transition ${
                    requirePlanApproval
                      ? "bg-[#1B1F2A] text-[#F5F3EF] font-medium shadow-xs"
                      : "text-neutral-400 hover:text-neutral-200"
                  }`}
                >
                  <ListChecks className="w-3 h-3 text-[#FFC900]" />
                  <span>Plan first</span>
                </button>
                <button
                  type="button"
                  aria-pressed={!requirePlanApproval}
                  onClick={() => onTogglePlanApproval(false)}
                  className={`inline-flex items-center gap-1 h-7 px-2.5 rounded-md transition ${
                    !requirePlanApproval
                      ? "bg-[#1B1F2A] text-[#F5F3EF] font-medium shadow-xs"
                      : "text-neutral-400 hover:text-neutral-200"
                  }`}
                >
                  <Zap className="w-3 h-3 text-emerald-400" />
                  <span>Fast build</span>
                </button>
              </div>

              <button
                type="submit"
                disabled={submitting}
                aria-label={submitLabel}
                className={`h-9 px-3.5 rounded-full inline-flex items-center gap-1.5 text-xs font-semibold transition disabled:opacity-50 ${
                  canSend
                    ? "bg-[#FFC900] text-[#08090B] hover:brightness-110 shadow-[0_0_24px_rgba(255,201,0,0.22)]"
                    : "bg-white/12 text-neutral-300 hover:bg-white/20"
                }`}
              >
                {submitting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <ArrowUp className="w-4 h-4" />
                )}
                <span className="hidden sm:inline">{submitting ? "Starting..." : submitLabel}</span>
              </button>
            </div>
          </div>
        </div>

        {error && (
          <p
            id={errorId}
            role="alert"
            className="mt-2.5 text-xs text-rose-300 bg-rose-950/75 border border-rose-500/35 rounded-xl px-3.5 py-2"
          >
            {error}
          </p>
        )}
      </form>

      {showStarterTiles && (
        <div className="flex flex-wrap items-center justify-center gap-2.5">
          {STARTER_CATEGORY_TILES.map((tile) => {
            const Icon = TILE_ICON[tile.id] ?? LayoutGrid;
            return (
              <button
                key={tile.id}
                type="button"
                onClick={() => {
                  onChange(tile.prompt);
                  onSelectStarter?.(tile);
                }}
                className="group inline-flex items-center gap-2 rounded-xl border border-white/10 bg-[#101218]/80 hover:border-[#FFC900]/45 hover:bg-[#171A23] px-3.5 py-2 text-xs font-medium text-neutral-300 hover:text-white transition"
              >
                <Icon className="w-3.5 h-3.5 text-neutral-400 group-hover:text-[#FFC900] transition" />
                <span>{tile.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
