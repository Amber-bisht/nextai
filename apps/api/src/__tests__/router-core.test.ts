import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { z as z4 } from "zod/v4";
import { isGeminiCliEnabled, setGeminiCliRunnerForTests } from "../harness/gemini-cli";
import {
  MultiModelRouter,
  getProviderApiKeys,
  getRoleTargets,
  resetRouterStateForTests,
  stripThinkBlocks,
  type StreamTokenChunk,
} from "../harness/router";

// ---------------------------------------------------------------------------
// Env + fetch sandboxing
// ---------------------------------------------------------------------------

const ENV_PATTERN =
  /^(NVIDIA_API_KEY|BEDROCK_API_KEY|BEDROCK_|AWS_BEARER_TOKEN_BEDROCK|AWS_REGION|USE_GEMINI_CLI|GEMINI_CLI_MODEL|NODE_ENV)|^MODEL_(PLANNER|CODER|TRIAGE|FIXER)|^ROUTER_DISABLE_FREE_TIER$/;
let savedEnv: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;

interface StubRequest {
  n: number;
  url: string;
  body: Record<string, unknown>;
  auth: string;
  signal?: AbortSignal;
}
let requests: StubRequest[] = [];

function stubFetch(handler: (req: StubRequest) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const req: StubRequest = {
      n: requests.length + 1,
      url: String(input),
      body: JSON.parse(String(init?.body ?? "{}")),
      auth: headers.Authorization ?? "",
      signal: init?.signal ?? undefined,
    };
    requests.push(req);
    return handler(req);
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  savedEnv = {};
  for (const key of Object.keys(process.env)) {
    if (ENV_PATTERN.test(key)) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  }
  requests = [];
  process.env.USE_GEMINI_CLI = "0";
  setGeminiCliRunnerForTests(null);
  resetRouterStateForTests();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  setGeminiCliRunnerForTests(null);
  for (const key of Object.keys(process.env)) {
    if (ENV_PATTERN.test(key)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value !== undefined) process.env[key] = value;
  }
  resetRouterStateForTests();
});

const isBedrock = (r: StubRequest) => r.url.includes("bedrock-mantle");
const isNvidia = (r: StubRequest) => r.url.includes("nvidia.com");

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function completion(content: string | null, extra: Record<string, unknown> = {}, usage?: Record<string, number>) {
  return {
    choices: [{ message: { role: "assistant", content, ...extra }, finish_reason: "stop" }],
    ...(usage ? { usage } : {}),
  };
}

function sseResponse(frames: string[]): Response {
  const body = frames.map((f) => `data: ${f}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

/** A stream that sends the given frames and then never closes. */
function stallingSse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(`data: ${f}\n\n`));
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const delta = (content: string) => JSON.stringify({ choices: [{ delta: { content } }] });

// ---------------------------------------------------------------------------

describe("router timeouts and deadline (M1, M8)", () => {
  test("idle timeout aborts a stalled stream, calls onStreamReset, and falls back", async () => {
    process.env.BEDROCK_API_KEY = "bdr_a";
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch((req) => {
      if (isBedrock(req)) return stallingSse([delta("partial ")]);
      return sseResponse([delta("full answer"), JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }), "[DONE]"]);
    });

    const events: string[] = [];
    const router = new MultiModelRouter();
    const started = Date.now();
    const res = await router.chatCompletion({
      role: "triage",
      messages: [{ role: "user", content: "hi" }],
      idleTimeoutMs: 120,
      onToken: (c) => events.push(`token:${c.delta}`),
      onStreamReset: () => events.push("reset"),
    });

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(res.provider).toBe("nvidia");
    expect(res.message.content).toBe("full answer");
    expect(res.attempts?.[0]?.status).toBe("NETWORK_ERROR");
    expect(res.attempts?.[0]?.error).toContain("idle timeout");
    expect(events).toEqual(["token:partial ", "reset", "token:full answer"]);
  });

  test("total per-attempt timeout applies to non-stream calls", async () => {
    process.env.BEDROCK_API_KEY = "bdr_a";
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch((req) => {
      if (isBedrock(req)) return new Promise<Response>(() => {});
      return jsonResponse(completion("ok", {}, { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }));
    });
    const router = new MultiModelRouter();
    const res = await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }], timeoutMs: 100 });
    expect(res.provider).toBe("nvidia");
    expect(res.attempts?.[0]?.error).toContain("timed out after 100ms");
  });

  test("deadlineMs is an absolute cut-off across all targets and keys", async () => {
    process.env.BEDROCK_API_KEYS = "bdr_a,bdr_b";
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch(() => new Promise<Response>(() => {}));
    const router = new MultiModelRouter();
    const started = Date.now();
    let caught: (Error & { routerAttempts?: unknown[] }) | undefined;
    try {
      await router.chatCompletion({
        role: "triage",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 10_000,
        deadlineMs: Date.now() + 150,
      });
    } catch (err) {
      caught = err as Error & { routerAttempts?: unknown[] };
    }
    expect(caught?.message).toContain("deadline");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(requests.length).toBe(1);
    expect(caught?.routerAttempts?.length).toBe(1);
  });

  test("a deadline in the past starts no attempt", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch(() => jsonResponse(completion("ok")));
    const router = new MultiModelRouter();
    await expect(
      router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }], deadlineMs: Date.now() - 1 }),
    ).rejects.toThrow(/deadline/);
    expect(requests.length).toBe(0);
  });

  test("user cancellation still surfaces as 'Run cancelled by user.'", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch(() => new Promise<Response>(() => {}));
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 50);
    const router = new MultiModelRouter();
    await expect(
      router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }], signal: ctrl.signal }),
    ).rejects.toThrow("Run cancelled by user.");
  });
});

describe("finish_reason and usage (M2, M4)", () => {
  test("finishReason passes through from a stream", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch(() =>
      sseResponse([
        delta("cut"),
        JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }),
        "[DONE]",
      ]),
    );
    const res = await new MultiModelRouter().chatCompletion({
      role: "triage",
      messages: [{ role: "user", content: "hi" }],
      onToken: () => {},
    });
    expect(res.finishReason).toBe("length");
    expect(res.usage).toEqual({ promptTokens: 3, completionTokens: 4, totalTokens: 7 });
    expect(res.usageEstimated).toBeUndefined();
  });

  test("finishReason passes through from a non-stream response", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch(() =>
      jsonResponse({
        choices: [{ message: { role: "assistant", content: "x" }, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
    const res = await new MultiModelRouter().chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }] });
    expect(res.finishReason).toBe("tool_calls");
  });

  test("usage is estimated from characters when the provider omits it", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    // prompt: 16 chars of content -> 4 tokens; completion: 8 content chars + "writeFile" (9) + 7 args = 24 -> 6 tokens
    stubFetch(() =>
      jsonResponse({
        choices: [
          {
            message: {
              role: "assistant",
              content: "abcdefgh",
              tool_calls: [{ id: "t1", type: "function", function: { name: "writeFile", arguments: '{"a":1}' } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
    );
    const res = await new MultiModelRouter().chatCompletion({
      role: "triage",
      messages: [{ role: "user", content: "0123456789abcdef" }],
    });
    expect(res.usageEstimated).toBe(true);
    expect(res.usage).toEqual({ promptTokens: 4, completionTokens: 6, totalTokens: 10 });
  });

  test("stream without usage is estimated too", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch(() => sseResponse([delta("12345678"), "[DONE]"]));
    const res = await new MultiModelRouter().chatCompletion({
      role: "triage",
      messages: [{ role: "user", content: "abcd" }],
      onToken: () => {},
    });
    expect(res.usageEstimated).toBe(true);
    expect(res.usage).toEqual({ promptTokens: 1, completionTokens: 2, totalTokens: 3 });
  });
});

describe("health memory (M3)", () => {
  test("429 cools the target+key for later calls on the same instance, without sleeping", async () => {
    process.env.BEDROCK_API_KEY = "bdr_a";
    process.env.BEDROCK_TRIAGE_MODEL = "bedrock-triage-model";
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch((req) => {
      if (isBedrock(req) && req.body.model === "bedrock-triage-model") {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "30" } });
      }
      return jsonResponse(completion("ok", {}, { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }));
    });

    const router = new MultiModelRouter();
    const started = Date.now();
    const first = await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }] });
    expect(Date.now() - started).toBeLessThan(500);
    expect(first.provider).toBe("nvidia");
    expect(requests.map((r) => r.body.model)).toEqual(["bedrock-triage-model", "nvidia/nemotron-3.5-lightning-30b-a3b"]);

    requests = [];
    const second = await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }] });
    expect(second.provider).toBe("nvidia");
    expect(requests.map((r) => r.body.model)).toEqual(["nvidia/nemotron-3.5-lightning-30b-a3b"]);

    // A separate instance has its own memory.
    requests = [];
    await new MultiModelRouter().chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }] });
    expect(requests[0]?.body.model).toBe("bedrock-triage-model");
  });

  test("404 drops the target for the rest of the instance's life", async () => {
    process.env.NVIDIA_API_KEYS = "nv_a,nv_b";
    process.env.MODEL_TRIAGE_CHAIN = "nvidia:gone-model,nvidia:live-model";
    stubFetch((req) => {
      if (req.body.model === "gone-model") return new Response("not found", { status: 404 });
      return jsonResponse(completion("ok"));
    });
    const router = new MultiModelRouter();
    const first = await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }] });
    expect(first.model).toBe("live-model");
    // 404 skips the second key of the same target.
    expect(requests.map((r) => r.body.model)).toEqual(["gone-model", "live-model"]);

    requests = [];
    await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }] });
    expect(requests.map((r) => r.body.model)).toEqual(["live-model"]);
  });

  test("413 skips remaining keys of the oversized target for the same call", async () => {
    process.env.NVIDIA_API_KEYS = "nv_a,nv_b,nv_c";
    process.env.MODEL_PLANNER_CHAIN = "nvidia:small-tpm-model,nvidia:bigger-model";
    stubFetch((req) => {
      if (req.body.model === "small-tpm-model") {
        return new Response("Request too large (TPM limit)", { status: 413 });
      }
      return jsonResponse(completion("ok"));
    });

    const router = new MultiModelRouter();
    const res = await router.chatCompletion({ role: "planner", messages: [{ role: "user", content: "hi" }] });
    expect(res.model).toBe("bigger-model");
    expect(requests.map((r) => r.body.model)).toEqual(["small-tpm-model", "bigger-model"]);
  });

  test("401 marks the key dead for every target of that provider", async () => {
    process.env.NVIDIA_API_KEYS = "nv_bad,nv_good";
    process.env.MODEL_TRIAGE_CHAIN = "nvidia:m1,nvidia:m2";
    stubFetch((req) => {
      if (req.auth === "Bearer nv_bad") return new Response("invalid key", { status: 401 });
      return jsonResponse(completion("ok"));
    });
    const router = new MultiModelRouter();
    await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }] });
    expect(requests.map((r) => r.auth)).toEqual(["Bearer nv_bad", "Bearer nv_good"]);
    for (let i = 0; i < 3; i++) {
      requests = [];
      await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }] });
      expect(requests.map((r) => r.auth)).toEqual(["Bearer nv_good"]);
    }
  });

  test("a 400 on stream_options is probed once and cached per provider+model", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch((req) => {
      if (req.body.stream_options) return new Response("unsupported parameter: stream_options", { status: 400 });
      return sseResponse([delta("ok"), "[DONE]"]);
    });
    const router = new MultiModelRouter();
    const res = await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }], onToken: () => {} });
    expect(res.message.content).toBe("ok");
    expect(requests.length).toBe(2);
    expect(requests[1]?.body.stream).toBe(true);
    expect(requests[1]?.body.stream_options).toBeUndefined();
    expect(res.attempts?.length).toBe(1);

    requests = [];
    await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }], onToken: () => {} });
    expect(requests.length).toBe(1);
    expect(requests[0]?.body.stream_options).toBeUndefined();
  });

  test("a 400 that no optional parameter explains is not cached", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    process.env.MODEL_TRIAGE_CHAIN = "nvidia:m1";
    stubFetch(() => new Response("context length exceeded", { status: 400 }));
    const router = new MultiModelRouter();
    await expect(
      router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }], onToken: () => {} }),
    ).rejects.toThrow(/All providers failed/);
    // stream_options, then stream dropped in turn, then gave up
    expect(requests.length).toBe(3);
    requests = [];
    await expect(
      router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }], onToken: () => {} }),
    ).rejects.toThrow();
    expect(requests[0]?.body.stream_options).toEqual({ include_usage: true });
  });

  test("resetRouterStateForTests clears an instance's health memory", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    process.env.MODEL_TRIAGE_CHAIN = "nvidia:gone,nvidia:live";
    stubFetch((req) => (req.body.model === "gone" ? new Response("", { status: 404 }) : jsonResponse(completion("ok"))));
    const router = new MultiModelRouter();
    await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }] });
    resetRouterStateForTests();
    requests = [];
    await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }] });
    expect(requests[0]?.body.model).toBe("gone");
  });
});

describe("role chains and env (M5, M7, M10, M11)", () => {
  test("MODEL_<ROLE> accepts a bare id (provider kept) or provider:model", () => {
    process.env.MODEL_CODER = "my/model";
    expect(getRoleTargets("coder")[0]).toEqual({ provider: "nvidia", model: "my/model" });
    process.env.MODEL_CODER = "bedrock:anthropic.claude-sonnet-4-5-20250929-v1:0";
    expect(getRoleTargets("coder")[0]).toEqual({
      provider: "bedrock",
      model: "anthropic.claude-sonnet-4-5-20250929-v1:0",
    });
    process.env.MODEL_FIXER = "vendor/model:free";
    expect(getRoleTargets("fixer")[0]).toEqual({ provider: "nvidia", model: "vendor/model:free" });
    process.env.MODEL_TRIAGE = "gemini-cli:gemini-2.5-flash";
    expect(getRoleTargets("triage")[0]).toEqual({ provider: "gemini-cli", model: "gemini-2.5-flash" });
  });

  test("MODEL_<ROLE>_CHAIN replaces the chain; unknown providers are ignored with one warning", () => {
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    try {
      process.env.MODEL_PLANNER = "ignored-when-chain-set";
      process.env.MODEL_PLANNER_CHAIN = " bedrock:a , nvidia:b/c:free, bogus:x ,";
      expect(getRoleTargets("planner")).toEqual([
        { provider: "bedrock", model: "a" },
        { provider: "nvidia", model: "b/c:free" },
      ]);
      getRoleTargets("planner");
      expect(warnings.filter((w) => w.includes("bogus:x")).length).toBe(1);

      process.env.MODEL_TRIAGE = "anthropic:claude";
      expect(getRoleTargets("triage")[0]).toEqual({
        provider: "nvidia",
        model: "nvidia/nemotron-3.5-lightning-30b-a3b",
      });
      expect(warnings.some((w) => w.includes("anthropic:claude"))).toBe(true);
    } finally {
      console.warn = realWarn;
    }
  });

  test("escalate on the fixer uses the coder chain", () => {
    process.env.MODEL_CODER_CHAIN = "nvidia:big-coder";
    expect(getRoleTargets("fixer", { escalate: true })).toEqual([{ provider: "nvidia", model: "big-coder" }]);
    expect(getRoleTargets("fixer")[0]?.model).toBe("nvidia/nemotron-3.5-lightning-30b-a3b");
    expect(getRoleTargets("triage", { escalate: true })[0]?.model).toBe("nvidia/nemotron-3.5-lightning-30b-a3b");
  });

  test("escalate is honoured by chatCompletion", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    process.env.MODEL_CODER_CHAIN = "nvidia:big-coder";
    process.env.MODEL_FIXER_CHAIN = "nvidia:small-fixer";
    stubFetch(() => jsonResponse(completion("ok")));
    const res = await new MultiModelRouter().chatCompletion({
      role: "fixer",
      escalate: true,
      messages: [{ role: "user", content: "fix" }],
    });
    expect(res.model).toBe("big-coder");
  });

  test("ROUTER_DISABLE_FREE_TIER=1 drops :free targets", () => {
    process.env.MODEL_PLANNER_CHAIN = "nvidia:vendor/model:free,nvidia:nvidia/nemotron-3-ultra-550b-a55b";
    expect(getRoleTargets("planner").some((t) => t.model.endsWith(":free"))).toBe(true);
    process.env.ROUTER_DISABLE_FREE_TIER = "1";
    const filtered = getRoleTargets("planner");
    expect(filtered.length).toBe(1);
    expect(filtered.some((t) => t.model.endsWith(":free"))).toBe(false);
    expect(filtered[0]?.model).toBe("nvidia/nemotron-3-ultra-550b-a55b");
  });

  test("provider keys are cached, picked up when a value changes, and deduplicated", () => {
    process.env.NVIDIA_API_KEY = "k1";
    process.env.NVIDIA_API_KEY_2 = "k2";
    process.env.NVIDIA_API_KEYS = "k2, k3";
    expect(getProviderApiKeys("nvidia")).toEqual(["k1", "k2", "k3"]);
    process.env.NVIDIA_API_KEY = "k9";
    expect(getProviderApiKeys("nvidia")).toEqual(["k9", "k2", "k3"]);
    // New numbered variables are found after a reset only.
    process.env.NVIDIA_API_KEY_7 = "k7";
    expect(getProviderApiKeys("nvidia")).toEqual(["k9", "k2", "k3"]);
    resetRouterStateForTests();
    expect(getProviderApiKeys("nvidia")).toEqual(["k9", "k2", "k7", "k3"]);
  });
});

describe("message normalisation (M11, C9)", () => {
  test("stripThinkBlocks removes reasoning blocks", () => {
    expect(stripThinkBlocks("<think>plan</think>\n\nAnswer")).toBe("Answer");
    expect(stripThinkBlocks("A <THINK>x</THINK>B")).toBe("A B");
    expect(stripThinkBlocks("before <think>never closed")).toBe("before ");
    expect(stripThinkBlocks("a < b and <thin")).toBe("a < b and <thin");
  });

  test("<think> blocks split across stream chunks are neither streamed nor returned", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch(() => sseResponse([delta("<thi"), delta("nk>secret plan</th"), delta("ink>\n"), delta("Hello"), delta(" world"), "[DONE]"]));
    const tokens: StreamTokenChunk[] = [];
    const res = await new MultiModelRouter().chatCompletion({
      role: "triage",
      messages: [{ role: "user", content: "hi" }],
      onToken: (c) => tokens.push(c),
    });
    expect(res.message.content).toBe("Hello world");
    const streamed = tokens.map((t) => t.delta).join("");
    expect(streamed).toBe("Hello world");
    expect(streamed).not.toContain("secret");
  });

  test("non-stream assistant messages are normalised and stripped", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch(() =>
      jsonResponse(
        completion("<think>hidden</think>Visible", { reasoning: "provider extra", refusal: null }, {
          prompt_tokens: 1,
          completion_tokens: 1,
          total_tokens: 2,
        }),
      ),
    );
    const res = await new MultiModelRouter().chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }] });
    expect(res.message).toEqual({ role: "assistant", content: "Visible" });
  });

  test("outgoing messages carry only chat-completions fields", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch(() => jsonResponse(completion("ok")));
    const withExtras = { role: "assistant", content: "x", reasoning: "leak" } as unknown as { role: "assistant"; content: string };
    await new MultiModelRouter().chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }, withExtras] });
    expect(requests[0]?.body.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "x" },
    ]);
  });

  test("tool-call ids are generated when missing and unique across calls", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    let n = 0;
    stubFetch(() => {
      n += 1;
      if (n === 1) {
        return jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { type: "function", function: { name: "readFile", arguments: { path: "a" } } },
                  { id: "", type: "function", function: { name: "readFile", arguments: '{"path":"b"}' } },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        });
      }
      return sseResponse([
        JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "listFiles", arguments: "{}" } }] } }] }),
        "[DONE]",
      ]);
    });
    const router = new MultiModelRouter();
    const first = await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }] });
    const second = await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "hi" }], onToken: () => {} });
    const ids = [...(first.message.tool_calls ?? []), ...(second.message.tool_calls ?? [])].map((t) => t.id);
    expect(ids.length).toBe(3);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^call_/);
    expect(first.message.tool_calls?.[0]?.function.arguments).toBe('{"path":"a"}');
  });
});

describe("generateJSON (M6)", () => {
  const Schema = z.object({ title: z.string(), count: z.number() });

  test("parses and validates a real response through fetch", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch(() =>
      jsonResponse(completion('```json\n{"title":"t","count":2}\n```', {}, { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 })),
    );
    const res = await new MultiModelRouter().generateJSON({
      role: "triage",
      schema: Schema,
      messages: [{ role: "user", content: "give json" }],
    });
    expect(res.data).toEqual({ title: "t", count: 2 });
    expect(res.totalTokens).toBe(11);
    expect(res.finishReason).toBe("stop");
    expect((requests[0]?.body.response_format as { type: string }).type).toMatch(/json_object|json_schema/);
  });

  test("retries once after a schema failure and calls onStreamReset between attempts", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    let n = 0;
    stubFetch(() => {
      n += 1;
      const body = n === 1 ? '{"title":"t"}' : '{"title":"t","count":3}';
      return sseResponse([delta(body), JSON.stringify({ choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }), "[DONE]"]);
    });
    const events: string[] = [];
    const res = await new MultiModelRouter().generateJSON({
      role: "triage",
      schema: Schema,
      messages: [{ role: "user", content: "give json" }],
      onToken: () => events.push("token"),
      onStreamReset: () => events.push("reset"),
    });
    expect(res.data).toEqual({ title: "t", count: 3 });
    expect(res.totalTokens).toBe(10);
    expect(res.attempts?.map((a) => a.status)).toEqual(["OK", "SCHEMA_ERROR", "OK"]);
    expect(events).toEqual(["token", "reset", "token"]);
    const retryMessages = requests[1]?.body.messages as Array<{ role: string; content: string }>;
    expect(retryMessages.at(-1)?.content).toContain("failed JSON/schema validation");
  });

  test("throws with router attempts after two schema failures", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch(() => jsonResponse(completion("not json at all")));
    let caught: (Error & { routerAttempts?: Array<{ status: string }> }) | undefined;
    try {
      await new MultiModelRouter().generateJSON({ role: "triage", schema: Schema, messages: [{ role: "user", content: "x" }] });
    } catch (err) {
      caught = err as typeof caught;
    }
    expect(caught).toBeDefined();
    expect(caught?.routerAttempts?.filter((a) => a.status === "SCHEMA_ERROR").length).toBe(2);
  });

  test("sends json_schema for zod 4 schemas and falls back to json_object on 400, cached", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    const V4Schema = z4.object({ title: z4.string(), tags: z4.array(z4.string()) });
    stubFetch((req) => {
      const rf = req.body.response_format as { type: string } | undefined;
      if (rf?.type === "json_schema") return new Response("response_format json_schema is not supported", { status: 400 });
      return jsonResponse(completion('{"title":"x","tags":["a"]}'));
    });
    const router = new MultiModelRouter();
    const res = await router.generateJSON({
      role: "triage",
      schema: V4Schema as unknown as z.ZodType<{ title: string; tags: string[] }>,
      messages: [{ role: "user", content: "x" }],
    });
    expect(res.data).toEqual({ title: "x", tags: ["a"] });
    const firstRf = requests[0]?.body.response_format as { type: string; json_schema: { schema: { properties: Record<string, unknown> } } };
    expect(firstRf.type).toBe("json_schema");
    expect(Object.keys(firstRf.json_schema.schema.properties)).toEqual(["title", "tags"]);
    expect((requests[1]?.body.response_format as { type: string }).type).toBe("json_object");

    requests = [];
    await router.generateJSON({
      role: "triage",
      schema: V4Schema as unknown as z.ZodType<{ title: string; tags: string[] }>,
      messages: [{ role: "user", content: "x" }],
    });
    expect(requests.length).toBe(1);
    expect((requests[0]?.body.response_format as { type: string }).type).toBe("json_object");
  });

  test("json_object is dropped to plain when response_format is rejected", async () => {
    process.env.NVIDIA_API_KEY = "nv_a";
    stubFetch((req) =>
      req.body.response_format ? new Response("response_format not allowed", { status: 400 }) : jsonResponse(completion('{"title":"p","count":1}')),
    );
    const res = await new MultiModelRouter().generateJSON({ role: "triage", schema: Schema, messages: [{ role: "user", content: "x" }] });
    expect(res.data).toEqual({ title: "p", count: 1 });
    expect(requests.at(-1)?.body.response_format).toBeUndefined();
  });
});

describe("local gemini-cli and prod bedrock routing", () => {
  test("uses gemini-cli in local dev when USE_GEMINI_CLI=1 and converts tool_calls JSON", async () => {
    process.env.USE_GEMINI_CLI = "1";
    process.env.NODE_ENV = "development";
    expect(isGeminiCliEnabled()).toBe(true);
    expect(getRoleTargets("coder")[0]).toEqual({ provider: "gemini-cli", model: "auto" });

    let capturedStdin = "";
    let capturedArgs: string[] = [];
    setGeminiCliRunnerForTests(async (args, stdin) => {
      capturedArgs = args;
      capturedStdin = stdin;
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          response: JSON.stringify({
            content: null,
            tool_calls: [{ name: "writeFile", arguments: { path: "src/app/page.tsx", content: "ok" } }],
          }),
          stats: {
            models: {
              "gemini-2.5-pro": { tokens: { prompt: 120, candidates: 35, total: 155 } },
            },
          },
        }),
      };
    });

    const res = await new MultiModelRouter().chatCompletion({
      role: "coder",
      messages: [{ role: "user", content: "Create page.tsx" }],
      tools: [
        {
          type: "function",
          function: {
            name: "writeFile",
            description: "Write a file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        },
      ],
    });

    expect(res.provider).toBe("gemini-cli");
    expect(capturedArgs).toContain("--input-format");
    expect(capturedArgs).toContain("--output-format");
    expect(capturedArgs).toContain("stream-json");
    expect(capturedArgs).not.toContain("--model");
    expect(JSON.parse(capturedStdin).event).toBe("user");
    expect(capturedStdin).toContain("writeFile");
    expect(res.message.tool_calls?.length).toBe(1);
    expect(res.message.tool_calls?.[0]?.function.name).toBe("writeFile");
    expect(JSON.parse(res.message.tool_calls?.[0]?.function.arguments ?? "{}")).toEqual({
      path: "src/app/page.tsx",
      content: "ok",
    });
    expect(res.usage).toEqual({ promptTokens: 120, completionTokens: 35, totalTokens: 155 });
  });

  test("parses agy NDJSON stream-json result and passes --json-schema for generateJSON", async () => {
    process.env.USE_GEMINI_CLI = "1";
    process.env.NODE_ENV = "development";

    let capturedArgs: string[] = [];
    setGeminiCliRunnerForTests(async (args) => {
      capturedArgs = args;
      return {
        exitCode: 0,
        stderr: "",
        stdout: [
          JSON.stringify({ event: "init", conversation_id: "conv-1" }),
          JSON.stringify({
            event: "result",
            result: {
              status: "SUCCESS",
              response: JSON.stringify({ title: "Agy Plan", count: 3 }),
              structured_output: { title: "Agy Plan", count: 3 },
              usage: { input_tokens: 90, output_tokens: 18, total_tokens: 108 },
            },
          }),
        ].join("\n"),
      };
    });

    const PlanSchema = z.object({ title: z.string(), count: z.number() });
    const res = await new MultiModelRouter().generateJSON({
      role: "planner",
      schema: PlanSchema,
      messages: [{ role: "user", content: "Plan something" }],
    });

    expect(res.provider).toBe("gemini-cli");
    expect(res.data).toEqual({ title: "Agy Plan", count: 3 });
    expect(res.totalTokens).toBe(108);
    expect(capturedArgs).toContain("--json-schema");
  });

  test("falls back from gemini-cli to nvidia when gemini-cli fails", async () => {
    process.env.USE_GEMINI_CLI = "1";
    process.env.NODE_ENV = "development";
    process.env.NVIDIA_API_KEY = "nv_a";

    setGeminiCliRunnerForTests(async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "gemini auth expired",
    }));
    stubFetch(() => jsonResponse(completion("fallback from nvidia")));

    const res = await new MultiModelRouter().chatCompletion({
      role: "planner",
      messages: [{ role: "user", content: "Plan app" }],
    });

    expect(res.provider).toBe("nvidia");
    expect(res.message.content).toBe("fallback from nvidia");
    expect(res.attempts?.[0]?.provider).toBe("gemini-cli");
    expect(res.attempts?.[0]?.status).toBe("NETWORK_ERROR");
  });

  test("excludes gemini-cli in production even if USE_GEMINI_CLI=1, and routes Bedrock Mantle with AWS_BEARER_TOKEN_BEDROCK", async () => {
    process.env.NODE_ENV = "production";
    process.env.USE_GEMINI_CLI = "1";
    process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock_bearer_123";
    process.env.AWS_REGION = "us-west-2";

    expect(isGeminiCliEnabled()).toBe(false);
    expect(getProviderApiKeys("gemini-cli")).toEqual([]);
    const targets = getRoleTargets("planner");
    expect(targets.some((t) => t.provider === "gemini-cli")).toBe(false);
    expect(targets[0]?.provider).toBe("bedrock");

    stubFetch(() => jsonResponse(completion("hello from bedrock")));
    const res = await new MultiModelRouter().chatCompletion({
      role: "planner",
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.provider).toBe("bedrock");
    expect(requests[0]?.url).toBe("https://bedrock-mantle.us-west-2.api.aws/v1/chat/completions");
    expect(requests[0]?.auth).toBe("Bearer bedrock_bearer_123");
  });

  test("repairs literal unescaped newlines inside agy tool_calls JSON strings instead of dropping writes", async () => {
    process.env.USE_GEMINI_CLI = "1";
    process.env.NODE_ENV = "development";

    const malformedJsonWithNewlines =
      '{"content":null,"tool_calls":[{"name":"writeFile","arguments":{"path":"src/app/products/[slug]/page.tsx","content":"export default function Page() {\n  return <main>Hello</main>;\n}"}}]}';

    setGeminiCliRunnerForTests(async () => ({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response: malformedJsonWithNewlines,
          usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
        },
      }),
    }));

    const res = await new MultiModelRouter().chatCompletion({
      role: "coder",
      messages: [{ role: "user", content: "Create /products/[slug]" }],
      tools: [
        {
          type: "function",
          function: {
            name: "writeFile",
            description: "Write file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        },
      ],
    });

    expect(res.provider).toBe("gemini-cli");
    expect(res.finishReason).toBe("tool_calls");
    expect(res.message.tool_calls?.length).toBe(1);
    expect(res.message.tool_calls?.[0]?.function.name).toBe("writeFile");
    const parsedArgs = JSON.parse(res.message.tool_calls?.[0]?.function.arguments ?? "{}");
    expect(parsedArgs.path).toBe("src/app/products/[slug]/page.tsx");
    expect(parsedArgs.content).toContain("return <main>Hello</main>;");
  });

  test("rejects agy isolated-cwd confusion refusal and malformed tool JSON so fallback runs", async () => {
    process.env.USE_GEMINI_CLI = "1";
    process.env.NODE_ENV = "development";
    process.env.NVIDIA_API_KEY = "nv_a";

    setGeminiCliRunnerForTests(async () => ({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response:
            "I cannot apply these changes directly because the active workspace (/tmp/nextai-agy-cli-cwd) is empty and the harness tools are not present.",
          usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 },
        },
      }),
    }));
    stubFetch(() => jsonResponse(completion(null, { tool_calls: [{ id: "nv_1", type: "function", function: { name: "writeFile", arguments: '{"path":"a.ts","content":"x"}' } }] })));

    const res = await new MultiModelRouter().chatCompletion({
      role: "coder",
      messages: [{ role: "user", content: "Write a.ts" }],
      tools: [
        {
          type: "function",
          function: {
            name: "writeFile",
            description: "Write file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        },
      ],
    });

    expect(res.provider).toBe("nvidia");
    expect(res.attempts?.[0]?.provider).toBe("gemini-cli");
    expect(res.attempts?.[0]?.error).toContain("isolated temp cwd confusion");
  });
});
