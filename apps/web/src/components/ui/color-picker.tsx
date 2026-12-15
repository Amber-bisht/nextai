"use client";

import * as React from "react";
import { HexColorPicker } from "react-colorful";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";

const QUICK_SWATCHES = [
  "#2563EB",
  "#FFC900",
  "#10B981",
  "#E11D48",
  "#8B5CF6",
  "#0EA5E9",
  "#FFFFFF",
  "#08090B",
];

function normalizeHex(raw: string): string | null {
  const trimmed = raw.trim();
  const withHash = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  if (/^#[0-9A-Fa-f]{6}$/.test(withHash)) return withHash.toUpperCase();
  return null;
}

export interface ColorPickerProps {
  value: string;
  onChange: (hex: string) => void;
  label?: string;
  className?: string;
  disabled?: boolean;
  /** Renders the picker inline below the trigger instead of a portal (safe inside Dialog modals). */
  inline?: boolean;
}

export function ColorPicker({
  value,
  onChange,
  label,
  className,
  disabled = false,
  inline = false,
}: ColorPickerProps) {
  const safeValue = normalizeHex(value) ?? "#2563EB";
  const [draft, setDraft] = React.useState(safeValue);
  const [inlineOpen, setInlineOpen] = React.useState(false);

  React.useEffect(() => {
    const next = normalizeHex(value);
    if (next) setDraft(next);
  }, [value]);

  const handleDraftChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const next = e.target.value.toUpperCase();
    setDraft(next);
    const valid = normalizeHex(next);
    if (valid) onChange(valid);
  };

  const pickerBody = (
    <div className="space-y-3">
      <HexColorPicker
        color={safeValue}
        onChange={(hex) => {
          const upper = hex.toUpperCase();
          setDraft(upper);
          onChange(upper);
        }}
      />
      <div className="flex flex-wrap gap-1.5">
        {QUICK_SWATCHES.map((swatch) => (
          <button
            key={swatch}
            type="button"
            aria-label={`Pick ${swatch}`}
            onClick={() => {
              setDraft(swatch);
              onChange(swatch);
            }}
            className={cn(
              "w-5 h-5 rounded-full border border-white/20 ring-1 ring-black/40 transition hover:scale-110 cursor-pointer",
              safeValue === swatch && "ring-2 ring-primary ring-offset-1 ring-offset-popover",
            )}
            style={{ backgroundColor: swatch }}
          />
        ))}
      </div>
      <div className="flex items-center gap-2">
        <span
          className="w-7 h-7 rounded-md border border-white/20 shrink-0"
          style={{ backgroundColor: safeValue }}
        />
        <Input
          maxLength={7}
          value={draft}
          onChange={handleDraftChange}
          placeholder="#2563EB"
          className="h-8 bg-background font-mono text-xs uppercase"
        />
      </div>
    </div>
  );

  const triggerButton = (
    <Button
      type="button"
      variant="outline"
      disabled={disabled}
      onClick={inline ? () => setInlineOpen((v) => !v) : undefined}
      aria-expanded={inline ? inlineOpen : undefined}
      className={cn(
        "h-9 w-full justify-start gap-2 px-2.5 bg-card text-xs font-normal border-border hover:bg-accent/60",
        className,
      )}
    >
      <span
        className="w-4 h-4 rounded-full border border-white/25 ring-1 ring-black/40 shrink-0"
        style={{ backgroundColor: safeValue }}
      />
      <span className="truncate text-foreground font-medium">
        {label ?? safeValue}
      </span>
      <span className="ml-auto font-mono text-[10px] text-muted-foreground shrink-0">
        {safeValue}
      </span>
      {inline && (
        <ChevronDown
          className={cn(
            "w-3.5 h-3.5 text-muted-foreground transition-transform shrink-0",
            inlineOpen && "rotate-180",
          )}
        />
      )}
    </Button>
  );

  if (inline) {
    return (
      <div className="space-y-2">
        {triggerButton}
        {inlineOpen && (
          <div className="rounded-lg border border-border bg-popover p-3">{pickerBody}</div>
        )}
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-3 bg-popover border-border">
        {pickerBody}
      </PopoverContent>
    </Popover>
  );
}
