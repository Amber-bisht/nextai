import { z } from "zod";
import { toJSONSchema } from "zod/v4/core";
import { isGeminiCliEnabled, runGeminiCliAttempt } from "./gemini-cli";

export type ProviderId = "gemini-cli";
export type AgentRole = "planner" | "coder" | "triage" | "fixer";

export interface ModelTarget {
  provider: ProviderId;
  model: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
}

export interface StreamTokenChunk {
  delta: string;
  channel: "content" | "tool_args";
}

export interface RouterAttemptRecord {
  provider: ProviderId;
  model: string;
  keyIndex: number;
  status: "OK" | "HTTP_ERROR" | "EMPTY" | "NETWORK_ERROR" | "SCHEMA_ERROR";
  httpStatus?: number;
  durationMs: number;
  ttftMs?: number;
  error?: string;
}

export interface RouterCompletionResult {
  message: ChatMessage;
  provider: ProviderId;
  model: string;
  usage?: TokenUsage;
  usageEstimated?: boolean;
  finishReason?: string;
  durationMs?: number;
  ttftMs?: number;
  attempts?: RouterAttemptRecord[];
}

export interface JsonSchemaFormat {
  name: string;
  schema: Record<string, unknown>;
}

export interface ChatCompletionParams {
  role: AgentRole;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  responseFormatJson?: boolean;
  /** Total time allowed for one attempt. Defaults by role. */
  timeoutMs?: number;
  /** Abort an attempt when no stream chunk has arrived for this long. */
  idleTimeoutMs?: number;
  /** Absolute epoch ms: no attempt starts or runs past it. */
  deadlineMs?: number;
  /** For role "fixer": use the coder chain. */
  escalate?: boolean;
  jsonSchema?: JsonSchemaFormat;
  signal?: AbortSignal;
  /** Optional persistent session key reused across turns of a single tool loop (for local CLI). */
  sessionKey?: string;
  onToken?: (chunk: StreamTokenChunk) => void;
  /** Called before a new attempt starts when an earlier attempt already streamed tokens. */
  onStreamReset?: () => void;
}

const PROVIDERS: readonly ProviderId[] = ["gemini-cli"];

const ROLE_TIMEOUT_MS: Record<AgentRole, number> = {
  planner: 90_000,
  triage: 60_000,
  coder: 240_000,
  fixer: 120_000,
};
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const COOLDOWN_RATE_LIMIT_MS = 20_000;
const COOLDOWN_TRANSIENT_MS = 10_000;
const MAX_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_WAIT_MS = 3_000;
const CHARS_PER_TOKEN = 4;

const warnedEnvValues = new Set<string>();
let stateGeneration = 0;

/** Clears warnings and resets router cooldown/dropped-target health state across test cases. */
export function resetRouterStateForTests(): void {
  warnedEnvValues.clear();
  stateGeneration += 1;
}

/** Returns a synthetic marker entry when `gemini-cli` (`agy`) is enabled. */
export function getProviderApiKeys(_provider: ProviderId): string[] {
  return isGeminiCliEnabled() ? ["gemini-cli"] : [];
}

function warnOnce(key: string, message: string): void {
  if (warnedEnvValues.has(key)) return;
  warnedEnvValues.add(key);
  console.warn(`[router] ${message}`);
}

/**
 * Parses `<model>` or `gemini-cli:<model>`. Returns "invalid" for legacy HTTP
 * provider prefixes (nvidia/bedrock/groq/openrouter) or empty model ids.
 */
function parseCliModelTarget(raw: string): ModelTarget | "invalid" {
  const value = raw.trim();
  if (!value) return "invalid";
  const colon = value.indexOf(":");
  if (colon <= 0) {
    return { provider: "gemini-cli", model: value };
  }
  const prefix = value.slice(0, colon).toLowerCase();
  const model = value.slice(colon + 1).trim();
  if (prefix === "gemini-cli" && model) {
    return { provider: "gemini-cli", model };
  }
  return "invalid";
}

function defaultModelForRole(role: AgentRole): string {
  const envRole = role.toUpperCase();
  return (
    process.env[`GEMINI_CLI_${envRole}_MODEL`]?.trim() ||
    process.env.GEMINI_CLI_MODEL?.trim() ||
    "auto"
  );
}

function resolveChain(role: AgentRole): ModelTarget[] {
  const envRole = role.toUpperCase();
  const chainRaw = process.env[`MODEL_${envRole}_CHAIN`];
  if (chainRaw && chainRaw.trim()) {
    const chain: ModelTarget[] = [];
    for (const entry of chainRaw.split(",")) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const parsed = parseCliModelTarget(trimmed);
      if (parsed !== "invalid") {
        chain.push(parsed);
      } else {
        warnOnce(
          `MODEL_${envRole}_CHAIN:${trimmed}`,
          `Ignoring MODEL_${envRole}_CHAIN entry "${trimmed}": only ${PROVIDERS.join(", ")} targets are supported.`,
        );
      }
    }
    if (chain.length > 0) return chain;
    warnOnce(
      `MODEL_${envRole}_CHAIN:empty`,
      `MODEL_${envRole}_CHAIN has no usable gemini-cli entries; using default target.`,
    );
  }

  const single = process.env[`MODEL_${envRole}`]?.trim();
  if (single) {
    const parsed = parseCliModelTarget(single);
    if (parsed !== "invalid") {
      return [parsed];
    }
    warnOnce(
      `MODEL_${envRole}:${single}`,
      `Ignoring MODEL_${envRole}="${single}": only ${PROVIDERS.join(", ")} targets are supported.`,
    );
  }

  return [{ provider: "gemini-cli", model: defaultModelForRole(role) }];
}

/**
 * Resolves the `gemini-cli` (`agy`) model chain for a role.
 * Env: `GEMINI_CLI_MODEL` / `GEMINI_CLI_<ROLE>_MODEL`, `MODEL_<ROLE>`, or `MODEL_<ROLE>_CHAIN`.
 */
export function getRoleTargets(role: AgentRole, opts?: { escalate?: boolean }): ModelTarget[] {
  const effectiveRole: AgentRole = opts?.escalate && role === "fixer" ? "coder" : role;
  return resolveChain(effectiveRole);
}

// ---------------------------------------------------------------------------
// Output & Schema Helpers
// ---------------------------------------------------------------------------

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const withoutThink = stripThinkBlocks(trimmed).trim();
  const unfenced = withoutThink
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  const firstBrace = unfenced.indexOf("{");
  const lastBrace = unfenced.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return unfenced.slice(firstBrace, lastBrace + 1);
  }
  return unfenced;
}

function partialTagSuffix(text: string, tag: string): number {
  const lower = text.toLowerCase();
  for (let len = Math.min(tag.length - 1, lower.length); len > 0; len--) {
    if (tag.startsWith(lower.slice(lower.length - len))) return len;
  }
  return 0;
}

/**
 * Removes `<think>...</think>` blocks from streamed text without buffering the whole response.
 */
export class ThinkStripper {
  private inThink = false;
  private pending = "";
  private trimLeading = false;

  push(text: string): string {
    let rest = this.pending + text;
    this.pending = "";
    let out = "";
    const emit = (segment: string) => {
      if (!segment) return;
      if (this.trimLeading) {
        segment = segment.replace(/^\s+/, "");
        if (!segment) return;
        this.trimLeading = false;
      }
      out += segment;
    };

    while (rest.length > 0) {
      if (this.inThink) {
        const end = rest.toLowerCase().indexOf("</think>");
        if (end === -1) {
          const keep = partialTagSuffix(rest, "</think>");
          this.pending = keep ? rest.slice(rest.length - keep) : "";
          break;
        }
        rest = rest.slice(end + "</think>".length);
        this.inThink = false;
        this.trimLeading = true;
        continue;
      }
      const start = rest.toLowerCase().indexOf("<think>");
      if (start === -1) {
        const keep = partialTagSuffix(rest, "<think>");
        emit(rest.slice(0, rest.length - keep));
        this.pending = keep ? rest.slice(rest.length - keep) : "";
        break;
      }
      emit(rest.slice(0, start));
      rest = rest.slice(start + "<think>".length);
      this.inThink = true;
    }
    return out;
  }

  flush(): string {
    const pending = this.pending;
    this.pending = "";
    if (this.inThink || !pending) return "";
    return this.trimLeading ? pending.replace(/^\s+/, "") : pending;
  }
}

export function stripThinkBlocks(text: string): string {
  const stripper = new ThinkStripper();
  return stripper.push(text) + stripper.flush();
}

function estimateTokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

function messageChars(message: ChatMessage): number {
  let chars = message.content?.length ?? 0;
  for (const tc of message.tool_calls ?? []) {
    chars += tc.function.name.length + tc.function.arguments.length;
  }
  return chars;
}

function estimateUsage(
  messages: ChatMessage[],
  tools: ToolDefinition[] | undefined,
  completionChars: number,
): TokenUsage {
  let promptChars = 0;
  for (const m of messages) promptChars += messageChars(m);
  if (tools && tools.length > 0) promptChars += JSON.stringify(tools).length;
  const promptTokens = estimateTokens(promptChars);
  const completionTokens = estimateTokens(completionChars);
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}

const jsonSchemaCache = new WeakMap<object, JsonSchemaFormat | null>();

/**
 * Builds a JSON Schema from a zod 4 schema. Returns null for schemas that cannot be
 * converted (including zod 3 schemas without `_zod`).
 */
export function zodToJsonSchemaFormat(schema: unknown, name = "response"): JsonSchemaFormat | null {
  if (!schema || typeof schema !== "object") return null;
  if (jsonSchemaCache.has(schema)) return jsonSchemaCache.get(schema) ?? null;
  let result: JsonSchemaFormat | null = null;
  if ("_zod" in schema) {
    try {
      const converted = toJSONSchema(schema as unknown as Parameters<typeof toJSONSchema>[0], {
        io: "input",
        unrepresentable: "any",
      }) as Record<string, unknown>;
      const { $schema: _ignored, ...rest } = converted;
      result = { name: name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "response", schema: rest };
    } catch {
      result = null;
    }
  }
  jsonSchemaCache.set(schema, result);
  return result;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

// ---------------------------------------------------------------------------
// Router Health & MultiModelRouter (gemini-cli only)
// ---------------------------------------------------------------------------

type AbortReason = "idle" | "total" | "deadline" | "cancel";

class CancelledError extends Error {
  constructor() {
    super("Run cancelled by user.");
  }
}

class RouterHealth {
  private generation = stateGeneration;
  private readonly cooldownUntil = new Map<string, number>();
  private readonly droppedTargets = new Set<string>();

  sync(): void {
    if (this.generation === stateGeneration) return;
    this.generation = stateGeneration;
    this.cooldownUntil.clear();
    this.droppedTargets.clear();
  }

  private static targetKey(t: ModelTarget): string {
    return `${t.provider}\u0000${t.model}`;
  }

  cooldownRemaining(t: ModelTarget, now = Date.now()): number {
    const until = this.cooldownUntil.get(RouterHealth.targetKey(t));
    return until && until > now ? until - now : 0;
  }
  setCooldown(t: ModelTarget, ms: number): void {
    this.cooldownUntil.set(RouterHealth.targetKey(t), Date.now() + Math.min(Math.max(ms, 0), MAX_COOLDOWN_MS));
  }
  clearCooldown(t: ModelTarget): void {
    this.cooldownUntil.delete(RouterHealth.targetKey(t));
  }
  isDropped(t: ModelTarget): boolean {
    return this.droppedTargets.has(RouterHealth.targetKey(t));
  }
  drop(t: ModelTarget): void {
    this.droppedTargets.add(RouterHealth.targetKey(t));
  }
}

interface ParsedCompletion {
  message: ChatMessage;
  actualModel?: string;
  usage?: TokenUsage;
  finishReason?: string;
  ttftMs?: number;
  completionChars: number;
}

type AttemptOutcome =
  | { ok: true; parsed: ParsedCompletion; httpStatus: number }
  | {
      ok: false;
      status: RouterAttemptRecord["status"];
      httpStatus?: number;
      error: string;
      ttftMs?: number;
      abortReason?: AbortReason;
    };

export class MultiModelRouter {
  private readonly health = new RouterHealth();

  async chatCompletion(params: ChatCompletionParams): Promise<RouterCompletionResult> {
    if (params.signal?.aborted) {
      throw new CancelledError();
    }
    this.health.sync();

    const targets = getRoleTargets(params.role, { escalate: params.escalate });
    const available = targets.filter((t) => getProviderApiKeys(t.provider).length > 0);

    if (available.length === 0) {
      throw new Error(
        `Gemini CLI (agy) is not available or disabled for role "${params.role}". Install Antigravity CLI (agy) and ensure USE_GEMINI_CLI is not set to "0".`,
      );
    }

    const errors: string[] = [];
    const attempts: RouterAttemptRecord[] = [];
    const callStartedAt = Date.now();
    const deadlineMs = params.deadlineMs;
    const timeoutMs = params.timeoutMs ?? ROLE_TIMEOUT_MS[params.role];
    const idleTimeoutMs = params.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

    const fail = (summary: string): never => {
      const fatal = new Error(`${summary} for role "${params.role}":\n${errors.join("\n")}`) as Error & {
        routerAttempts?: RouterAttemptRecord[];
      };
      fatal.routerAttempts = attempts;
      throw fatal;
    };

    const ready: ModelTarget[] = [];
    const cooling: Array<{ target: ModelTarget; waitMs: number }> = [];
    for (const target of available) {
      if (this.health.isDropped(target)) {
        errors.push(`${target.provider}/${target.model}: skipped (unavailable earlier)`);
        continue;
      }
      const waitMs = this.health.cooldownRemaining(target);
      if (waitMs > 0) cooling.push({ target, waitMs });
      else ready.push(target);
    }
    cooling.sort((a, b) => a.waitMs - b.waitMs);

    let streamDirty = false;
    let attemptsMade = 0;

    const tryTarget = async (target: ModelTarget): Promise<RouterCompletionResult | null> => {
      if (params.signal?.aborted) throw new CancelledError();
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        errors.push("deadline reached before the next attempt");
        return fail("Router deadline reached");
      }
      if (this.health.isDropped(target)) return null;
      if (streamDirty) {
        streamDirty = false;
        params.onStreamReset?.();
      }

      attemptsMade += 1;
      const attemptStartedAt = Date.now();
      let emitted = false;
      const onToken = params.onToken
        ? (chunk: StreamTokenChunk) => {
            emitted = true;
            params.onToken!(chunk);
          }
        : undefined;

      const outcome = await this.runCliAttempt(target, params, {
        timeoutMs,
        idleTimeoutMs,
        deadlineMs,
        onToken,
      });
      const label = `${target.provider}/${target.model}`;

      if (outcome.ok) {
        const { parsed } = outcome;
        const attemptMs = Date.now() - attemptStartedAt;
        this.health.clearCooldown(target);
        const ttftMs = parsed.ttftMs ?? attemptMs;
        const resolvedModel = parsed.actualModel?.trim() || target.model;
        attempts.push({
          provider: target.provider,
          model: resolvedModel,
          keyIndex: 1,
          status: "OK",
          httpStatus: outcome.httpStatus,
          durationMs: attemptMs,
          ttftMs,
        });
        const providerUsage = parsed.usage;
        const usageMissing =
          !providerUsage || (providerUsage.totalTokens === 0 && providerUsage.completionTokens === 0);
        const usage = usageMissing
          ? estimateUsage(params.messages, params.tools, parsed.completionChars)
          : providerUsage;
        return {
          message: parsed.message,
          provider: target.provider,
          model: resolvedModel,
          usage,
          ...(usageMissing ? { usageEstimated: true } : {}),
          ...(parsed.finishReason ? { finishReason: parsed.finishReason } : {}),
          durationMs: Date.now() - callStartedAt,
          ttftMs,
          attempts,
        };
      }

      if (outcome.abortReason === "cancel") throw new CancelledError();
      if (emitted) streamDirty = true;

      errors.push(`${label}: ${outcome.error}`);
      attempts.push({
        provider: target.provider,
        model: target.model,
        keyIndex: 1,
        status: outcome.status,
        ...(outcome.httpStatus !== undefined ? { httpStatus: outcome.httpStatus } : {}),
        durationMs: Date.now() - attemptStartedAt,
        ...(outcome.ttftMs !== undefined ? { ttftMs: outcome.ttftMs } : {}),
        error: outcome.error || "error",
      });

      if (/no longer supported|GOOGLE_CLOUD_PROJECT|not found|exited with (41|55)/i.test(outcome.error)) {
        this.health.drop(target);
      } else if (/429|rate limit|quota/i.test(outcome.error)) {
        this.health.setCooldown(target, COOLDOWN_RATE_LIMIT_MS);
      } else if (outcome.status === "NETWORK_ERROR" && outcome.abortReason !== "deadline") {
        this.health.setCooldown(target, COOLDOWN_TRANSIENT_MS);
      }
      if (outcome.abortReason === "deadline") {
        return fail("Router deadline reached");
      }
      return null;
    };

    for (const target of ready) {
      let result = await tryTarget(target);
      if (
        !result &&
        !streamDirty &&
        errors.length > 0 &&
        /malformed tool_calls JSON|empty gemini-cli output/i.test(errors[errors.length - 1]!)
      ) {
        await sleepAbortable(1_000, params.signal);
        result = await tryTarget(target);
      }
      if (result) return result;
    }

    for (const item of cooling) {
      const waitMs = this.health.cooldownRemaining(item.target);
      const maxWait = attemptsMade === 0 ? Math.min(MAX_COOLDOWN_MS, timeoutMs) : MAX_COOLDOWN_WAIT_MS;
      const pastDeadline = deadlineMs !== undefined && Date.now() + waitMs >= deadlineMs;
      if (waitMs > maxWait || pastDeadline) {
        errors.push(
          `${item.target.provider}/${item.target.model}: skipped (cooling down for ${Math.ceil(waitMs / 1000)}s)`,
        );
        continue;
      }
      await sleepAbortable(waitMs, params.signal);
      const result = await tryTarget(item.target);
      if (result) return result;
    }

    return fail("Gemini CLI failed");
  }

  private async runCliAttempt(
    target: ModelTarget,
    params: ChatCompletionParams,
    ctx: {
      timeoutMs: number;
      idleTimeoutMs: number;
      deadlineMs?: number;
      onToken?: (chunk: StreamTokenChunk) => void;
    },
  ): Promise<AttemptOutcome> {
    const remainingToDeadline =
      ctx.deadlineMs !== undefined ? Math.max(0, ctx.deadlineMs - Date.now()) : Number.POSITIVE_INFINITY;
    const effectiveTimeoutMs = Math.min(ctx.timeoutMs, remainingToDeadline);
    if (effectiveTimeoutMs <= 0) {
      return {
        ok: false,
        status: "NETWORK_ERROR",
        abortReason: "deadline",
        error: "deadline reached during the attempt",
      };
    }

    const stripper = new ThinkStripper();
    const wrappedOnToken = ctx.onToken
      ? (delta: string, channel: "content" | "tool_args") => {
          if (channel === "content") {
            const visible = stripper.push(delta);
            if (visible) ctx.onToken!({ delta: visible, channel: "content" });
            return;
          }
          ctx.onToken!({ delta, channel });
        }
      : undefined;

    try {
      const result = await runGeminiCliAttempt({
        model: target.model,
        messages: params.messages,
        tools: params.tools,
        jsonSchema: params.jsonSchema?.schema,
        responseFormat: params.responseFormatJson ? { type: "json_object" } : undefined,
        timeoutMs: effectiveTimeoutMs,
        idleTimeoutMs: ctx.idleTimeoutMs,
        sessionKey: params.sessionKey,
        signal: params.signal,
        onToken: wrappedOnToken,
      });

      const flushed = stripper.flush();
      if (flushed && ctx.onToken) {
        ctx.onToken({ delta: flushed, channel: "content" });
      }

      const cleanContent = result.content ? stripThinkBlocks(result.content) : "";
      if (!cleanContent && result.toolCalls.length === 0) {
        return { ok: false, status: "EMPTY", httpStatus: 200, error: "empty gemini-cli output" };
      }
      const completionChars =
        cleanContent.length +
        result.toolCalls.reduce((n, tc) => n + tc.function.arguments.length, 0);
      return {
        ok: true,
        httpStatus: 200,
        parsed: {
          message: {
            role: "assistant",
            content: cleanContent || null,
            ...(result.toolCalls.length > 0 ? { tool_calls: result.toolCalls } : {}),
          },
          ...(result.rawModel ? { actualModel: result.rawModel } : {}),
          finishReason: result.finishReason,
          completionChars,
          ...(result.ttftMs !== undefined ? { ttftMs: result.ttftMs } : {}),
          usage: {
            promptTokens: result.promptTokens,
            completionTokens: result.completionTokens,
            totalTokens: result.totalTokens,
            ...(result.cacheReadTokens !== undefined ? { cacheReadTokens: result.cacheReadTokens } : {}),
          },
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (params.signal?.aborted) {
        return {
          ok: false,
          status: "NETWORK_ERROR",
          abortReason: "cancel",
          error: "Run cancelled by user.",
        };
      }
      if (msg.includes("timed out")) {
        return {
          ok: false,
          status: "NETWORK_ERROR",
          abortReason: effectiveTimeoutMs < ctx.timeoutMs ? "deadline" : "total",
          error: msg.slice(0, 200),
        };
      }
      return { ok: false, status: "NETWORK_ERROR", error: msg.slice(0, 200) };
    }
  }

  async generateJSON<T>(params: {
    role: AgentRole;
    messages: ChatMessage[];
    schema: z.ZodType<T>;
    timeoutMs?: number;
    idleTimeoutMs?: number;
    maxTokens?: number;
    deadlineMs?: number;
    escalate?: boolean;
    signal?: AbortSignal;
    onToken?: (chunk: StreamTokenChunk) => void;
    onStreamReset?: () => void;
  }): Promise<{
    data: T;
    provider: ProviderId;
    model: string;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens: number;
    usageEstimated?: boolean;
    finishReason?: string;
    durationMs?: number;
    ttftMs?: number;
    attempts?: RouterAttemptRecord[];
    rawText?: string;
    finalMessages?: ChatMessage[];
  }> {
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let usageEstimated = false;
    let attemptMessages = [...params.messages];
    let lastError: unknown;
    const allAttempts: RouterAttemptRecord[] = [];
    const jsonStartedAt = Date.now();
    const jsonSchema = zodToJsonSchemaFormat(params.schema, `${params.role}_response`) ?? undefined;
    let emittedTokens = false;
    const onToken = params.onToken
      ? (chunk: StreamTokenChunk) => {
          emittedTokens = true;
          params.onToken!(chunk);
        }
      : undefined;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && emittedTokens) {
        emittedTokens = false;
        params.onStreamReset?.();
      }
      let res: RouterCompletionResult;
      try {
        res = await this.chatCompletion({
          role: params.role,
          messages: attemptMessages,
          responseFormatJson: true,
          ...(jsonSchema ? { jsonSchema } : {}),
          temperature: 0.1,
          maxTokens: params.maxTokens ?? 8192,
          timeoutMs: params.timeoutMs,
          idleTimeoutMs: params.idleTimeoutMs,
          deadlineMs: params.deadlineMs,
          escalate: params.escalate,
          signal: params.signal,
          onToken,
          onStreamReset: params.onStreamReset,
        });
      } catch (err) {
        const failedAttempts = (err as { routerAttempts?: RouterAttemptRecord[] }).routerAttempts;
        if (failedAttempts) allAttempts.push(...failedAttempts);
        const wrapped = err as Error & { routerAttempts?: RouterAttemptRecord[] };
        if (allAttempts.length > 0) wrapped.routerAttempts = allAttempts;
        throw err;
      }

      if (res.attempts) {
        allAttempts.push(...res.attempts);
      }
      promptTokens += res.usage?.promptTokens ?? 0;
      completionTokens += res.usage?.completionTokens ?? 0;
      totalTokens += res.usage?.totalTokens ?? 0;
      if (res.usageEstimated) usageEstimated = true;

      const raw = res.message.content ?? "";
      try {
        const jsonText = extractJsonObject(raw);
        const parsed = JSON.parse(jsonText);
        const validated = params.schema.parse(parsed);
        return {
          data: validated,
          provider: res.provider,
          model: res.model,
          promptTokens,
          completionTokens,
          totalTokens,
          ...(usageEstimated ? { usageEstimated } : {}),
          ...(res.finishReason ? { finishReason: res.finishReason } : {}),
          durationMs: Date.now() - jsonStartedAt,
          ttftMs: res.ttftMs,
          attempts: allAttempts,
          rawText: raw,
          finalMessages: attemptMessages,
        };
      } catch (err) {
        lastError = err;
        const okAttempt = res.attempts?.[res.attempts.length - 1];
        allAttempts.push({
          provider: res.provider,
          model: res.model,
          keyIndex: okAttempt?.keyIndex ?? 1,
          status: "SCHEMA_ERROR",
          durationMs: res.durationMs ?? 0,
          ttftMs: res.ttftMs,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        });
        const truncatedNote =
          res.finishReason === "length"
            ? " Your output was cut off at the token limit: keep the JSON shorter (fewer, terser fields)."
            : "";
        attemptMessages = [
          ...params.messages,
          { role: "assistant", content: raw.slice(0, 3000) },
          {
            role: "user",
            content: `Your previous response failed JSON/schema validation: ${
              err instanceof Error ? err.message : String(err)
            }.${truncatedNote} Return ONLY valid JSON matching the required schema.`,
          },
        ];
      }
    }

    const fatal = (lastError instanceof Error ? lastError : new Error(String(lastError))) as Error & {
      routerAttempts?: RouterAttemptRecord[];
    };
    if (allAttempts.length > 0) fatal.routerAttempts = allAttempts;
    throw fatal;
  }
}
