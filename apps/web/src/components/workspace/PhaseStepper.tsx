"use client";

import { memo } from "react";
import { Badge } from "@/components/ui/badge";
import type { RunEvent } from "@/lib/types";

export const PIPELINE_PHASES = [
  "PREFLIGHT",
  "PLAN",
  "PROVISION_DB",
  "BOOT_SANDBOX",
  "GENERATE_CODE",
  "GATE_CHECK",
  "REPAIR",
  "READY",
] as const;

const PIPELINE_SET = new Set<string>(PIPELINE_PHASES);

/** Pipeline step the run is on (or stopped at): the newest pipeline phase in the event log. */
export function lastPipelinePhase(currentPhase: string, events: RunEvent[]): string | null {
  if (PIPELINE_SET.has(currentPhase)) return currentPhase;
  for (let i = events.length - 1; i >= 0; i--) {
    const phase = events[i]!.phase;
    if (PIPELINE_SET.has(phase)) return phase;
  }
  return null;
}

/**
 * While paused (AWAITING_*) the step the run paused in is shown as active, and on FAILED the
 * step it failed in is shown in red, instead of every step going grey.
 */
export const PhaseStepper = memo(function PhaseStepper({
  currentPhase,
  stepPhase,
}: {
  currentPhase: string;
  stepPhase: string | null;
}) {
  const stepIdx = stepPhase ? PIPELINE_PHASES.indexOf(stepPhase as (typeof PIPELINE_PHASES)[number]) : -1;
  const failed = currentPhase === "FAILED";

  return (
    <div className="p-4 border-b border-border space-y-2">
      <p className="text-[11px] uppercase tracking-wider text-muted-foreground font-medium">
        Harness Pipeline
      </p>
      <div className="grid grid-cols-4 gap-1.5">
        {PIPELINE_PHASES.map((phase, idx) => {
          const done = currentPhase === "READY" || stepIdx > idx;
          const here = stepIdx === idx && currentPhase !== "READY";
          const tone = done
            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
            : here && failed
              ? "border-rose-500/40 bg-rose-500/10 text-rose-300"
              : here
                ? "border-primary/50 bg-primary/15 text-primary"
                : "border-border bg-card text-muted-foreground";
          return (
            <Badge
              key={phase}
              variant="outline"
              aria-current={here ? "step" : undefined}
              className={`w-full justify-start px-2 py-1 h-auto rounded text-[10px] font-medium truncate ${tone}`}
            >
              <span className="truncate">{phase.replace("_", " ")}</span>
            </Badge>
          );
        })}
      </div>
    </div>
  );
});
