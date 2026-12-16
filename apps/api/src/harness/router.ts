import { z } from "zod";
import { toJSONSchema } from "zod/v4/core";
import { isGeminiCliEnabled, runGeminiCliAttempt } from "./gemini-cli";

export type ProviderId = "nvidia" | "bedrock" | "gemini-cli";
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
  /** Total time allowed for one attempt (one target + key). Defaults by role. */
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

const PROVIDERS: readonly ProviderId[] = ["gemini-cli", "bedrock", "nvidia"];

function resolveBedrockEndpoint(): string {
  const override = process.env.BEDROCK_BASE_URL?.trim() || process.env.BEDROCK_ENDPOINT?.trim();
  if (override) {
    if (override.endsWith("/chat/completions")) return override;
    return `${override.replace(/\/+$/, "")}/chat/completions`;
  }
  const region = process.env.AWS_REGION?.trim() || process.env.BEDROCK_REGION?.trim() || "us-east-1";
  return `https://bedrock-mantle.${region}.api.aws/v1/chat/completions`;
}

function resolveProviderEndpoint(provider: Exclude<ProviderId, "gemini-cli">): string {
  if (provider === "bedrock") return resolveBedrockEndpoint();
  return "https://integrate.api.nvidia.com/v1/chat/completions";
}

const PROVIDER_ENV_PREFIX: Record<Exclude<ProviderId, "gemini-cli">, string> = {
  nvidia: "NVIDIA_API_KEY",
  bedrock: "BEDROCK_API_KEY",
};

const ROLE_TIMEOUT_MS: Record<AgentRole, number> = {
  planner: 75_000,
  triage: 45_000,
  coder: 180_000,
  fixer: 90_000,
};
const DEFAULT_IDLE_TIMEOUT_MS = 20_000;
const COOLDOWN_429_MS = 20_000;
const COOLDOWN_5XX_MS = 10_000;
const COOLDOWN_NETWORK_MS = 10_000;
const MAX_COOLDOWN_MS = 60_000;
/** A cooling target+key is waited for only this long when other targets remain. */
const MAX_COOLDOWN_WAIT_MS = 3_000;
const CHARS_PER_TOKEN = 4;

type OptionalParam = "stream" | "stream_options" | "response_format" | "json_schema";
const OPTIONAL_PARAM_DROP_ORDER: OptionalParam[] = ["stream_options", "json_schema", "response_format", "stream"];

// ---------------------------------------------------------------------------
// Process-level state (keys, rotation, warnings). Health memory lives on the
// router instance; `stateGeneration` lets resetRouterStateForTests clear it too.
// ---------------------------------------------------------------------------

interface KeyCacheEntry {
  numberedVars: string[];
  signature: string;
  keys: string[];
}

const keyCache = new Map<ProviderId, KeyCacheEntry>();
const keyCursor: Record<ProviderId, number> = { nvidia: 0, bedrock: 0, "gemini-cli": 0 };
const warnedEnvValues = new Set<string>();
let stateGeneration = 0;

const toolCallTag = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
let toolCallSeq = 0;
function newToolCallId(): string {
  toolCallSeq += 1;
  return `call_${toolCallTag}_${toolCallSeq.toString(36)}`;
}

/** Clears the key cache, rotation cursors, warnings, and (lazily) every router's cooldowns and capability cache. */
export function resetRouterStateForTests(): void {
  keyCache.clear();
  for (const p of PROVIDERS) keyCursor[p] = 0;
  warnedEnvValues.clear();
  stateGeneration += 1;
}

function keySignature(prefix: string, numberedVars: string[]): string {
  return [prefix, `${prefix}S`, ...numberedVars].map((n) => process.env[n] ?? "").join("\u0000");
}

/**
 * Collects any number of API keys for a provider from env:
 * - <PREFIX> (e.g. GROQ_API_KEY)
 * - <PREFIX>_1, <PREFIX>_2, ... <PREFIX>_N (sorted numerically)
 * - <PREFIX>S (comma/whitespace-separated list, e.g. GROQ_API_KEYS)
 *
 * The env scan for numbered variables happens once per process (resetRouterStateForTests
 * clears it). The values are re-checked with a few direct lookups, so a changed key is
 * picked up without rescanning process.env.
 */
export function getProviderApiKeys(provider: ProviderId): string[] {
  if (provider === "gemini-cli") {
    return isGeminiCliEnabled() ? ["gemini-cli"] : [];
  }
  const prefix = PROVIDER_ENV_PREFIX[provider];
  let entry = keyCache.get(provider);
  if (!entry) {
    const numbered = new RegExp(`^${prefix}_(\\d+)$`);
    const numberedVars = Object.keys(process.env)
      .filter((k) => numbered.test(k))
      .sort((a, b) => Number(a.slice(prefix.length + 1)) - Number(b.slice(prefix.length + 1)));
    entry = { numberedVars, signature: "", keys: [] };
    keyCache.set(provider, entry);
  }
  const extraVars = provider === "bedrock" ? ["AWS_BEARER_TOKEN_BEDROCK"] : [];
  const signature = `${keySignature(prefix, entry.numberedVars)}\u0000${extraVars
    .map((v) => process.env[v] ?? "")
    .join("\u0000")}`;
  if (signature === entry.signature && entry.keys.length > 0) return entry.keys;

  const rawValues: string[] = [];
  if (process.env[prefix]) rawValues.push(process.env[prefix]!);
  for (const envName of entry.numberedVars) {
    if (process.env[envName]) rawValues.push(process.env[envName]!);
  }
  for (const extra of extraVars) {
    if (process.env[extra]) rawValues.push(process.env[extra]!);
  }
  const plural = process.env[`${prefix}S`];
  if (plural) rawValues.push(...plural.split(/[\s,]+/));

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawValues) {
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      unique.push(trimmed);
    }
  }
  entry.signature = signature;
  entry.keys = unique;
  return unique;
}

function getRotatedProviderKeys(provider: ProviderId): string[] {
  const keys = getProviderApiKeys(provider);
  if (keys.length <= 1) return keys;
  const start = keyCursor[provider] % keys.length;
  keyCursor[provider] = (start + 1) % keys.length;
  return [...keys.slice(start), ...keys.slice(0, start)];
}

// ---------------------------------------------------------------------------
// Role chains
// ---------------------------------------------------------------------------

const DEFAULT_CHAINS: Record<AgentRole, ModelTarget[]> = {
  planner: [
    { provider: "nvidia", model: "nvidia/nemotron-3-ultra-550b-a55b" },
    { provider: "nvidia", model: "nvidia/nemotron-3.5-super-vl-120b-a12b" },
    { provider: "nvidia", model: "poolside/laguna-xs-2.1" },
  ],
  coder: [
    { provider: "nvidia", model: "poolside/laguna-xs-2.1" },
    { provider: "nvidia", model: "nvidia/nemotron-3-ultra-550b-a55b" },
    { provider: "nvidia", model: "qwen/qwen4-35b-a3b" },
  ],
  triage: [
    { provider: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b" },
    { provider: "nvidia", model: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning" },
    { provider: "nvidia", model: "qwen/qwen4-35b-a3b" },
  ],
  fixer: [
    { provider: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b" },
    { provider: "nvidia", model: "poolside/laguna-xs-2.1" },
    { provider: "nvidia", model: "qwen/qwen4-35b-a3b" },
  ],
};

function getBedrockModelForRole(role: AgentRole): string {
  const envRole = role.toUpperCase();
  return (
    process.env[`BEDROCK_${envRole}_MODEL`]?.trim() ||
    process.env.BEDROCK_MODEL?.trim() ||
    "anthropic.claude-sonnet-4-5-20250929-v1:0"
  );
}

function warnOnce(key: string, message: string): void {
  if (warnedEnvValues.has(key)) return;
  warnedEnvValues.add(key);
  console.warn(`[router] ${message}`);
}

function isProviderId(value: string): value is ProviderId {
  return (PROVIDERS as readonly string[]).includes(value);
}

/**
 * Parses `provider:model`. Returns null for a bare model id (no provider prefix) and
 * "invalid" for something that looks like `unknown-provider:model`.
 */
function parseProviderModel(raw: string): ModelTarget | null | "invalid" {
  const value = raw.trim();
  const colon = value.indexOf(":");
  if (colon <= 0) return null;
  const prefix = value.slice(0, colon).toLowerCase();
  const model = value.slice(colon + 1).trim();
  if (isProviderId(prefix)) return model ? { provider: prefix, model } : "invalid";
  // `vendor/model:free` style ids carry a colon but are bare model ids.
  if (/[/.]/.test(prefix)) return null;
  return "invalid";
}

function isFreeTierDisabled(): boolean {
  const raw = (process.env.ROUTER_DISABLE_FREE_TIER ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function resolveChain(role: AgentRole): ModelTarget[] {
  const envRole = role.toUpperCase();
  const chainRaw = process.env[`MODEL_${envRole}_CHAIN`];
  if (chainRaw && chainRaw.trim()) {
    const chain: ModelTarget[] = [];
    for (const entry of chainRaw.split(",")) {
      if (!entry.trim()) continue;
      const parsed = parseProviderModel(entry);
      if (parsed && parsed !== "invalid") {
        chain.push(parsed);
      } else {
        warnOnce(
          `MODEL_${envRole}_CHAIN:${entry.trim()}`,
          `Ignoring MODEL_${envRole}_CHAIN entry "${entry.trim()}": expected provider:model with provider one of ${PROVIDERS.join(", ")}.`,
        );
      }
    }
    if (chain.length > 0) return chain;
    warnOnce(`MODEL_${envRole}_CHAIN:empty`, `MODEL_${envRole}_CHAIN has no usable entries; using the default chain.`);
  }

  const chain = DEFAULT_CHAINS[role].map((t) => ({ ...t }));
  if (getProviderApiKeys("bedrock").length > 0) {
    chain.unshift({ provider: "bedrock", model: getBedrockModelForRole(role) });
  }
  const single = process.env[`MODEL_${envRole}`]?.trim();
  if (single) {
    const parsed = parseProviderModel(single);
    if (parsed === "invalid") {
      warnOnce(
        `MODEL_${envRole}:${single}`,
        `Ignoring MODEL_${envRole}="${single}": unknown provider (expected one of ${PROVIDERS.join(", ")}).`,
      );
    } else if (parsed) {
      chain[0] = parsed;
    } else {
      chain[0] = { provider: chain[0]!.provider, model: single };
    }
  }
  if (!single && isGeminiCliEnabled() && !chain.some((t) => t.provider === "gemini-cli")) {
    chain.unshift({
      provider: "gemini-cli",
      model: process.env.GEMINI_CLI_MODEL?.trim() || "auto",
    });
  }
  return chain;
}

/**
 * Free-tier default routing with automatic fallback.
 * Env: MODEL_<ROLE> (model id, or provider:model) replaces the first target;
 * MODEL_<ROLE>_CHAIN (comma-separated provider:model) replaces the whole chain;
 * ROUTER_DISABLE_FREE_TIER=1 drops `:free` targets.
 */
export function getRoleTargets(role: AgentRole, opts?: { escalate?: boolean }): ModelTarget[] {
  const effectiveRole: AgentRole = opts?.escalate && role === "fixer" ? "coder" : role;
  let chain = resolveChain(effectiveRole);
  if (isFreeTierDisabled()) {
    chain = chain.filter((t) => !t.model.endsWith(":free"));
  }
  return chain;
}

// ---------------------------------------------------------------------------
// Output helpers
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

/** Longest suffix of `text` that is a proper prefix of `tag` (case-insensitive). */
function partialTagSuffix(text: string, tag: string): number {
  const lower = text.toLowerCase();
  for (let len = Math.min(tag.length - 1, lower.length); len > 0; len--) {
    if (tag.startsWith(lower.slice(lower.length - len))) return len;
  }
  return 0;
}

/**
 * Removes `<think>…</think>` blocks from streamed text without buffering the whole
 * response: only a possible partial tag at the end of a chunk is held back. An
 * unterminated `<think>` drops everything after it.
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
    const segment = this.trimLeading ? pending.replace(/^\s+/, "") : pending;
    return segment;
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

interface RawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

function toTokenUsage(raw: RawUsage | undefined, previous?: TokenUsage): TokenUsage | undefined {
  if (!raw) return previous;
  const promptTokens = raw.prompt_tokens ?? previous?.promptTokens ?? 0;
  const completionTokens = raw.completion_tokens ?? previous?.completionTokens ?? 0;
  const totalTokens = raw.total_tokens ?? previous?.totalTokens ?? promptTokens + completionTokens;
  return { promptTokens, completionTokens, totalTokens };
}

interface RawToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: unknown };
}

function normaliseToolCalls(raw: RawToolCall[] | undefined): ToolCall[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ToolCall[] = [];
  for (const tc of raw) {
    const name = tc.function?.name ?? "";
    if (!name) continue;
    const args = tc.function?.arguments;
    let id = typeof tc.id === "string" && tc.id.trim() ? tc.id : newToolCallId();
    if (seen.has(id)) id = newToolCallId();
    seen.add(id);
    out.push({
      id,
      type: "function",
      function: {
        name,
        arguments: typeof args === "string" ? args : args === undefined ? "" : JSON.stringify(args),
      },
    });
  }
  return out;
}

function normaliseAssistantMessage(content: string, toolCalls: ToolCall[]): ChatMessage {
  return {
    role: "assistant",
    content: content || null,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
}

/** Keeps only the fields the chat-completions API defines, dropping provider extras. */
function toWireMessage(m: ChatMessage): Record<string, unknown> {
  const wire: Record<string, unknown> = { role: m.role, content: m.content };
  if (m.role === "tool" && m.tool_call_id) wire.tool_call_id = m.tool_call_id;
  if (m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0) {
    wire.tool_calls = m.tool_calls.map((tc) => ({
      id: tc.id,
      type: "function",
      function: { name: tc.function.name, arguments: tc.function.arguments },
    }));
  }
  return wire;
}

const jsonSchemaCache = new WeakMap<object, JsonSchemaFormat | null>();

/**
 * Builds a JSON Schema from a zod 4 schema. Returns null for schemas that cannot be
 * converted (including zod 3 schemas, which have no `_zod` internals).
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

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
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
// SSE parsing
// ---------------------------------------------------------------------------

interface OpenAiStreamDeltaChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: RawUsage;
  error?: { message?: string } | string;
}

class StreamProviderError extends Error {}

interface ParsedCompletion {
  message: ChatMessage;
  usage?: TokenUsage;
  finishReason?: string;
  ttftMs?: number;
  /** Characters the model generated, including `<think>` text and tool-call arguments. */
  completionChars: number;
}

async function readOpenAiSseCompletion(
  res: Response,
  onToken: (chunk: StreamTokenChunk) => void,
  streamStartMs: number,
  readChunk: (reader: ReadableStreamDefaultReader<Uint8Array>) => Promise<{ done: boolean; value?: Uint8Array }>,
): Promise<ParsedCompletion> {
  const body = res.body;
  if (!body) {
    throw new Error("Streaming response had no body.");
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const stripper = new ThinkStripper();
  let buffer = "";
  let content = "";
  let completionChars = 0;
  const toolCallsByIdx = new Map<number, { id?: string; name: string; arguments: string }>();
  let lastToolIdx = -1;
  let usage: TokenUsage | undefined;
  let finishReason: string | undefined;
  let ttftMs: number | undefined;

  const markFirstToken = () => {
    if (ttftMs === undefined) ttftMs = Math.max(0, Date.now() - streamStartMs);
  };
  const emitContent = (visible: string) => {
    if (!visible) return;
    content += visible;
    onToken({ delta: visible, channel: "content" });
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;

    let parsed: OpenAiStreamDeltaChunk;
    try {
      parsed = JSON.parse(payload) as OpenAiStreamDeltaChunk;
    } catch {
      return; // partial or non-JSON keepalive frame
    }
    if (parsed.error) {
      const msg = typeof parsed.error === "string" ? parsed.error : parsed.error.message;
      throw new StreamProviderError(`stream error: ${msg ?? "unknown provider error"}`);
    }
    if (parsed.usage) usage = toTokenUsage(parsed.usage, usage);
    const choice = parsed.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const delta = choice?.delta;
    if (!delta) return;

    if (typeof delta.content === "string" && delta.content.length > 0) {
      markFirstToken();
      completionChars += delta.content.length;
      emitContent(stripper.push(delta.content));
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        let idx: number;
        if (typeof tc.index === "number") {
          idx = tc.index;
        } else if (tc.id && lastToolIdx >= 0 && toolCallsByIdx.get(lastToolIdx)?.id !== tc.id) {
          idx = lastToolIdx + 1;
        } else {
          idx = Math.max(lastToolIdx, 0);
        }
        lastToolIdx = Math.max(lastToolIdx, idx);
        const existing = toolCallsByIdx.get(idx) ?? { name: "", arguments: "" };
        if (tc.id) existing.id = tc.id;
        if (tc.function?.name) {
          markFirstToken();
          existing.name += tc.function.name;
          completionChars += tc.function.name.length;
          onToken({ delta: `${tc.function.name}(`, channel: "tool_args" });
        }
        if (tc.function?.arguments) {
          markFirstToken();
          existing.arguments += tc.function.arguments;
          completionChars += tc.function.arguments.length;
          onToken({ delta: tc.function.arguments, channel: "tool_args" });
        }
        toolCallsByIdx.set(idx, existing);
      }
    }
  };

  try {
    while (true) {
      const { done, value } = await readChunk(reader);
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) processLine(line);
    }
    buffer += decoder.decode();
    if (buffer.trim()) processLine(buffer);
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  }
  emitContent(stripper.flush());

  const toolCalls = normaliseToolCalls(
    Array.from(toolCallsByIdx.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, tc]) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } })),
  );

  return {
    message: normaliseAssistantMessage(content, toolCalls),
    usage,
    finishReason,
    ttftMs,
    completionChars,
  };
}

interface NonStreamResponse {
  choices?: Array<{
    message?: { content?: unknown; tool_calls?: RawToolCall[] };
    finish_reason?: string | null;
  }>;
  usage?: RawUsage;
}

function parseNonStreamCompletion(data: NonStreamResponse): ParsedCompletion | null {
  const choice = data.choices?.[0];
  const msg = choice?.message;
  if (!msg) return null;
  const rawContent = typeof msg.content === "string" ? msg.content : "";
  const toolCalls = normaliseToolCalls(msg.tool_calls);
  let completionChars = rawContent.length;
  for (const tc of toolCalls) completionChars += tc.function.name.length + tc.function.arguments.length;
  return {
    message: normaliseAssistantMessage(stripThinkBlocks(rawContent), toolCalls),
    usage: toTokenUsage(data.usage),
    finishReason: choice?.finish_reason ?? undefined,
    completionChars,
  };
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

interface PlanItem {
  target: ModelTarget;
  apiKey: string;
  keyIndex: number;
}

type AbortReason = "idle" | "total" | "deadline" | "cancel";

class CancelledError extends Error {
  constructor() {
    super("Run cancelled by user.");
  }
}

/** Per-instance memory of failing targets, keys and unsupported parameters. */
class RouterHealth {
  private generation = stateGeneration;
  private readonly cooldownUntil = new Map<string, number>();
  private readonly droppedTargets = new Set<string>();
  private readonly deadKeys = new Set<string>();
  private readonly unsupported = new Map<string, Set<OptionalParam>>();

  sync(): void {
    if (this.generation === stateGeneration) return;
    this.generation = stateGeneration;
    this.cooldownUntil.clear();
    this.droppedTargets.clear();
    this.deadKeys.clear();
    this.unsupported.clear();
  }

  private static targetKey(t: ModelTarget): string {
    return `${t.provider}\u0000${t.model}`;
  }
  private static pairKey(t: ModelTarget, apiKey: string): string {
    return `${t.provider}\u0000${t.model}\u0000${apiKey}`;
  }

  cooldownRemaining(t: ModelTarget, apiKey: string, now = Date.now()): number {
    const until = this.cooldownUntil.get(RouterHealth.pairKey(t, apiKey));
    return until && until > now ? until - now : 0;
  }
  setCooldown(t: ModelTarget, apiKey: string, ms: number): void {
    this.cooldownUntil.set(RouterHealth.pairKey(t, apiKey), Date.now() + Math.min(Math.max(ms, 0), MAX_COOLDOWN_MS));
  }
  clearCooldown(t: ModelTarget, apiKey: string): void {
    this.cooldownUntil.delete(RouterHealth.pairKey(t, apiKey));
  }
  isDropped(t: ModelTarget): boolean {
    return this.droppedTargets.has(RouterHealth.targetKey(t));
  }
  drop(t: ModelTarget): void {
    this.droppedTargets.add(RouterHealth.targetKey(t));
  }
  isKeyDead(provider: ProviderId, apiKey: string): boolean {
    return this.deadKeys.has(`${provider}\u0000${apiKey}`);
  }
  markKeyDead(provider: ProviderId, apiKey: string): void {
    this.deadKeys.add(`${provider}\u0000${apiKey}`);
  }
  unsupportedParams(t: ModelTarget): Set<OptionalParam> {
    return new Set(this.unsupported.get(RouterHealth.targetKey(t)) ?? []);
  }
  markUnsupported(t: ModelTarget, params: OptionalParam[]): void {
    if (params.length === 0) return;
    const key = RouterHealth.targetKey(t);
    const set = this.unsupported.get(key) ?? new Set<OptionalParam>();
    for (const p of params) set.add(p);
    this.unsupported.set(key, set);
  }
}

type AttemptOutcome =
  | { ok: true; parsed: ParsedCompletion; httpStatus: number }
  | {
      ok: false;
      status: RouterAttemptRecord["status"];
      httpStatus?: number;
      error: string;
      ttftMs?: number;
      retryAfterMs?: number;
      abortReason?: AbortReason;
    };

function pickParamToDrop(sent: OptionalParam[], errText: string): OptionalParam | undefined {
  const lower = errText.toLowerCase();
  if (sent.includes("stream_options") && lower.includes("stream_options")) return "stream_options";
  if (sent.includes("json_schema") && (lower.includes("json_schema") || lower.includes("response_format"))) {
    return "json_schema";
  }
  if (sent.includes("response_format") && lower.includes("response_format")) return "response_format";
  return OPTIONAL_PARAM_DROP_ORDER.find((p) => sent.includes(p));
}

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
        `No API key configured for role "${params.role}". Set NVIDIA_API_KEY or BEDROCK_API_KEY (or use local Gemini CLI).`,
      );
    }

    const errors: string[] = [];
    const attempts: RouterAttemptRecord[] = [];
    const callStartedAt = Date.now();
    const deadlineMs = params.deadlineMs;
    const timeoutMs = params.timeoutMs ?? ROLE_TIMEOUT_MS[params.role];
    const idleTimeoutMs = params.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const wireMessages = params.messages.map(toWireMessage);

    const fail = (summary: string): never => {
      const fatal = new Error(`${summary} for role "${params.role}":\n${errors.join("\n")}`) as Error & {
        routerAttempts?: RouterAttemptRecord[];
      };
      fatal.routerAttempts = attempts;
      throw fatal;
    };

    // Build the attempt plan: ready target+key pairs first, cooling ones last.
    const ready: PlanItem[] = [];
    const cooling: Array<PlanItem & { waitMs: number }> = [];
    for (const target of available) {
      if (this.health.isDropped(target)) {
        errors.push(`${target.provider}/${target.model}: skipped (unavailable earlier: 404/410)`);
        continue;
      }
      const keys = getRotatedProviderKeys(target.provider);
      keys.forEach((apiKey, i) => {
        if (this.health.isKeyDead(target.provider, apiKey)) {
          errors.push(`${target.provider}/${target.model} (key #${i + 1}): skipped (key rejected earlier: 401/403)`);
          return;
        }
        const waitMs = this.health.cooldownRemaining(target, apiKey);
        if (waitMs > 0) cooling.push({ target, apiKey, keyIndex: i + 1, waitMs });
        else ready.push({ target, apiKey, keyIndex: i + 1 });
      });
    }
    cooling.sort((a, b) => a.waitMs - b.waitMs);

    let streamDirty = false;
    let attemptsMade = 0;
    const oversizedTargets = new Set<string>();

    const tryItem = async (item: PlanItem): Promise<RouterCompletionResult | null> => {
      if (params.signal?.aborted) throw new CancelledError();
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        errors.push("deadline reached before the next attempt");
        return fail("Router deadline reached");
      }
      const targetKey = `${item.target.provider}\u0000${item.target.model}`;
      if (oversizedTargets.has(targetKey)) {
        errors.push(`${item.target.provider}/${item.target.model} (key #${item.keyIndex}): skipped (prompt exceeds target limit: 413)`);
        return null;
      }
      if (this.health.isDropped(item.target) || this.health.isKeyDead(item.target.provider, item.apiKey)) {
        return null;
      }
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

      const outcome = await this.runAttempt(item, params, {
        wireMessages,
        timeoutMs,
        idleTimeoutMs,
        deadlineMs,
        attemptStartedAt,
        onToken,
      });
      const { target, keyIndex } = item;
      const label = `${target.provider}/${target.model} (key #${keyIndex})`;

      if (outcome.ok) {
        const { parsed } = outcome;
        const attemptMs = Date.now() - attemptStartedAt;
        this.health.clearCooldown(target, item.apiKey);
        const ttftMs = parsed.ttftMs ?? attemptMs;
        attempts.push({
          provider: target.provider,
          model: target.model,
          keyIndex,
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
          model: target.model,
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

      errors.push(
        outcome.httpStatus !== undefined
          ? `${label} HTTP ${outcome.httpStatus}: ${outcome.error}`
          : `${label}: ${outcome.error}`,
      );
      attempts.push({
        provider: target.provider,
        model: target.model,
        keyIndex,
        status: outcome.status,
        ...(outcome.httpStatus !== undefined ? { httpStatus: outcome.httpStatus } : {}),
        durationMs: Date.now() - attemptStartedAt,
        ...(outcome.ttftMs !== undefined ? { ttftMs: outcome.ttftMs } : {}),
        error: outcome.error || (outcome.httpStatus ? `HTTP ${outcome.httpStatus}` : "error"),
      });

      const http = outcome.httpStatus;
      if (http === 429) {
        this.health.setCooldown(target, item.apiKey, outcome.retryAfterMs ?? COOLDOWN_429_MS);
      } else if (http === 413) {
        // Request payload/TPM limit belongs to the target model, so retrying other keys for this call won't fit either.
        oversizedTargets.add(targetKey);
      } else if (http !== undefined && http >= 500) {
        this.health.setCooldown(target, item.apiKey, outcome.retryAfterMs ?? COOLDOWN_5XX_MS);
      } else if (http === 404 || http === 410) {
        this.health.drop(target);
      } else if (http === 401 || http === 403) {
        this.health.markKeyDead(target.provider, item.apiKey);
      } else if (http === 400 && /DEGRADED|cannot be invoked/i.test(outcome.error)) {
        this.health.drop(target);
      } else if (
        target.provider === "gemini-cli" &&
        /no longer supported|GOOGLE_CLOUD_PROJECT|not found|exited with (41|55)/i.test(outcome.error)
      ) {
        this.health.drop(target);
      } else if (outcome.status === "NETWORK_ERROR" && outcome.abortReason !== "deadline") {
        this.health.setCooldown(target, item.apiKey, COOLDOWN_NETWORK_MS);
      }
      if (outcome.abortReason === "deadline") {
        return fail("Router deadline reached");
      }
      return null;
    };

    for (const item of ready) {
      const result = await tryItem(item);
      if (result) return result;
    }

    for (const item of cooling) {
      const waitMs = this.health.cooldownRemaining(item.target, item.apiKey);
      // Wait for a cooling pair only briefly, unless nothing else has been tried at all.
      const maxWait = attemptsMade === 0 ? Math.min(MAX_COOLDOWN_MS, timeoutMs) : MAX_COOLDOWN_WAIT_MS;
      const pastDeadline = deadlineMs !== undefined && Date.now() + waitMs >= deadlineMs;
      if (waitMs > maxWait || pastDeadline) {
        errors.push(
          `${item.target.provider}/${item.target.model} (key #${item.keyIndex}): skipped (cooling down for ${Math.ceil(waitMs / 1000)}s after 429/5xx)`,
        );
        continue;
      }
      await sleepAbortable(waitMs, params.signal);
      const result = await tryItem(item);
      if (result) return result;
    }

    return fail("All providers failed");
  }

  private async runAttempt(
    item: PlanItem,
    params: ChatCompletionParams,
    ctx: {
      wireMessages: Record<string, unknown>[];
      timeoutMs: number;
      idleTimeoutMs: number;
      deadlineMs?: number;
      attemptStartedAt: number;
      onToken?: (chunk: StreamTokenChunk) => void;
    },
  ): Promise<AttemptOutcome> {
    const { target, apiKey } = item;
    if (target.provider === "gemini-cli") {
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
          onToken: ctx.onToken
            ? (delta, channel) => ctx.onToken!({ delta, channel })
            : undefined,
        });
        if (!result.content && result.toolCalls.length === 0) {
          return { ok: false, status: "EMPTY", httpStatus: 200, error: "empty gemini-cli output" };
        }
        const completionChars =
          result.content.length +
          result.toolCalls.reduce((n, tc) => n + tc.function.arguments.length, 0);
        return {
          ok: true,
          httpStatus: 200,
          parsed: {
            message: {
              role: "assistant",
              content: result.content || null,
              ...(result.toolCalls.length > 0 ? { tool_calls: result.toolCalls } : {}),
            },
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

    const url = resolveProviderEndpoint(target.provider);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    };

    const wantStream = Boolean(ctx.onToken);
    const wantJson = Boolean(params.responseFormatJson || params.jsonSchema);

    // Abort plumbing: one controller per attempt; reads are raced against it so a
    // stalled body cannot outlive the timers even if the transport ignores the signal.
    const controller = new AbortController();
    let abortReason: AbortReason | undefined;
    let rejectAbort: (err: Error) => void = () => {};
    const abortPromise = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    abortPromise.catch(() => {});
    const abort = (reason: AbortReason) => {
      if (abortReason) return;
      abortReason = reason;
      controller.abort();
      const messages: Record<AbortReason, string> = {
        idle: `idle timeout: no data for ${ctx.idleTimeoutMs}ms`,
        total: `timed out after ${ctx.timeoutMs}ms`,
        deadline: "deadline reached during the attempt",
        cancel: "Run cancelled by user.",
      };
      rejectAbort(new Error(messages[reason]));
    };
    const onCancel = () => abort("cancel");
    params.signal?.addEventListener("abort", onCancel, { once: true });

    const remainingToDeadline =
      ctx.deadlineMs !== undefined ? Math.max(0, ctx.deadlineMs - Date.now()) : Number.POSITIVE_INFINITY;
    const totalMs = Math.min(ctx.timeoutMs, remainingToDeadline);
    const totalTimer = setTimeout(() => abort(totalMs < ctx.timeoutMs ? "deadline" : "total"), totalMs);
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let idleArmed = false;
    const touchIdle = () => {
      if (!idleArmed) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => abort("idle"), ctx.idleTimeoutMs);
    };
    const race = <T>(p: Promise<T>): Promise<T> => Promise.race([p, abortPromise]);

    const disabled = this.health.unsupportedParams(target);
    const droppedThisAttempt: OptionalParam[] = [];

    try {
      let res: Response;
      let usingStream: boolean;
      while (true) {
        usingStream = wantStream && !disabled.has("stream");
        const sent: OptionalParam[] = [];
        const body: Record<string, unknown> = {
          model: target.model,
          messages: ctx.wireMessages,
          temperature: params.temperature ?? 0.2,
          max_tokens: params.maxTokens ?? 8192,
        };
        if (params.tools && params.tools.length > 0) {
          body.tools = params.tools;
          body.tool_choice = "auto";
        }
        if (wantJson && !disabled.has("response_format")) {
          if (params.jsonSchema && !disabled.has("json_schema")) {
            body.response_format = {
              type: "json_schema",
              json_schema: { name: params.jsonSchema.name, schema: params.jsonSchema.schema, strict: false },
            };
            sent.push("json_schema");
          } else {
            body.response_format = { type: "json_object" };
          }
          sent.push("response_format");
        }
        if (usingStream) {
          body.stream = true;
          sent.push("stream");
          if (!disabled.has("stream_options")) {
            body.stream_options = { include_usage: true };
            sent.push("stream_options");
          }
        }

        idleArmed = usingStream;
        touchIdle();
        res = await race(
          fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal }),
        );
        touchIdle();

        if (res.status === 400) {
          const errText = await race(res.text().catch(() => ""));
          const drop = pickParamToDrop(sent, errText);
          if (drop) {
            disabled.add(drop);
            droppedThisAttempt.push(drop);
            continue;
          }
          return {
            ok: false,
            status: "HTTP_ERROR",
            httpStatus: 400,
            error: errText.slice(0, 200) || "HTTP 400",
          };
        }
        // Only a non-400 answer confirms that the dropped parameters were the problem.
        this.health.markUnsupported(target, droppedThisAttempt);
        break;
      }

      if (!res.ok) {
        const errText = await race(res.text().catch(() => ""));
        return {
          ok: false,
          status: "HTTP_ERROR",
          httpStatus: res.status,
          error: errText.slice(0, 200) || `HTTP ${res.status}`,
          retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after")),
        };
      }

      const contentType = res.headers.get("content-type") ?? "";
      let parsed: ParsedCompletion | null;
      if (usingStream && contentType.includes("text/event-stream") && ctx.onToken) {
        parsed = await readOpenAiSseCompletion(res, ctx.onToken, ctx.attemptStartedAt, async (reader) => {
          const chunk = await race(reader.read());
          touchIdle();
          return chunk;
        });
      } else {
        idleArmed = false;
        if (idleTimer) clearTimeout(idleTimer);
        const data = (await race(res.json())) as NonStreamResponse;
        parsed = parseNonStreamCompletion(data);
        if (!parsed) {
          return { ok: false, status: "EMPTY", httpStatus: res.status, error: "empty choices" };
        }
        if (ctx.onToken && parsed.message.content) {
          ctx.onToken({ delta: parsed.message.content, channel: "content" });
        }
      }

      if (!parsed.message.content && !parsed.message.tool_calls?.length) {
        return {
          ok: false,
          status: "EMPTY",
          httpStatus: res.status,
          ttftMs: parsed.ttftMs,
          error: usingStream ? "empty stream output" : "empty output",
        };
      }
      return { ok: true, parsed, httpStatus: res.status };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status: "NETWORK_ERROR",
        error: msg.slice(0, 200),
        ...(abortReason ? { abortReason } : {}),
      };
    } finally {
      clearTimeout(totalTimer);
      if (idleTimer) clearTimeout(idleTimer);
      params.signal?.removeEventListener("abort", onCancel);
      if (!abortReason) controller.abort();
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
