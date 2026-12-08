"use client";

import { memo, useMemo } from "react";

export interface DiffLineTones {
  added: string;
  removed: string;
  hunk: string;
  context: string;
}

export const WORKSPACE_DIFF_TONES: DiffLineTones = {
  added: "bg-emerald-500/10 text-emerald-300",
  removed: "bg-rose-500/10 text-rose-300",
  hunk: "bg-[#FFC900]/10 text-[#FFC900]",
  context: "text-neutral-300",
};

export const INSPECTOR_DIFF_TONES: DiffLineTones = {
  added: "bg-emerald-950/50 text-emerald-300",
  removed: "bg-rose-950/50 text-rose-300",
  hunk: "text-[#FFC900] bg-[#FFC900]/5",
  context: "text-neutral-300",
};

/** Renders a unified-diff patch line by line; line splitting is memoised per patch. */
export const DiffPatchView = memo(function DiffPatchView({
  patch,
  tones,
  className,
}: {
  patch: string;
  tones: DiffLineTones;
  className?: string;
}) {
  const lines = useMemo(
    () =>
      patch.split("\n").map((line) => {
        const cls =
          line.startsWith("+") && !line.startsWith("+++")
            ? tones.added
            : line.startsWith("-") && !line.startsWith("---")
              ? tones.removed
              : line.startsWith("@@")
                ? tones.hunk
                : tones.context;
        return { line, cls };
      }),
    [patch, tones],
  );

  const rows = lines.map(({ line, cls }, i) => (
    <div key={i} className={`px-2 py-0.5 whitespace-pre ${cls}`}>
      {line || " "}
    </div>
  ));
  return className ? <div className={className}>{rows}</div> : <>{rows}</>;
});
