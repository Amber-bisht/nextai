import { connect, type Socket } from "node:net";
import { redactConnectionSecrets, redactTelemetryText } from "../harness/guardrails";
import { Prisma } from "../generated/prisma/client";
import { flushUsageEvents } from "./credits";
import { getPrisma, isDatabaseConfigured } from "./db";

export type TraceSpanKind = "PHASE" | "LLM_CALL" | "TOOL_CALL" | "GATE" | "SANDBOX" | "ROLLBACK";
export type TraceSpanStatus = "OK" | "ERROR" | "CANCELLED";

export interface TraceSpanRecord {
  id: string;
  runId: string;
  ownerEmail?: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  kind: TraceSpanKind;
  name: string;
  phase?: string;
  status: TraceSpanStatus;
  provider?: string;
  model?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  credits: number;
  durationMs: number;
  attributes?: Record<string, unknown>;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface TraceSummary {
  traceId?: string;
  spanCount: number;
  llmCalls: number;
  toolCalls: number;
  gateChecks: number;
  rollbacks: number;
  errorSpans: number;
  totalDurationMs: number;
  totalTokens: number;
  totalCredits: number;
  byKind: Record<string, { count: number; durationMs: number; credits: number }>;
}

const MAX_RUNS_IN_MEMORY = 150;
const MAX_SPANS_PER_RUN = 400;
const memoryTraceStore = new Map<string, TraceSpanRecord[]>();

// Produces a JSON-safe copy (no undefined in arrays, no NaN), so it can go to the DB without another clone.
function sanitizeAttributeValue(val: unknown, depth = 0): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return redactTelemetryText(val);
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "boolean") return val;
  if (typeof val === "bigint") return val.toString();
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  if (depth >= 5) return "[max-depth]";
  if (Array.isArray(val)) {
    return val.slice(0, 120).map((item) => sanitizeAttributeValue(item, depth + 1) ?? null);
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = sanitizeAttributeValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(val);
}

const HEAVY_ATTRIBUTE_KEYS = new Set([
  "systemPrompt",
  "messages",
  "responseText",
  "toolCalls",
  "toolArgs",
  "toolOutput",
]);

/**
 * Removes heavy LLM prompt/response & tool payload blobs for lightweight trace waterfalls
 * while keeping latency, TTFT, fallback metadata, and gate diagnostics intact.
 */
function slimSpan(sp: TraceSpanRecord): TraceSpanRecord {
  if (!sp.attributes) return sp;
  let heavy = false;
  const slim: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(sp.attributes)) {
    if (HEAVY_ATTRIBUTE_KEYS.has(k)) heavy = true;
    else slim[k] = v;
  }
  if (!heavy) return sp;
  return {
    ...sp,
    attributes: Object.keys(slim).length > 0 ? slim : undefined,
  };
}

export function stripHeavyTracePayloads(spans: TraceSpanRecord[]): TraceSpanRecord[] {
  return spans.map(slimSpan);
}

export function newTraceId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export function newSpanId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

/**
 * Emits single-line structured JSON logs with database/API secret redaction.
 */
export function logStructured(
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown> = {},
): void {
  if (process.env.SILENT_STRUCTURED_LOGS === "1") return;
  const serializedFields = Object.fromEntries(
    Object.entries(fields).map(([k, v]) => [
      k,
      typeof v === "string" ? redactConnectionSecrets(v) : v,
    ]),
  );
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    service: "next-amber-api",
    event,
    ...serializedFields,
  });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

function storeTraceInMemory(fullSpan: TraceSpanRecord): void {
  // With a database the full payload lives there; keep only what the waterfall needs in RAM.
  const span = isDatabaseConfigured() ? slimSpan(fullSpan) : fullSpan;
  let list = memoryTraceStore.get(span.runId);
  if (!list) {
    if (memoryTraceStore.size >= MAX_RUNS_IN_MEMORY) {
      const oldestKey = memoryTraceStore.keys().next().value;
      if (oldestKey) memoryTraceStore.delete(oldestKey);
    }
    list = [];
    memoryTraceStore.set(span.runId, list);
  }
  list.push(span);
  if (list.length > MAX_SPANS_PER_RUN) {
    list.splice(0, list.length - MAX_SPANS_PER_RUN);
  }
}

// ---------------------------------------------------------------------------
// Span insert queue: recordTraceSpan never waits on the database.
// ---------------------------------------------------------------------------

interface QueuedSpan {
  span: TraceSpanRecord;
  attempts: number;
}

const SPAN_BATCH_SIZE = 100;
const SPAN_FLUSH_DELAY_MS = 250;
const MAX_SPAN_QUEUE = 10_000;
const MAX_SPAN_FLUSH_ATTEMPTS = 3;

let spanQueueItems: QueuedSpan[] = [];
let spanFlushTimer: ReturnType<typeof setTimeout> | undefined;
let spanFlushing: Promise<void> | undefined;

function spanToRow(span: TraceSpanRecord): Prisma.RunTraceEventCreateManyInput {
  return {
    id: span.id,
    runId: span.runId,
    ownerEmail: span.ownerEmail ?? null,
    traceId: span.traceId,
    spanId: span.spanId,
    parentSpanId: span.parentSpanId ?? null,
    kind: span.kind,
    name: span.name,
    phase: span.phase ?? null,
    status: span.status,
    provider: span.provider ?? null,
    model: span.model ?? null,
    promptTokens: span.promptTokens,
    completionTokens: span.completionTokens,
    totalTokens: span.totalTokens,
    credits: span.credits,
    durationMs: span.durationMs,
    // Already a JSON-safe copy from sanitizeAttributeValue.
    attributes: span.attributes ? (span.attributes as Prisma.InputJsonValue) : undefined,
    error: span.error ?? null,
    startedAt: new Date(span.startedAt),
    finishedAt: span.finishedAt ? new Date(span.finishedAt) : null,
  };
}

function scheduleSpanFlush(): void {
  if (spanQueueItems.length >= SPAN_BATCH_SIZE) {
    if (spanFlushTimer) {
      clearTimeout(spanFlushTimer);
      spanFlushTimer = undefined;
    }
    void flushSpanQueue();
    return;
  }
  if (spanFlushTimer) return;
  spanFlushTimer = setTimeout(() => {
    spanFlushTimer = undefined;
    void flushSpanQueue();
  }, SPAN_FLUSH_DELAY_MS);
  (spanFlushTimer as { unref?: () => void }).unref?.();
}

function enqueueSpanWrite(span: TraceSpanRecord): void {
  if (spanQueueItems.length >= MAX_SPAN_QUEUE) spanQueueItems.shift();
  spanQueueItems.push({ span, attempts: 0 });
  scheduleSpanFlush();
}

async function flushSpanQueue(): Promise<void> {
  if (spanFlushing) await spanFlushing;
  if (spanQueueItems.length === 0) return;
  if (spanFlushTimer) {
    clearTimeout(spanFlushTimer);
    spanFlushTimer = undefined;
  }

  spanFlushing = (async () => {
    while (spanQueueItems.length > 0) {
      const batch = spanQueueItems.slice(0, SPAN_BATCH_SIZE);
      spanQueueItems = spanQueueItems.slice(batch.length);
      if (!isDatabaseConfigured()) continue;
      try {
        await getPrisma().runTraceEvent.createMany({
          data: batch.map((q) => spanToRow(q.span)),
          skipDuplicates: true,
        });
      } catch {
        // Usually a span whose run row is not written yet: retry a few times, then drop.
        const retry = batch.filter((q) => ++q.attempts < MAX_SPAN_FLUSH_ATTEMPTS);
        if (retry.length > 0) {
          spanQueueItems = [...retry, ...spanQueueItems];
          break;
        }
      }
    }
  })();

  try {
    await spanFlushing;
  } finally {
    spanFlushing = undefined;
    if (spanQueueItems.length > 0) scheduleSpanFlush();
  }
}

/** Drains the usage-event and span queues (shutdown, tests). Never throws. */
export async function flushTelemetry(): Promise<void> {
  await Promise.all([flushUsageEvents(), flushSpanQueue()]);
}

export function pendingTraceSpanCount(): number {
  return spanQueueItems.length;
}

/**
 * Records a span. Resolves at once; the insert is queued and batched. Attributes and errors are
 * redacted here, once (callers pass raw values).
 */
export async function recordTraceSpan(params: {
  runId: string;
  ownerEmail?: string;
  traceId: string;
  spanId?: string;
  parentSpanId?: string;
  kind: TraceSpanKind;
  name: string;
  phase?: string;
  status?: TraceSpanStatus;
  provider?: string;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  credits?: number;
  durationMs: number;
  attributes?: Record<string, unknown>;
  error?: string;
  startedAtMs?: number;
  finishedAtMs?: number;
}): Promise<TraceSpanRecord> {
  const finishedMs = params.finishedAtMs ?? Date.now();
  const durationMs = Math.max(0, Math.round(params.durationMs));
  const startedMs = params.startedAtMs ?? Math.max(0, finishedMs - durationMs);
  const promptTokens = Math.max(0, params.promptTokens ?? 0);
  const completionTokens = Math.max(0, params.completionTokens ?? 0);
  const totalTokens = Math.max(0, params.totalTokens ?? promptTokens + completionTokens);
  const credits = Math.round(Math.max(0, params.credits ?? 0) * 1000) / 1000;

  const sanitizedAttributes = params.attributes
    ? (sanitizeAttributeValue(params.attributes) as Record<string, unknown>)
    : undefined;

  const span: TraceSpanRecord = {
    id: `sp-${crypto.randomUUID().slice(0, 12)}`,
    runId: params.runId,
    ownerEmail: params.ownerEmail,
    traceId: params.traceId,
    spanId: params.spanId ?? newSpanId(),
    parentSpanId: params.parentSpanId,
    kind: params.kind,
    name: params.name,
    phase: params.phase,
    status: params.status ?? (params.error ? "ERROR" : "OK"),
    provider: params.provider,
    model: params.model,
    promptTokens,
    completionTokens,
    totalTokens,
    credits,
    durationMs,
    attributes: sanitizedAttributes,
    error: params.error ? redactTelemetryText(params.error).slice(0, 500) : undefined,
    startedAt: new Date(startedMs).toISOString(),
    finishedAt: new Date(finishedMs).toISOString(),
  };

  storeTraceInMemory(span);

  logStructured(span.status === "ERROR" ? "warn" : "info", `trace.${span.kind.toLowerCase()}`, {
    runId: span.runId,
    traceId: span.traceId,
    spanId: span.spanId,
    name: span.name,
    phase: span.phase,
    status: span.status,
    provider: span.provider,
    model: span.model,
    durationMs: span.durationMs,
    totalTokens: span.totalTokens,
    credits: span.credits,
    ...(span.error ? { error: span.error } : {}),
  });

  if (isDatabaseConfigured()) {
    enqueueSpanWrite(span);
  }

  return span;
}

interface TraceRow {
  id: string;
  runId: string;
  ownerEmail: string | null;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  kind: string;
  name: string;
  phase: string | null;
  status: string;
  provider: string | null;
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  credits: number;
  durationMs: number;
  attributes?: unknown;
  error: string | null;
  startedAt: Date;
  finishedAt: Date | null;
}

function rowToSpan(r: TraceRow): TraceSpanRecord {
  const attrs =
    r.attributes && typeof r.attributes === "object" && !Array.isArray(r.attributes)
      ? (r.attributes as Record<string, unknown>)
      : undefined;
  return {
    id: r.id,
    runId: r.runId,
    ownerEmail: r.ownerEmail ?? undefined,
    traceId: r.traceId,
    spanId: r.spanId,
    parentSpanId: r.parentSpanId ?? undefined,
    kind: r.kind as TraceSpanKind,
    name: r.name,
    phase: r.phase ?? undefined,
    status: r.status as TraceSpanStatus,
    provider: r.provider ?? undefined,
    model: r.model ?? undefined,
    promptTokens: Number(r.promptTokens),
    completionTokens: Number(r.completionTokens),
    totalTokens: Number(r.totalTokens),
    credits: Math.round(Number(r.credits) * 1000) / 1000,
    durationMs: Number(r.durationMs),
    attributes: attrs && Object.keys(attrs).length > 0 ? attrs : undefined,
    error: r.error ?? undefined,
    startedAt: new Date(r.startedAt).toISOString(),
    finishedAt: r.finishedAt ? new Date(r.finishedAt).toISOString() : undefined,
  };
}

const SLIM_ATTRIBUTES_SQL = Prisma.raw(
  `("attributes"${Array.from(HEAVY_ATTRIBUTE_KEYS)
    .map((k) => ` - '${k}'`)
    .join("")}) AS "attributes"`,
);

async function queryTraceRows(
  runId: string,
  limit: number,
  includeHeavy: boolean,
): Promise<TraceRow[]> {
  const prisma = getPrisma();
  if (includeHeavy) {
    return prisma.runTraceEvent.findMany({
      where: { runId },
      orderBy: { startedAt: "desc" },
      take: limit,
    });
  }
  try {
    // Prisma cannot project inside a JSON column, so the heavy keys are removed in Postgres (jsonb - key).
    return await prisma.$queryRaw<TraceRow[]>`
      SELECT "id", "runId", "ownerEmail", "traceId", "spanId", "parentSpanId", "kind", "name", "phase",
             "status", "provider", "model", "promptTokens", "completionTokens", "totalTokens", "credits",
             "durationMs", ${SLIM_ATTRIBUTES_SQL}, "error", "startedAt", "finishedAt"
      FROM "RunTraceEvent"
      WHERE "runId" = ${runId}
      ORDER BY "startedAt" DESC
      LIMIT ${limit}`;
  } catch {
    // Fallback without any attributes rather than loading the heavy JSON.
    return prisma.runTraceEvent.findMany({
      where: { runId },
      orderBy: { startedAt: "desc" },
      take: limit,
      select: {
        id: true,
        runId: true,
        ownerEmail: true,
        traceId: true,
        spanId: true,
        parentSpanId: true,
        kind: true,
        name: true,
        phase: true,
        status: true,
        provider: true,
        model: true,
        promptTokens: true,
        completionTokens: true,
        totalTokens: true,
        credits: true,
        durationMs: true,
        error: true,
        startedAt: true,
        finishedAt: true,
      },
    });
  }
}

/**
 * Returns the newest `limit` spans of a run (oldest first). Heavy payloads (prompts, messages,
 * responses, tool args/output) are included only with `includeHeavy`, and are not read from the
 * database otherwise.
 */
export async function listTraceSpans(
  runId: string,
  opts: { includeHeavy?: boolean; limit?: number } = {},
): Promise<TraceSpanRecord[]> {
  const includeHeavy = opts.includeHeavy === true;
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? MAX_SPANS_PER_RUN), 1), 2_000);
  // Memory lists are in recording order; merged DB results are ordered by start time.
  const shape = (list: TraceSpanRecord[], sort: boolean) => {
    const ordered = sort ? [...list].sort((a, b) => a.startedAt.localeCompare(b.startedAt)) : list;
    const newest = ordered.slice(Math.max(0, ordered.length - limit));
    return includeHeavy ? newest : newest.map(slimSpan);
  };

  const mem = memoryTraceStore.get(runId) ?? [];
  if (!isDatabaseConfigured()) {
    return shape(mem, false);
  }

  try {
    if (spanQueueItems.some((q) => q.span.runId === runId)) {
      await flushSpanQueue();
    }
    const rows = await queryTraceRows(runId, limit, includeHeavy);
    const fromDb = rows.map(rowToSpan);
    // Spans whose insert failed or is still pending exist only in memory (slim).
    const seenIds = new Set(fromDb.map((sp) => sp.id));
    for (const sp of mem) {
      if (!seenIds.has(sp.id)) fromDb.push(sp);
    }
    return shape(fromDb, true);
  } catch {
    return shape(mem, false);
  }
}

export function clearMemoryTracesForRun(runId: string): void {
  memoryTraceStore.delete(runId);
}

export function summarizeRunTraces(spans: TraceSpanRecord[]): TraceSummary {
  const byKind: Record<string, { count: number; durationMs: number; credits: number }> = {};
  let llmCalls = 0;
  let toolCalls = 0;
  let gateChecks = 0;
  let rollbacks = 0;
  let errorSpans = 0;
  let totalDurationMs = 0;
  let totalTokens = 0;
  let totalCredits = 0;

  for (const sp of spans) {
    const bucket = byKind[sp.kind] ?? { count: 0, durationMs: 0, credits: 0 };
    bucket.count += 1;
    bucket.durationMs += sp.durationMs;
    bucket.credits = Math.round((bucket.credits + sp.credits) * 1000) / 1000;
    byKind[sp.kind] = bucket;

    if (sp.kind === "LLM_CALL") llmCalls += 1;
    else if (sp.kind === "TOOL_CALL") toolCalls += 1;
    else if (sp.kind === "GATE") gateChecks += 1;
    else if (sp.kind === "ROLLBACK") rollbacks += 1;

    if (sp.status === "ERROR") errorSpans += 1;
    if (sp.kind === "PHASE") totalDurationMs += sp.durationMs;
    totalTokens += sp.totalTokens;
    totalCredits += sp.credits;
  }

  return {
    traceId: spans[0]?.traceId,
    spanCount: spans.length,
    llmCalls,
    toolCalls,
    gateChecks,
    rollbacks,
    errorSpans,
    totalDurationMs,
    totalTokens,
    totalCredits: Math.round(totalCredits * 1000) / 1000,
    byKind,
  };
}

/**
 * Lightweight event fan-out bus with zero-dep local pub/sub and optional Redis RESP2 bridge
 * (enabled automatically when REDIS_URL is set) for horizontal SSE scaling across API replicas.
 */
function encodeRespCommand(args: string[]): string {
  const lines = [`*${args.length}`];
  for (const arg of args) {
    const bytes = Buffer.byteLength(arg, "utf8");
    lines.push(`$${bytes}`, arg);
  }
  return `${lines.join("\r\n")}\r\n`;
}

export class EventFanoutBus {
  private readonly localHandlers = new Map<string, Set<(payload: string) => void>>();
  private readonly replicaId = crypto.randomUUID().slice(0, 8);
  private pubSocket?: Socket;
  private subSocket?: Socket;
  private redisInitialized = false;

  constructor(private readonly redisUrl = process.env.REDIS_URL) {
    if (this.redisUrl) {
      this.initRedis(this.redisUrl);
    }
  }

  private initRedis(urlStr: string): void {
    if (this.redisInitialized) return;
    this.redisInitialized = true;
    try {
      const parsed = new URL(urlStr);
      const port = Number(parsed.port || 6379);
      const host = parsed.hostname;
      const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;

      const connectClient = (onReady: (sock: Socket) => void) => {
        const sock = connect({ host, port });
        sock.setKeepAlive(true);
        sock.on("error", () => {
          // Graceful fallback to in-process bus when Redis is unreachable
        });
        sock.on("connect", () => {
          if (password) {
            sock.write(encodeRespCommand(["AUTH", password]));
          }
          onReady(sock);
        });
        return sock;
      };

      this.pubSocket = connectClient(() => {});
      this.subSocket = connectClient((sock) => {
        sock.write(encodeRespCommand(["PSUBSCRIBE", "next-amber:run:*"]));
        let buf = "";
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const lines = buf.split("\r\n");
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("{")) continue;
            try {
              const envelope = JSON.parse(line) as {
                origin?: string;
                channel?: string;
                payload?: string;
              };
              if (
                envelope.origin &&
                envelope.origin !== this.replicaId &&
                envelope.channel &&
                envelope.payload
              ) {
                this.dispatchLocal(envelope.channel, envelope.payload);
              }
            } catch {
              // Ignore non-JSON RESP framing lines
            }
          }
        });
      });
    } catch {
      // Invalid REDIS_URL falls back cleanly to local delivery
    }
  }

  private dispatchLocal(channel: string, payload: string): void {
    const handlers = this.localHandlers.get(channel);
    if (!handlers) return;
    for (const fn of handlers) {
      try {
        fn(payload);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  subscribe(channel: string, handler: (payload: string) => void): () => void {
    let set = this.localHandlers.get(channel);
    if (!set) {
      set = new Set();
      this.localHandlers.set(channel, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) {
        this.localHandlers.delete(channel);
      }
    };
  }

  publish(channel: string, data: unknown): void {
    const payload = typeof data === "string" ? data : JSON.stringify(data);
    this.dispatchLocal(channel, payload);

    if (this.pubSocket && !this.pubSocket.destroyed) {
      try {
        const envelope = JSON.stringify({
          origin: this.replicaId,
          channel,
          payload,
        });
        this.pubSocket.write(encodeRespCommand(["PUBLISH", `next-amber:run:${channel}`, envelope]));
      } catch {
        // Keep local delivery intact
      }
    }
  }

  close(): void {
    this.pubSocket?.destroy();
    this.subSocket?.destroy();
  }
}

export const runEventBus = new EventFanoutBus();
