"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch, apiUrl } from "@/lib/api";
import { useStableCallback } from "@/lib/hooks";
import { TERMINAL_RUN_PHASES, type RunEvent, type RunStateSnapshot } from "@/lib/types";
import { TokenStreamBus } from "@/components/WorkspacePhase4Panels";

/** live: SSE open; reconnecting: EventSource retrying; polling: SSE gave up, GET /api/runs/:id on a timer. */
export type StreamStatus = "idle" | "connecting" | "live" | "reconnecting" | "polling" | "closed";

const STREAM_PHASES = [
  "QUEUED",
  "PREFLIGHT",
  "PLAN",
  "PROVISION_DB",
  "BOOT_SANDBOX",
  "GENERATE_CODE",
  "GATE_CHECK",
  "REPAIR",
  "READY",
  "AWAITING_DB_SETUP",
  "AWAITING_CONFIRMATION",
  "AWAITING_CLARIFICATION",
  "AWAITING_PLAN_APPROVAL",
  "FAILED",
];

const PAUSE_PHASES = new Set([
  "AWAITING_DB_SETUP",
  "AWAITING_CONFIRMATION",
  "AWAITING_CLARIFICATION",
  "AWAITING_PLAN_APPROVAL",
  "READY",
  "FAILED",
]);

const TOKEN_RESET_PHASES = new Set(["PLAN", "GENERATE_CODE", "REPAIR"]);

/** Keep at most this many events in memory (the server keeps the last 500). */
const MAX_EVENTS_IN_MEMORY = 1500;
const SYNC_DEBOUNCE_MS = 250;
const EVENT_FLUSH_MS = 50;
/** EventSource errors in a row before switching to polling. */
const MAX_STREAM_FAILURES = 4;
/** A connection that stayed up this long counts as healthy (resets the failure count). */
const HEALTHY_CONNECTION_MS = 30_000;
const POLL_INTERVAL_MS = 5000;
/** While polling, try the stream again every N polls. */
const POLLS_PER_STREAM_RETRY = 6;

function eventKey(evt: RunEvent): string {
  return evt.id || `${evt.timestamp}|${evt.phase}|${evt.message}`;
}

function parseJson<T>(raw: unknown): T | null {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export interface RunConnection {
  runState: RunStateSnapshot | null;
  currentPhase: string;
  setCurrentPhase: (phase: string) => void;
  events: RunEvent[];
  previewUrl: string | null;
  setPreviewUrl: (url: string | null) => void;
  streamStatus: StreamStatus;
  tokenBus: TokenStreamBus;
  /** Debounced, single-flight state refresh. */
  requestSync: () => void;
  /** Single-flight refresh that resolves once a fetch started after this call has finished. */
  syncNow: () => Promise<void>;
  /** (Re)opens the SSE stream, e.g. after an action restarted the run. */
  openStream: () => void;
}

export function useRunConnection(
  runId: string | null,
  handlers: {
    onSnapshot: (snap: RunStateSnapshot) => void;
    onUnauthorized: () => void;
  },
): RunConnection {
  const [runState, setRunState] = useState<RunStateSnapshot | null>(null);
  const [currentPhase, setCurrentPhaseState] = useState("QUEUED");
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [streamStatus, setStreamStatus] = useState<StreamStatus>("idle");
  const tokenBus = useMemo(() => new TokenStreamBus(), []);

  const onSnapshot = useStableCallback(handlers.onSnapshot);
  const onUnauthorized = useStableCallback(handlers.onUnauthorized);

  const runIdRef = useRef(runId);
  const phaseRef = useRef("QUEUED");
  const seenEventKeys = useRef(new Set<string>());
  const pendingEvents = useRef<RunEvent[]>([]);
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const streamFailures = useRef(0);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollTicks = useRef(0);
  const sync = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    loop: Promise<void> | null;
    queued: boolean;
    controller: AbortController | null;
  }>({ timer: null, loop: null, queued: false, controller: null });

  const setCurrentPhase = useCallback((phase: string) => {
    phaseRef.current = phase;
    setCurrentPhaseState(phase);
  }, []);

  /** Adds events not seen before (by id); returns the ones that were new. */
  const mergeEvents = useCallback((incoming: RunEvent[]): RunEvent[] => {
    const fresh: RunEvent[] = [];
    for (const evt of incoming) {
      const k = eventKey(evt);
      if (seenEventKeys.current.has(k)) continue;
      seenEventKeys.current.add(k);
      fresh.push(evt);
    }
    if (fresh.length > 0) {
      setEvents((prev) => {
        let next = prev.concat(fresh);
        // A snapshot can deliver older events after newer streamed ones; keep time order.
        const last = prev[prev.length - 1];
        if (last && fresh.some((evt) => evt.timestamp < last.timestamp)) {
          next = next.slice().sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
        }
        return next.length > MAX_EVENTS_IN_MEMORY ? next.slice(-MAX_EVENTS_IN_MEMORY) : next;
      });
    }
    return fresh;
  }, []);

  const fetchSnapshot = useCallback(async () => {
    const id = runIdRef.current;
    if (!id) return;
    sync.current.controller?.abort();
    const controller = new AbortController();
    sync.current.controller = controller;
    const res = await apiFetch<RunStateSnapshot>(`/api/runs/${encodeURIComponent(id)}`, {
      signal: controller.signal,
    });
    if (res.aborted || controller.signal.aborted || runIdRef.current !== id) return;
    if (res.status === 401) {
      onUnauthorized();
      return;
    }
    if (!res.ok || !res.data) return;
    const snap = res.data;
    setRunState(snap);
    setCurrentPhase(snap.phase);
    setPreviewUrl(snap.previewUrl ?? null);
    if (snap.events && snap.events.length > 0) mergeEvents(snap.events);
    onSnapshot(snap);
  }, [mergeEvents, onSnapshot, onUnauthorized, setCurrentPhase]);

  const syncNow = useCallback((): Promise<void> => {
    const s = sync.current;
    if (s.timer) {
      clearTimeout(s.timer);
      s.timer = null;
    }
    if (s.loop) {
      // A fetch is running; queue one more so the caller sees state from after its action.
      s.queued = true;
      return s.loop;
    }
    s.loop = (async () => {
      try {
        do {
          s.queued = false;
          await fetchSnapshot();
        } while (s.queued);
      } finally {
        s.loop = null;
      }
    })();
    return s.loop;
  }, [fetchSnapshot]);

  const requestSync = useCallback(() => {
    const s = sync.current;
    if (s.timer) clearTimeout(s.timer);
    s.timer = setTimeout(() => {
      s.timer = null;
      void syncNow();
    }, SYNC_DEBOUNCE_MS);
  }, [syncNow]);

  const flushEvents = useCallback(() => {
    flushTimer.current = null;
    const batch = pendingEvents.current;
    pendingEvents.current = [];
    const fresh = mergeEvents(batch);
    if (fresh.length === 0) return;
    let phase = phaseRef.current;
    let needsSync = false;
    for (const evt of fresh) {
      if (evt.phase !== phase && TOKEN_RESET_PHASES.has(evt.phase)) tokenBus.clear();
      phase = evt.phase;
      if (PAUSE_PHASES.has(evt.phase)) needsSync = true;
    }
    setCurrentPhase(phase);
    // History replay can contain many pause events; they collapse into one debounced sync.
    if (needsSync) requestSync();
  }, [mergeEvents, requestSync, setCurrentPhase, tokenBus]);

  const stopPolling = useCallback(() => {
    if (pollTimer.current) {
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
  }, []);

  const closeStream = useCallback(() => {
    esRef.current?.close();
    esRef.current = null;
  }, []);

  // openStream and startPolling refer to each other; the ref breaks the cycle.
  const openStreamRef = useRef<() => void>(() => {});

  const startPolling = useCallback(() => {
    closeStream();
    if (pollTimer.current) return;
    setStreamStatus("polling");
    pollTicks.current = 0;
    void syncNow();
    pollTimer.current = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (TERMINAL_RUN_PHASES.has(phaseRef.current)) {
        stopPolling();
        setStreamStatus("closed");
        return;
      }
      pollTicks.current += 1;
      if (pollTicks.current % POLLS_PER_STREAM_RETRY === 0) {
        openStreamRef.current();
        return;
      }
      void syncNow();
    }, POLL_INTERVAL_MS);
  }, [closeStream, stopPolling, syncNow]);

  const openStream = useCallback(() => {
    const id = runIdRef.current;
    if (!id || typeof EventSource === "undefined") return;
    closeStream();
    stopPolling();
    streamFailures.current = 0;
    setStreamStatus("connecting");

    const es = new EventSource(apiUrl(`/api/runs/${encodeURIComponent(id)}/stream`), {
      withCredentials: true,
    });
    esRef.current = es;

    let openedAt = 0;
    es.onopen = () => {
      if (esRef.current !== es) return;
      openedAt = Date.now();
      setStreamStatus("live");
    };

    // EventSource reconnects on its own and sends Last-Event-ID; we only count failures.
    // A successful open does not reset the count: a stream that opens and drops at once
    // (or is buffered by a proxy and delivers nothing) must still end up polling.
    es.onerror = () => {
      if (esRef.current !== es) return;
      if (openedAt && Date.now() - openedAt > HEALTHY_CONNECTION_MS) streamFailures.current = 0;
      openedAt = 0;
      streamFailures.current += 1;
      if (es.readyState === EventSource.CLOSED || streamFailures.current >= MAX_STREAM_FAILURES) {
        // The browser gave up (HTTP error, wrong content type) or the stream keeps dropping.
        startPolling();
        return;
      }
      setStreamStatus("reconnecting");
    };

    const onPhaseEvent = (e: Event) => {
      const parsed = parseJson<RunEvent>((e as MessageEvent).data);
      if (!parsed || typeof parsed.phase !== "string") return;
      pendingEvents.current.push(parsed);
      if (!flushTimer.current) flushTimer.current = setTimeout(flushEvents, EVENT_FLUSH_MS);
    };
    for (const phase of STREAM_PHASES) es.addEventListener(phase, onPhaseEvent);

    es.addEventListener("TOKEN", (e) => {
      const chunk = parseJson<{ role?: string; delta?: string; channel?: string }>(
        (e as MessageEvent).data,
      );
      if (!chunk) return;
      if (chunk.channel === "reset") {
        // The model call is starting over: drop the partial text (stream reset contract).
        tokenBus.clear();
        return;
      }
      if (chunk.delta) tokenBus.pushChunk(chunk.role, chunk.delta);
    });

    es.addEventListener("DONE", (e) => {
      if (esRef.current !== es) return;
      if (flushTimer.current) {
        clearTimeout(flushTimer.current);
        flushEvents();
      }
      const done = parseJson<{ phase?: string; previewUrl?: string }>((e as MessageEvent).data);
      if (done?.phase) setCurrentPhase(done.phase);
      if (done?.previewUrl) setPreviewUrl(done.previewUrl);
      closeStream();
      setStreamStatus("closed");
      void syncNow();
    });
  }, [closeStream, flushEvents, setCurrentPhase, startPolling, stopPolling, syncNow, tokenBus]);

  openStreamRef.current = openStream;

  useEffect(() => {
    runIdRef.current = runId;
    const syncState = sync.current;
    return () => {
      // Run changed or unmounted: stop everything that could still set state.
      closeStream();
      stopPolling();
      if (flushTimer.current) clearTimeout(flushTimer.current);
      flushTimer.current = null;
      pendingEvents.current = [];
      if (syncState.timer) clearTimeout(syncState.timer);
      syncState.timer = null;
      syncState.controller?.abort();
      seenEventKeys.current = new Set();
      runIdRef.current = null;
    };
  }, [runId, closeStream, stopPolling]);

  return {
    runState,
    currentPhase,
    setCurrentPhase,
    events,
    previewUrl,
    setPreviewUrl,
    streamStatus,
    tokenBus,
    requestSync,
    syncNow,
    openStream,
  };
}
