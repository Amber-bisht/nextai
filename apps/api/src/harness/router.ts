import { z } from "zod";

export type ProviderId = "openrouter" | "nvidia" | "groq";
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
  durationMs?: number;
  ttftMs?: number;
  attempts?: RouterAttemptRecord[];
}

const PROVIDER_ENDPOINTS: Record<ProviderId, string> = {
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
  nvidia: "https://integrate.api.nvidia.com/v1/chat/completions",
  groq: "https://api.groq.com/openai/v1/chat/completions",
};

const PROVIDER_ENV_PREFIX: Record<ProviderId, string> = {
  openrouter: "OPENROUTER_API_KEY",
  nvidia: "NVIDIA_API_KEY",
  groq: "GROQ_API_KEY",
};

const keyCursor: Record<ProviderId, number> = {
  openrouter: 0,
  nvidia: 0,
  groq: 0,
};

/**
 * Dynamically collects any number of API keys for a provider from env:
 * - <PREFIX> (e.g. GROQ_API_KEY)
 * - <PREFIX>_1, <PREFIX>_2, ... <PREFIX>_N (sorted numerically)
 * - <PREFIX>S (comma/whitespace-separated list, e.g. GROQ_API_KEYS)
 */
export function getProviderApiKeys(provider: ProviderId): string[] {
  const prefix = PROVIDER_ENV_PREFIX[provider];
  const numberedKeys = Object.keys(process.env)
    .filter((k) => new RegExp(`^${prefix}_\\d+$`).test(k))
    .sort((a, b) => Number(a.slice(prefix.length + 1)) - Number(b.slice(prefix.length + 1)));

  const rawValues: string[] = [];
  if (process.env[prefix]) rawValues.push(process.env[prefix]!);
  for (const envName of numberedKeys) {
    if (process.env[envName]) rawValues.push(process.env[envName]!);
  }
  const plural = process.env[`${prefix}S`];
  if (plural) {
    rawValues.push(...plural.split(/[\s,]+/));
  }

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawValues) {
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      unique.push(trimmed);
    }
  }
  return unique;
}

function getRotatedProviderKeys(provider: ProviderId): string[] {
  const keys = getProviderApiKeys(provider);
  if (keys.length <= 1) return keys;
  const start = keyCursor[provider] % keys.length;
  keyCursor[provider] = (start + 1) % keys.length;
  return [...keys.slice(start), ...keys.slice(0, start)];
}

/**
 * Student-friendly ($0 / free-tier) default routing with automatic fallback.
 * Override any role via ENV: MODEL_PLANNER, MODEL_CODER, MODEL_TRIAGE, MODEL_FIXER.
 */
export function getRoleTargets(role: AgentRole): ModelTarget[] {
  const defaults: Record<AgentRole, ModelTarget[]> = {
    planner: [
      { provider: "nvidia", model: process.env.MODEL_PLANNER ?? "nvidia/nemotron-3-ultra-550b-a55b" },
      { provider: "nvidia", model: "mistralai/mistral-large-4-1t-a52b" },
      { provider: "openrouter", model: "nvidia/nemotron-3-ultra-550b-a55b:free" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
    ],
    coder: [
      { provider: "nvidia", model: process.env.MODEL_CODER ?? "poolside/laguna-xs-2.1" },
      { provider: "nvidia", model: "nvidia/nemotron-3-ultra-550b-a55b" },
      { provider: "openrouter", model: "nvidia/nemotron-3-ultra-550b-a55b:free" },
      { provider: "groq", model: "qwen/qwen3.8-27b" },
    ],
    triage: [
      { provider: "groq", model: process.env.MODEL_TRIAGE ?? "qwen/qwen3.8-27b" },
      { provider: "nvidia", model: "nvidia/nemotron-3.5-bolt-e4b" },
      { provider: "groq", model: "openai/gpt-oss-20b" },
      { provider: "openrouter", model: "nvidia/nemotron-3.5-lightning:free" },
    ],
    fixer: [
      { provider: "nvidia", model: process.env.MODEL_FIXER ?? "nvidia/nemotron-3.5-lightning-30b-a3b" },
      { provider: "groq", model: "qwen/qwen3.8-27b" },
      { provider: "nvidia", model: "poolside/laguna-xs-2.1" },
      { provider: "openrouter", model: "nvidia/nemotron-3.5-lightning:free" },
    ],
  };

  return defaults[role];
}

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const withoutThink = trimmed.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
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
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

async function readOpenAiSseCompletion(
  res: Response,
  onToken: (chunk: StreamTokenChunk) => void,
  streamStartMs = Date.now(),
): Promise<{ message: ChatMessage; usage?: TokenUsage; ttftMs?: number }> {
  const body = res.body;
  if (!body) {
    throw new Error("Streaming response had no body.");
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  const toolCallsByIdx = new Map<number, ToolCall>();
  let usage: TokenUsage | undefined;
  let ttftMs: number | undefined;

  const markFirstToken = () => {
    if (ttftMs === undefined) {
      ttftMs = Math.max(0, Date.now() - streamStartMs);
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;

    try {
      const parsed = JSON.parse(payload) as OpenAiStreamDeltaChunk;
      if (parsed.usage) {
        usage = {
          promptTokens: parsed.usage.prompt_tokens ?? usage?.promptTokens ?? 0,
          completionTokens: parsed.usage.completion_tokens ?? usage?.completionTokens ?? 0,
          totalTokens: parsed.usage.total_tokens ?? usage?.totalTokens ?? 0,
        };
      }
      const delta = parsed.choices?.[0]?.delta;
      if (!delta) return;

      if (typeof delta.content === "string" && delta.content.length > 0) {
        markFirstToken();
        content += delta.content;
        onToken({ delta: delta.content, channel: "content" });
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const existing = toolCallsByIdx.get(idx) ?? {
            id: tc.id || `call_${idx}`,
            type: "function" as const,
            function: { name: "", arguments: "" },
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) {
            markFirstToken();
            existing.function.name += tc.function.name;
            onToken({ delta: `${tc.function.name}(`, channel: "tool_args" });
          }
          if (tc.function?.arguments) {
            markFirstToken();
            existing.function.arguments += tc.function.arguments;
            onToken({ delta: tc.function.arguments, channel: "tool_args" });
          }
          toolCallsByIdx.set(idx, existing);
        }
      }
    } catch {
      // Ignore partial or non-JSON keepalive frames
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      processLine(line);
    }
  }
  if (buffer.trim()) {
    processLine(buffer);
  }

  const toolCalls = Array.from(toolCallsByIdx.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => tc);

  return {
    message: {
      role: "assistant",
      content: content || null,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    },
    usage,
    ttftMs,
  };
}

export class MultiModelRouter {
  async chatCompletion(params: {
    role: AgentRole;
    messages: ChatMessage[];
    tools?: ToolDefinition[];
    temperature?: number;
    maxTokens?: number;
    responseFormatJson?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    onToken?: (chunk: StreamTokenChunk) => void;
  }): Promise<RouterCompletionResult> {
    if (params.signal?.aborted) {
      throw new Error("Run cancelled by user.");
    }

    const targets = getRoleTargets(params.role);
    const available = targets.filter((t) => getProviderApiKeys(t.provider).length > 0);

    if (available.length === 0) {
      throw new Error(
        `No API key configured for role "${params.role}". Set OPENROUTER_API_KEY, NVIDIA_API_KEY, or GROQ_API_KEY.`,
      );
    }

    const errors: string[] = [];
    const attempts: RouterAttemptRecord[] = [];
    const callStartedAt = Date.now();

    for (const target of available) {
      const keys = getRotatedProviderKeys(target.provider);
      const url = PROVIDER_ENDPOINTS[target.provider];

      for (let keyIdx = 0; keyIdx < keys.length; keyIdx++) {
        if (params.signal?.aborted) {
          throw new Error("Run cancelled by user.");
        }

        const attemptStartedAt = Date.now();
        const apiKey = keys[keyIdx]!;
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        };
        if (target.provider === "openrouter") {
          headers["HTTP-Referer"] = process.env.WEB_ORIGIN ?? "http://localhost:3000";
          headers["X-Title"] = "next-amber";
        }

        const wantStream = Boolean(params.onToken);
        const sendRequest = async (
          useResponseFormat: boolean,
          useStream: boolean,
          includeUsage: boolean,
        ) => {
          const body: Record<string, unknown> = {
            model: target.model,
            messages: params.messages,
            temperature: params.temperature ?? 0.2,
            max_tokens: params.maxTokens ?? 8192,
          };
          if (params.tools && params.tools.length > 0) {
            body.tools = params.tools;
            body.tool_choice = "auto";
          }
          if (useResponseFormat) {
            body.response_format = { type: "json_object" };
          }
          if (useStream) {
            body.stream = true;
            if (includeUsage) {
              body.stream_options = { include_usage: true };
            }
          }
          const timeoutSignal = AbortSignal.timeout(params.timeoutMs ?? 45_000);
          const signal = params.signal
            ? AbortSignal.any([timeoutSignal, params.signal])
            : timeoutSignal;

          return fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal,
          });
        };

        try {
          let res = await sendRequest(Boolean(params.responseFormatJson), wantStream, wantStream);
          if (!res.ok && res.status === 400 && wantStream) {
            // Retry without stream_options or response_format if model rejects optional streaming params
            res = await sendRequest(Boolean(params.responseFormatJson), true, false);
            if (!res.ok && res.status === 400) {
              res = await sendRequest(false, false, false);
            }
          } else if (!res.ok && res.status === 400 && params.responseFormatJson) {
            res = await sendRequest(false, wantStream, false);
          }

          if (!res.ok) {
            const errText = await res.text().catch(() => "");
            const summaryErr = `${target.provider}/${target.model} (key #${keyIdx + 1}) HTTP ${res.status}: ${errText.slice(0, 200)}`;
            errors.push(summaryErr);
            attempts.push({
              provider: target.provider,
              model: target.model,
              keyIndex: keyIdx + 1,
              status: "HTTP_ERROR",
              httpStatus: res.status,
              durationMs: Date.now() - attemptStartedAt,
              error: errText.slice(0, 200) || `HTTP ${res.status}`,
            });
            if (res.status === 429 || res.status >= 500) {
              const retryAfter = Number(res.headers.get("retry-after"));
              const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
                ? Math.min(retryAfter * 1000, 3_000)
                : Math.min(400 * 2 ** keyIdx + Math.floor(Math.random() * 150), 2_500);
              await Bun.sleep(delayMs);
            }
            if (res.status === 404 || res.status === 410) {
              break;
            }
            continue;
          }

          const contentType = res.headers.get("content-type") ?? "";
          if (wantStream && contentType.includes("text/event-stream") && params.onToken) {
            const streamed = await readOpenAiSseCompletion(res, params.onToken, attemptStartedAt);
            if (!streamed.message.content && !streamed.message.tool_calls?.length) {
              errors.push(`${target.provider}/${target.model}: empty stream output`);
              attempts.push({
                provider: target.provider,
                model: target.model,
                keyIndex: keyIdx + 1,
                status: "EMPTY",
                httpStatus: res.status,
                durationMs: Date.now() - attemptStartedAt,
                ttftMs: streamed.ttftMs,
                error: "empty stream output",
              });
              continue;
            }
            const attemptMs = Date.now() - attemptStartedAt;
            attempts.push({
              provider: target.provider,
              model: target.model,
              keyIndex: keyIdx + 1,
              status: "OK",
              httpStatus: res.status,
              durationMs: attemptMs,
              ttftMs: streamed.ttftMs,
            });
            return {
              message: streamed.message,
              provider: target.provider,
              model: target.model,
              usage: streamed.usage,
              durationMs: Date.now() - callStartedAt,
              ttftMs: streamed.ttftMs,
              attempts,
            };
          }

          const data = (await res.json()) as {
            choices?: Array<{ message?: ChatMessage }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
          };
          const msg = data.choices?.[0]?.message;
          if (!msg) {
            errors.push(`${target.provider}/${target.model}: empty choices`);
            attempts.push({
              provider: target.provider,
              model: target.model,
              keyIndex: keyIdx + 1,
              status: "EMPTY",
              httpStatus: res.status,
              durationMs: Date.now() - attemptStartedAt,
              error: "empty choices",
            });
            continue;
          }
          if (params.onToken && msg.content) {
            params.onToken({ delta: msg.content, channel: "content" });
          }

          const attemptMs = Date.now() - attemptStartedAt;
          attempts.push({
            provider: target.provider,
            model: target.model,
            keyIndex: keyIdx + 1,
            status: "OK",
            httpStatus: res.status,
            durationMs: attemptMs,
            ttftMs: attemptMs,
          });
          return {
            message: msg,
            provider: target.provider,
            model: target.model,
            usage: data.usage
              ? {
                  promptTokens: data.usage.prompt_tokens ?? 0,
                  completionTokens: data.usage.completion_tokens ?? 0,
                  totalTokens: data.usage.total_tokens ?? 0,
                }
              : undefined,
            durationMs: Date.now() - callStartedAt,
            ttftMs: attemptMs,
            attempts,
          };
        } catch (err) {
          if (params.signal?.aborted) {
            throw new Error("Run cancelled by user.");
          }
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${target.provider}/${target.model} (key #${keyIdx + 1}): ${msg}`);
          attempts.push({
            provider: target.provider,
            model: target.model,
            keyIndex: keyIdx + 1,
            status: "NETWORK_ERROR",
            durationMs: Date.now() - attemptStartedAt,
            error: msg.slice(0, 200),
          });
        }
      }
    }

    const fatal = new Error(`All providers failed for role "${params.role}":\n${errors.join("\n")}`) as Error & {
      routerAttempts?: RouterAttemptRecord[];
    };
    fatal.routerAttempts = attempts;
    throw fatal;
  }

  async generateJSON<T>(params: {
    role: AgentRole;
    messages: ChatMessage[];
    schema: z.ZodType<T>;
    timeoutMs?: number;
    maxTokens?: number;
    signal?: AbortSignal;
    onToken?: (chunk: StreamTokenChunk) => void;
  }): Promise<{
    data: T;
    provider: ProviderId;
    model: string;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens: number;
    durationMs?: number;
    ttftMs?: number;
    attempts?: RouterAttemptRecord[];
    rawText?: string;
    finalMessages?: ChatMessage[];
  }> {
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let attemptMessages = [...params.messages];
    let lastError: unknown;
    const allAttempts: RouterAttemptRecord[] = [];
    const jsonStartedAt = Date.now();

    for (let attempt = 0; attempt < 2; attempt++) {
      let res: RouterCompletionResult;
      try {
        res = await this.chatCompletion({
          role: params.role,
          messages: attemptMessages,
          responseFormatJson: true,
          temperature: 0.1,
          maxTokens: params.maxTokens ?? 8192,
          timeoutMs: params.timeoutMs,
          signal: params.signal,
          onToken: params.onToken,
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
          durationMs: Date.now() - jsonStartedAt,
          ttftMs: res.ttftMs,
          attempts: allAttempts,
          rawText: raw,
          finalMessages: attemptMessages,
        };
      } catch (err) {
        lastError = err;
        allAttempts.push({
          provider: res.provider,
          model: res.model,
          keyIndex: 1,
          status: "SCHEMA_ERROR",
          durationMs: res.durationMs ?? 0,
          ttftMs: res.ttftMs,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        });
        attemptMessages = [
          ...params.messages,
          { role: "assistant", content: raw.slice(0, 3000) },
          {
            role: "user",
            content: `Your previous response failed JSON/schema validation: ${
              err instanceof Error ? err.message : String(err)
            }. Return ONLY valid JSON matching the required schema.`,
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
