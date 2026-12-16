import type { z } from "zod";
import {
  assertWithinCreditCap,
  computeUsageCredits,
  recordUsageEvent,
  type UsageKind,
} from "../infra/credits";
import {
  newTraceId,
  recordTraceSpan,
  type TraceSpanKind,
  type TraceSpanStatus,
} from "../infra/observability";
import { truncateBoundedText } from "./guardrails";
import type {
  AgentRole,
  ChatMessage,
  MultiModelRouter,
  RouterAttemptRecord,
  StreamTokenChunk,
} from "./router";
import type { RunPhase, RunState, StreamChunkEvent } from "./run-types";

export interface SpanParams {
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
}

export interface UsageParams {
  kind: UsageKind;
  provider?: string;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  usageEstimated?: boolean;
  metadata?: Record<string, unknown>;
}

export interface LlmSpanAttributeInput {
  runId: string;
  role: AgentRole;
  /** Only the messages added since the previous span of the same loop (Contract 7). */
  messages: ChatMessage[];
  messageOffset?: number;
  responseText?: string | null;
  toolCalls?: ChatMessage["tool_calls"];
  ttftMs?: number;
  attempts?: RouterAttemptRecord[];
  finishReason?: string;
  usageEstimated?: boolean;
}

export type StreamCallback = (chunk: StreamChunkEvent) => void;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Per-runner telemetry: credits, trace spans and stream forwarding.
 * `recordTraceSpan` / `recordUsageEvent` queue their DB writes and redact once,
 * so nothing here awaits the database or redacts.
 */
export class RunTelemetry {
  private readonly seenSystemHashesByRun = new Map<string, Set<string>>();

  recordSpan(state: RunState, params: SpanParams): void {
    if (!state.traceId) state.traceId = newTraceId();
    void recordTraceSpan({
      runId: state.id,
      ownerEmail: state.ownerEmail,
      traceId: state.traceId,
      ...params,
    }).catch(() => undefined);
  }

  /** Adds usage to the run totals and queues the usage event; returns the credits charged. */
  trackCredits(state: RunState, params: UsageParams): number {
    const p = Math.max(0, params.promptTokens ?? 0);
    const c = Math.max(0, params.completionTokens ?? 0);
    const t = Math.max(0, params.totalTokens ?? p + c);
    state.promptTokens = (state.promptTokens ?? 0) + p;
    state.completionTokens = (state.completionTokens ?? 0) + c;
    state.totalTokens += t;

    const credits = computeUsageCredits({
      kind: params.kind,
      promptTokens: p,
      completionTokens: c,
      totalTokens: t,
      cacheReadTokens: params.cacheReadTokens,
    });
    const metadata =
      params.usageEstimated || params.metadata
        ? { ...(params.metadata ?? {}), ...(params.usageEstimated ? { usageEstimated: true } : {}) }
        : undefined;
    void recordUsageEvent({
      ownerEmail: state.ownerEmail,
      runId: state.id,
      kind: params.kind,
      provider: params.provider,
      model: params.model,
      promptTokens: p,
      completionTokens: c,
      totalTokens: t,
      credits,
      metadata,
    }).catch(() => undefined);
    state.creditsUsed = Math.round(((state.creditsUsed ?? 0) + credits) * 1000) / 1000;
    return credits;
  }

  /** S9: throws `CreditCapExceededError` when the owner is over today's cap. */
  async assertCreditCap(state: RunState): Promise<void> {
    await assertWithinCreditCap(state.ownerEmail);
  }

  buildLlmSpanAttributes(params: LlmSpanAttributeInput): Record<string, unknown> {
    const sysText = params.messages
      .filter((m) => m.role === "system" && m.content)
      .map((m) => m.content ?? "")
      .join("\n\n");

    let systemPromptHash: string | undefined;
    let systemPrompt: string | undefined;
    if (sysText) {
      const hasher = new Bun.CryptoHasher("sha256");
      hasher.update(`${params.role}:${sysText}`);
      systemPromptHash = hasher.digest("hex").slice(0, 16);

      let seen = this.seenSystemHashesByRun.get(params.runId);
      if (!seen) {
        if (this.seenSystemHashesByRun.size >= 200) {
          const oldest = this.seenSystemHashesByRun.keys().next().value;
          if (oldest) this.seenSystemHashesByRun.delete(oldest);
        }
        seen = new Set<string>();
        this.seenSystemHashesByRun.set(params.runId, seen);
      }
      if (!seen.has(systemPromptHash)) {
        seen.add(systemPromptHash);
        systemPrompt = truncateBoundedText(sysText, 32_000).text;
      }
    }

    const messages = params.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role,
        content: m.content ? truncateBoundedText(m.content, 16_000).text : null,
        ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
        ...(m.tool_calls && m.tool_calls.length > 0
          ? {
              tool_calls: m.tool_calls.map((tc) => ({
                id: tc.id,
                name: tc.function.name,
                arguments: truncateBoundedText(tc.function.arguments, 12_000).text,
              })),
            }
          : {}),
      }));

    const outToolCalls = params.toolCalls?.map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: truncateBoundedText(tc.function.arguments, 16_000).text,
    }));

    return {
      role: params.role,
      ...(systemPromptHash ? { systemPromptHash } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
      messages,
      messageOffset: params.messageOffset ?? 0,
      ...(params.responseText
        ? { responseText: truncateBoundedText(params.responseText, 24_000).text }
        : {}),
      ...(outToolCalls && outToolCalls.length > 0 ? { toolCalls: outToolCalls } : {}),
      ...(params.ttftMs !== undefined ? { ttftMs: Math.round(params.ttftMs) } : {}),
      ...(params.finishReason ? { finishReason: params.finishReason } : {}),
      ...(params.usageEstimated ? { usageEstimated: true } : {}),
      ...(params.attempts && params.attempts.length > 0
        ? {
            attempts: params.attempts.map((a) => ({
              ...a,
              ...(a.error ? { error: a.error.slice(0, 240) } : {}),
            })),
            fallbackCount: Math.max(0, params.attempts.length - 1),
          }
        : {}),
    };
  }

  emitStreamChunk(
    state: RunState,
    phase: RunPhase,
    role: AgentRole,
    chunk: StreamTokenChunk | { channel: "reset"; delta: "" },
    cb?: StreamCallback,
  ): void {
    cb?.({
      runId: state.id,
      phase,
      role,
      channel: chunk.channel,
      delta: chunk.delta,
      timestamp: new Date().toISOString(),
    });
  }

  /** `onToken` + `onStreamReset` callbacks for one router call. */
  streamHandlers(
    state: RunState,
    phase: RunPhase,
    role: AgentRole,
    cb?: StreamCallback,
  ): { onToken?: (chunk: StreamTokenChunk) => void; onStreamReset?: () => void } {
    if (!cb) return {};
    return {
      onToken: (chunk) => this.emitStreamChunk(state, phase, role, chunk, cb),
      onStreamReset: () =>
        this.emitStreamChunk(state, phase, role, { channel: "reset", delta: "" }, cb),
    };
  }

  /** Records credits + an LLM span for a call made elsewhere (preflight clarifier, log compaction). */
  recordExternalLlmCall(
    state: RunState,
    params: {
      name: string;
      phase: RunPhase;
      parentSpanId?: string;
      kind: UsageKind;
      role: AgentRole;
      startedAtMs: number;
      usage?: {
        provider: string;
        model: string;
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
      };
      telemetry?: {
        messages: ChatMessage[];
        responseText: string;
        ttftMs?: number;
        attempts?: RouterAttemptRecord[];
      };
    },
  ): void {
    const usage = params.usage;
    if (!usage || usage.totalTokens <= 0) return;
    const credits = this.trackCredits(state, { kind: params.kind, ...usage });
    this.recordSpan(state, {
      parentSpanId: params.parentSpanId,
      kind: "LLM_CALL",
      name: params.name,
      phase: params.phase,
      ...usage,
      credits,
      durationMs: Date.now() - params.startedAtMs,
      startedAtMs: params.startedAtMs,
      attributes: params.telemetry
        ? this.buildLlmSpanAttributes({
            runId: state.id,
            role: params.role,
            messages: params.telemetry.messages,
            responseText: params.telemetry.responseText,
            ttftMs: params.telemetry.ttftMs,
            attempts: params.telemetry.attempts,
          })
        : undefined,
    });
  }

  /**
   * One `generateJSON` call with the credit-cap check, stream forwarding,
   * credits and an LLM span (OK or ERROR). Errors are rethrown.
   */
  async generateJson<T>(params: {
    router: MultiModelRouter;
    state: RunState;
    role: AgentRole;
    kind: UsageKind;
    phase: RunPhase;
    spanName: string;
    parentSpanId?: string;
    schema: z.ZodType<T>;
    messages: ChatMessage[];
    deadlineMs?: number;
    timeoutMs?: number;
    maxTokens?: number;
    signal?: AbortSignal;
    onStreamChunk?: StreamCallback;
  }): Promise<{ data: T; provider: string; model: string }> {
    const startMs = Date.now();
    try {
      await this.assertCreditCap(params.state);
      const res = await params.router.generateJSON({
        role: params.role,
        schema: params.schema,
        messages: params.messages,
        signal: params.signal,
        ...(params.deadlineMs !== undefined ? { deadlineMs: params.deadlineMs } : {}),
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
        ...this.streamHandlers(params.state, params.phase, params.role, params.onStreamChunk),
      });
      const credits = this.trackCredits(params.state, {
        kind: params.kind,
        provider: res.provider,
        model: res.model,
        promptTokens: res.promptTokens ?? 0,
        completionTokens: res.completionTokens ?? 0,
        totalTokens: res.totalTokens ?? 0,
        usageEstimated: res.usageEstimated,
      });
      this.recordSpan(params.state, {
        parentSpanId: params.parentSpanId,
        kind: "LLM_CALL",
        name: params.spanName,
        phase: params.phase,
        provider: res.provider,
        model: res.model,
        promptTokens: res.promptTokens ?? 0,
        completionTokens: res.completionTokens ?? 0,
        totalTokens: res.totalTokens ?? 0,
        credits,
        durationMs: Date.now() - startMs,
        startedAtMs: startMs,
        attributes: this.buildLlmSpanAttributes({
          runId: params.state.id,
          role: params.role,
          messages: res.finalMessages ?? params.messages,
          responseText: res.rawText ?? JSON.stringify(res.data, null, 2),
          ttftMs: res.ttftMs,
          attempts: res.attempts,
          finishReason: res.finishReason,
          usageEstimated: res.usageEstimated,
        }),
      });
      return { data: res.data, provider: res.provider, model: res.model };
    } catch (err) {
      const failedAttempts = (err as { routerAttempts?: RouterAttemptRecord[] }).routerAttempts;
      this.recordSpan(params.state, {
        parentSpanId: params.parentSpanId,
        kind: "LLM_CALL",
        name: params.spanName,
        phase: params.phase,
        status: "ERROR",
        durationMs: Date.now() - startMs,
        startedAtMs: startMs,
        error: errorMessage(err),
        attributes: this.buildLlmSpanAttributes({
          runId: params.state.id,
          role: params.role,
          messages: params.messages,
          attempts: failedAttempts,
        }),
      });
      throw err;
    }
  }
}
