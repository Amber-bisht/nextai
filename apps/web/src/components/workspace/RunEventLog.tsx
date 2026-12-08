"use client";

import { memo, useState } from "react";
import type { RunEvent } from "@/lib/types";

const PAGE_SIZE = 300;

function eventKey(evt: RunEvent): string {
  return evt.id || `${evt.timestamp}|${evt.phase}|${evt.message}`;
}

const EventRow = memo(function EventRow({ evt }: { evt: RunEvent }) {
  return (
    <div className="leading-relaxed">
      <span className="text-neutral-600 mr-1.5">
        [{new Date(evt.timestamp).toLocaleTimeString()}]
      </span>
      <span className="text-[#FFC900] mr-1.5">{evt.phase}</span>
      <span className="text-neutral-300">{evt.message}</span>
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
        <button
          type="button"
          onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}
          className="w-full py-1.5 rounded-lg border border-[#1B1E24] bg-[#0F1115] text-[11px] text-neutral-400 hover:text-[#F5F3EF] font-sans"
        >
          Show earlier events ({hidden} hidden)
        </button>
      )}
      {shown.map((evt) => (
        <EventRow key={eventKey(evt)} evt={evt} />
      ))}
    </>
  );
});
