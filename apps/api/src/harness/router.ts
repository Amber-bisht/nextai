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

export interface RouterCompletionResult {
  message: ChatMessage;
  provider: ProviderId;
  model: string;
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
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

export class MultiModelRouter {
  async chatCompletion(params: {
    role: AgentRole;
    messages: ChatMessage[];
    tools?: ToolDefinition[];
    temperature?: number;
    maxTokens?: number;
    responseFormatJson?: boolean;
    timeoutMs?: number;
  }): Promise<RouterCompletionResult> {
    const targets = getRoleTargets(params.role);
    const available = targets.filter((t) => getProviderApiKeys(t.provider).length > 0);

    if (available.length === 0) {
      throw new Error(
        `No API key configured for role "${params.role}". Set OPENROUTER_API_KEY, NVIDIA_API_KEY, or GROQ_API_KEY.`,
      );
    }

    const errors: string[] = [];

    for (const target of available) {
      const keys = getRotatedProviderKeys(target.provider);
      const url = PROVIDER_ENDPOINTS[target.provider];

      for (let keyIdx = 0; keyIdx < keys.length; keyIdx++) {
        const apiKey = keys[keyIdx]!;
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        };
        if (target.provider === "openrouter") {
          headers["HTTP-Referer"] = process.env.WEB_ORIGIN ?? "http://localhost:3000";
          headers["X-Title"] = "next-amber";
        }

        const sendRequest = async (useResponseFormat: boolean) => {
          const body: Record<string, unknown> = {
            model: target.model,
            messages: params.messages,
            temperature: params.temperature ?? 0.2,
            max_tokens: params.maxTokens ?? 4096,
          };
          if (params.tools && params.tools.length > 0) {
            body.tools = params.tools;
            body.tool_choice = "auto";
          }
          if (useResponseFormat) {
            body.response_format = { type: "json_object" };
          }
          return fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(params.timeoutMs ?? 45_000),
          });
        };

        try {
          let res = await sendRequest(Boolean(params.responseFormatJson));
          if (!res.ok && res.status === 400 && params.responseFormatJson) {
            res = await sendRequest(false);
          }

          if (!res.ok) {
            const errText = await res.text().catch(() => "");
            errors.push(
              `${target.provider}/${target.model} (key #${keyIdx + 1}) HTTP ${res.status}: ${errText.slice(0, 200)}`,
            );
            if (res.status === 404 || res.status === 410) {
              break;
            }
            continue;
          }

          const data = (await res.json()) as {
            choices?: Array<{ message?: ChatMessage }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
          };
          const msg = data.choices?.[0]?.message;
          if (!msg) {
            errors.push(`${target.provider}/${target.model}: empty choices`);
            continue;
          }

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
          };
        } catch (err) {
          errors.push(
            `${target.provider}/${target.model} (key #${keyIdx + 1}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }

    throw new Error(`All providers failed for role "${params.role}":\n${errors.join("\n")}`);
  }

  async generateJSON<T>(params: {
    role: AgentRole;
    messages: ChatMessage[];
    schema: z.ZodType<T, z.ZodTypeDef, unknown>;
    timeoutMs?: number;
  }): Promise<{ data: T; provider: ProviderId; model: string; totalTokens: number }> {
    const res = await this.chatCompletion({
      role: params.role,
      messages: params.messages,
      responseFormatJson: true,
      temperature: 0.1,
      timeoutMs: params.timeoutMs,
    });

    const raw = (res.message.content ?? "").trim();
    const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    const unfenced = withoutThink
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();

    let jsonText = unfenced;
    const firstBrace = unfenced.indexOf("{");
    const lastBrace = unfenced.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      jsonText = unfenced.slice(firstBrace, lastBrace + 1);
    }

    const parsed = JSON.parse(jsonText);
    const validated = params.schema.parse(parsed);

    return {
      data: validated,
      provider: res.provider,
      model: res.model,
      totalTokens: res.usage?.totalTokens ?? 0,
    };
  }
}
