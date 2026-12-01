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

function getApiKey(provider: ProviderId): string | undefined {
  switch (provider) {
    case "openrouter":
      return process.env.OPENROUTER_API_KEY;
    case "nvidia":
      return process.env.NVIDIA_API_KEY;
    case "groq":
      return process.env.GROQ_API_KEY;
  }
}

/**
 * Student-friendly ($0 / free-tier) default routing with automatic fallback.
 * Override any role via ENV: MODEL_PLANNER, MODEL_CODER, MODEL_TRIAGE, MODEL_FIXER.
 */
export function getRoleTargets(role: AgentRole): ModelTarget[] {
  const defaults: Record<AgentRole, ModelTarget[]> = {
    planner: [
      { provider: "nvidia", model: process.env.MODEL_PLANNER ?? "qwen/qwen3-235b-a22b" },
      { provider: "openrouter", model: "qwen/qwen3-coder:free" },
      { provider: "groq", model: "llama-3.3-70b-versatile" },
    ],
    coder: [
      { provider: "openrouter", model: process.env.MODEL_CODER ?? "qwen/qwen3-coder:free" },
      { provider: "nvidia", model: "qwen/qwen2.5-coder-32b-instruct" },
      { provider: "groq", model: "llama-3.3-70b-versatile" },
    ],
    triage: [
      { provider: "groq", model: process.env.MODEL_TRIAGE ?? "llama-3.1-8b-instant" },
      { provider: "openrouter", model: "meta-llama/llama-3.3-70b-instruct:free" },
      { provider: "nvidia", model: "meta/llama-3.1-8b-instruct" },
    ],
    fixer: [
      { provider: "openrouter", model: process.env.MODEL_FIXER ?? "qwen/qwen3-coder:free" },
      { provider: "groq", model: "llama-3.3-70b-versatile" },
      { provider: "nvidia", model: "qwen/qwen2.5-coder-32b-instruct" },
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
    const available = targets.filter((t) => Boolean(getApiKey(t.provider)));

    if (available.length === 0) {
      throw new Error(
        `No API key configured for role "${params.role}". Set OPENROUTER_API_KEY, NVIDIA_API_KEY, or GROQ_API_KEY.`,
      );
    }

    const errors: string[] = [];

    for (const target of available) {
      const apiKey = getApiKey(target.provider)!;
      const url = PROVIDER_ENDPOINTS[target.provider];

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
          errors.push(`${target.provider}/${target.model} HTTP ${res.status}: ${errText.slice(0, 200)}`);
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
          `${target.provider}/${target.model}: ${err instanceof Error ? err.message : String(err)}`,
        );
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
