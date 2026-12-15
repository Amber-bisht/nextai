"use client";

import * as React from "react";
import { HexColorPicker } from "react-colorful";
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
}

export function ColorPicker({
  value,
  onChange,
  label,
  className,
  disabled = false,
}: ColorPickerProps) {
  const safeValue = normalizeHex(value) ?? "#2563EB";
  const [draft, setDraft] = React.useState(safeValue);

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

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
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
          {label && (
            <span className="ml-auto font-mono text-[10px] text-muted-foreground shrink-0">
              {safeValue}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-3 space-y-3 bg-popover border-border">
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
                "w-5 h-5 rounded-full border border-white/20 ring-1 ring-black/40 transition hover:scale-110",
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
      </PopoverContent>
    </Popover>
  );
}
