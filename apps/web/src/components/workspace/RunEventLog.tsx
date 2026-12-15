"use client";

import { memo, useState } from "react";
import { Button } from "@/components/ui/button";
import type { RunEvent } from "@/lib/types";

const PAGE_SIZE = 300;

function eventKey(evt: RunEvent): string {
  return evt.id || `${evt.timestamp}|${evt.phase}|${evt.message}`;
}

const EventRow = memo(function EventRow({ evt }: { evt: RunEvent }) {
  return (
    <div className="leading-relaxed text-[11px] flex items-baseline gap-1.5">
      <span className="text-neutral-500 tabular-nums shrink-0">
        {new Date(evt.timestamp).toLocaleTimeString([], { hour12: false })}
      </span>
      <span className="text-primary/90 font-medium shrink-0">{evt.phase}</span>
      <span className="text-neutral-300 break-words">{evt.message}</span>
    </div>
  );
});

/** Harness event log: renders the newest PAGE_SIZE events, with a control to show earlier ones. */
export const RunEventLog = memo(function RunEventLog({ events }: { events: RunEvent[] }) {
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const hidden = Math.max(0, events.length - visibleCount);
  const shown = hidden > 0 ? events.slice(hidden) : events;

  return (
    <>
      {hidden > 0 && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}
          className="w-full text-[11px] text-muted-foreground font-sans"
        >
          Show earlier events ({hidden} hidden)
        </Button>
      )}
      {shown.map((evt) => (
        <EventRow key={eventKey(evt)} evt={evt} />
      ))}
    </>
  );
});
