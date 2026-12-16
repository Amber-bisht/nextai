import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MultiModelRouter, resetRouterStateForTests, type StreamTokenChunk } from "../harness/router";

// Mirrors the router expectations in phase4-observability-diff-memory.test.ts and
// sessions-inspector.test.ts (owned by other agents) so router changes are checked
// against them without running those suites. Like those tests, no reset is called
// between env changes: keys must be picked up when env values change.

const KEYS = ["BEDROCK_API_KEY", "NVIDIA_API_KEY", "AWS_BEARER_TOKEN_BEDROCK", "BEDROCK_BASE_URL", "USE_GEMINI_CLI"] as const;
let saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;

beforeEach(() => {
  saved = {};
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.USE_GEMINI_CLI = "0";
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetRouterStateForTests();
});

describe("router compatibility with existing suites", () => {
  test("streams SSE content, tool_calls, and token usage", async () => {
    process.env.BEDROCK_API_KEY = "bdr_test_mock_key";
    const ssePayload = [
      'data: {"choices":[{"delta":{"content":"Thinking..."}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"writeFile","arguments":"{\\"path\\":\\""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"src/app/page.tsx\\"}"}}]}}],"usage":{"prompt_tokens":20,"completion_tokens":15,"total_tokens":35}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    globalThis.fetch = (async () =>
      new Response(ssePayload, { status: 200, headers: { "Content-Type": "text/event-stream" } })) as unknown as typeof fetch;

    const chunks: StreamTokenChunk[] = [];
    const res = await new MultiModelRouter().chatCompletion({
      role: "triage",
      messages: [{ role: "user", content: "hi" }],
      onToken: (c) => chunks.push(c),
    });
    expect(res.message.content).toBe("Thinking...");
    expect(res.message.tool_calls?.[0]?.id).toBe("call_1");
    expect(res.message.tool_calls?.[0]?.function.name).toBe("writeFile");
    expect(res.message.tool_calls?.[0]?.function.arguments).toBe('{"path":"src/app/page.tsx"}');
    expect(res.usage?.totalTokens).toBe(35);
    expect(chunks.some((c) => c.channel === "content" && c.delta === "Thinking...")).toBe(true);
    expect(chunks.some((c) => c.channel === "tool_args")).toBe(true);
  });

  test("captures HTTP 429 fallback attempt chain", async () => {
    process.env.BEDROCK_API_KEY = "bdr_fake_test_key_12345";
    process.env.NVIDIA_API_KEY = "nvapi-fake-test-key-67890";
    let callNum = 0;
    globalThis.fetch = (async () => {
      callNum += 1;
      if (callNum === 1) return new Response("rate limit exceeded", { status: 429 });
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: '{"questions":[]}' } }],
          usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const res = await new MultiModelRouter().chatCompletion({
      role: "triage",
      messages: [{ role: "user", content: "Check telemetry fallback" }],
    });
    expect(res.provider).toBe("nvidia");
    expect(res.usage?.totalTokens).toBe(135);
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
    expect(res.attempts?.length).toBe(2);
    expect(res.attempts?.[0]?.provider).toBe("bedrock");
    expect(res.attempts?.[0]?.keyIndex).toBe(1);
    expect(res.attempts?.[0]?.status).toBe("HTTP_ERROR");
    expect(res.attempts?.[0]?.httpStatus).toBe(429);
    expect(res.attempts?.[1]?.provider).toBe("nvidia");
    expect(res.attempts?.[1]?.status).toBe("OK");
  });

  test("a key added after an earlier call with no key is picked up without a reset", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    const router = new MultiModelRouter();
    await expect(router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "x" }] })).rejects.toThrow(
      /No API key configured/,
    );
    process.env.BEDROCK_API_KEY = "bdr_late";
    const res = await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "x" }] });
    expect(res.provider).toBe("bedrock");
  });
});
