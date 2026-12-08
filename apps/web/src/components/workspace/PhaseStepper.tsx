"use client";

import { memo } from "react";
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
    <div className="p-4 border-b border-[#1B1E24] space-y-2">
      <p className="text-[11px] uppercase tracking-wider text-neutral-500 font-medium">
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
                ? "border-[#FFC900]/50 bg-[#FFC900]/15 text-[#FFC900]"
                : "border-[#1B1E24] bg-[#0F1115] text-neutral-500";
          return (
            <div
              key={phase}
              aria-current={here ? "step" : undefined}
              className={`px-2 py-1 rounded text-[10px] font-medium truncate border ${tone}`}
            >
              {phase.replace("_", " ")}
            </div>
          );
        })}
      </div>
    </div>
  );
});
