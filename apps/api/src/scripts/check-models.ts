import { getProviderApiKeys, getRoleTargets, type AgentRole, type ProviderId } from "../harness/router";

interface ProviderModelItem {
  id: string;
  owned_by?: string;
  context_length?: number;
  context_window?: number;
  pricing?: { prompt?: string; completion?: string };
}

interface ProbeResult {
  provider: ProviderId;
  model: string;
  ok: boolean;
  status: number;
  latencyMs: number;
  reply?: string;
  error?: string;
  rateLimits: Record<string, string>;
}

const CHAT_ENDPOINTS: Record<ProviderId, string> = {
  nvidia: "https://integrate.api.nvidia.com/v1/chat/completions",
  groq: "https://api.groq.com/openai/v1/chat/completions",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
};

const MODELS_ENDPOINTS: Record<ProviderId, string> = {
  nvidia: "https://integrate.api.nvidia.com/v1/models",
  groq: "https://api.groq.com/openai/v1/models",
  openrouter: "https://openrouter.ai/api/v1/models",
};

function getKey(provider: ProviderId): string | undefined {
  return getProviderApiKeys(provider)[0];
}

function extractRateLimitHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((val, key) => {
    const lower = key.toLowerCase();
    if (
      lower.includes("ratelimit") ||
      lower.includes("rate-limit") ||
      lower === "retry-after"
    ) {
      out[key] = val;
    }
  });
  return out;
}

async function fetchModelList(provider: ProviderId): Promise<ProviderModelItem[]> {
  const key = getKey(provider);
  if (!key) return [];
  const res = await fetch(MODELS_ENDPOINTS[provider], {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`${provider} /models HTTP ${res.status}`);
  }
  const json = (await res.json()) as { data?: ProviderModelItem[] };
  return json.data ?? [];
}

async function fetchOpenRouterKeyInfo(): Promise<Record<string, unknown> | null> {
  const key = getKey("openrouter");
  if (!key) return null;
  const res = await fetch("https://openrouter.ai/api/v1/key", {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const json = (await res.json()) as { data?: Record<string, unknown> };
  return json.data ?? null;
}

async function probeModel(provider: ProviderId, model: string): Promise<ProbeResult> {
  const key = getKey(provider);
  if (!key) {
    return {
      provider,
      model,
      ok: false,
      status: 0,
      latencyMs: 0,
      error: "Missing API key in .env",
      rateLimits: {},
    };
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${key}`,
  };
  if (provider === "openrouter") {
    headers["HTTP-Referer"] = process.env.WEB_ORIGIN ?? "http://localhost:3000";
    headers["X-Title"] = "next-amber-model-check";
  }

  const start = Date.now();
  try {
    const res = await fetch(CHAT_ENDPOINTS[provider], {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Reply with only OK." }],
        max_tokens: 16,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(25_000),
    });
    const latencyMs = Date.now() - start;
    const rateLimits = extractRateLimitHeaders(res.headers);

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return {
        provider,
        model,
        ok: false,
        status: res.status,
        latencyMs,
        error: text.slice(0, 180),
        rateLimits,
      };
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string | null; reasoning_content?: string | null } }>;
    };
    const msg = data.choices?.[0]?.message;
    const reply = (msg?.content ?? msg?.reasoning_content ?? "").trim().slice(0, 40);
    return {
      provider,
      model,
      ok: true,
      status: res.status,
      latencyMs,
      reply,
      rateLimits,
    };
  } catch (err) {
    return {
      provider,
      model,
      ok: false,
      status: 0,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
      rateLimits: {},
    };
  }
}

const DEFAULT_PROBE_CONCURRENCY = 4;

/** `--concurrency N` or env CHECK_MODELS_CONCURRENCY; defaults to 4 so probes do not trip rate limits. */
function probeConcurrency(): number {
  const idx = process.argv.indexOf("--concurrency");
  const raw = idx !== -1 ? process.argv[idx + 1] : process.env.CHECK_MODELS_CONCURRENCY;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 32) : DEFAULT_PROBE_CONCURRENCY;
}

/** Runs `fn` over `items` with at most `limit` in flight; results keep the input order. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}

async function main() {
  console.log("=== ENV KEY STATUS ===");
  for (const p of ["nvidia", "groq", "openrouter"] as const) {
    const count = getProviderApiKeys(p).length;
    console.log(`- ${p.toUpperCase()}: ${count > 0 ? `${count} unique key(s) configured` : "MISSING"}`);
  }

  console.log("\n=== OPENROUTER KEY & QUOTA ===");
  const orKey = await fetchOpenRouterKeyInfo().catch(() => null);
  console.log(JSON.stringify(orKey, null, 2));

  console.log("\n=== LIVE PROVIDER MODEL CATALOGS ===");
  const [nvidiaModels, groqModels, openrouterModels] = await Promise.all([
    fetchModelList("nvidia").catch((e) => {
      console.error("nvidia catalog error:", e);
      return [] as ProviderModelItem[];
    }),
    fetchModelList("groq").catch((e) => {
      console.error("groq catalog error:", e);
      return [] as ProviderModelItem[];
    }),
    fetchModelList("openrouter").catch((e) => {
      console.error("openrouter catalog error:", e);
      return [] as ProviderModelItem[];
    }),
  ]);

  console.log(`\n[NVIDIA NIM] Total models: ${nvidiaModels.length}`);
  console.log(
    "All NVIDIA models:",
    JSON.stringify(
      nvidiaModels.map((m) => m.id).sort(),
      null,
      2,
    ),
  );

  console.log(`\n[GROQ] Total models: ${groqModels.length}`);
  console.log(
    "Groq models:",
    JSON.stringify(
      groqModels.map((m) => ({
        id: m.id,
        context_window: m.context_window,
        owned_by: m.owned_by,
      })),
      null,
      2,
    ),
  );

  const orFree = openrouterModels.filter(
    (m) =>
      m.id.endsWith(":free") ||
      (m.pricing?.prompt === "0" && m.pricing?.completion === "0"),
  );
  console.log(
    `\n[OPENROUTER] Total models: ${openrouterModels.length} | Free-tier (:free) models: ${orFree.length}`,
  );
  console.log(
    "OpenRouter :free models:",
    JSON.stringify(
      orFree.map((m) => ({
        id: m.id,
        context_length: m.context_length,
      })),
      null,
      2,
    ),
  );

  // Collect all configured role targets + extra top candidates to probe live
  const seen = new Set<string>();
  const targets: Array<{ provider: ProviderId; model: string; roles: string[] }> = [];
  const addTarget = (provider: ProviderId, model: string, roleLabel: string) => {
    const key = `${provider}::${model}`;
    const existing = targets.find((t) => `${t.provider}::${t.model}` === key);
    if (existing) {
      if (!existing.roles.includes(roleLabel)) existing.roles.push(roleLabel);
      return;
    }
    seen.add(key);
    targets.push({ provider, model, roles: [roleLabel] });
  };

  for (const role of ["planner", "coder", "triage", "fixer"] as AgentRole[]) {
    for (const t of getRoleTargets(role)) {
      addTarget(t.provider, t.model, role);
    }
  }

  // Probe ALL live chat models from each provider (excluding embed/whisper/tts/guard/lyria)
  const SKIP_RE = /(embed|whisper|orpheus|guard|lyria|parse|ocr|rerank|safety)/i;
  for (const m of nvidiaModels) {
    if (!SKIP_RE.test(m.id)) addTarget("nvidia", m.id, "live");
  }
  for (const m of groqModels) {
    if (!SKIP_RE.test(m.id)) addTarget("groq", m.id, "live");
  }
  for (const m of orFree) {
    if (!SKIP_RE.test(m.id)) addTarget("openrouter", m.id, "live");
  }

  console.log("\n=== LIVE COMPLETION PROBES & RATE-LIMIT HEADERS ===");
  const concurrency = probeConcurrency();
  console.log(`Probing ${targets.length} model(s), ${concurrency} at a time...`);
  const results = await mapWithConcurrency(targets, concurrency, (t) => probeModel(t.provider, t.model));
  for (let i = 0; i < results.length; i++) {
    const r = results[i]!;
    const roles = targets[i]!.roles.join(",");
    console.log(
      JSON.stringify({
        roles,
        provider: r.provider,
        model: r.model,
        ok: r.ok,
        status: r.status,
        latencyMs: r.latencyMs,
        reply: r.reply,
        error: r.error,
        rateLimits: r.rateLimits,
      }),
    );
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
