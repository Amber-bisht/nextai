import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setGeminiCliRunnerForTests } from "../harness/gemini-cli";
import { MultiModelRouter, resetRouterStateForTests, type StreamTokenChunk } from "../harness/router";

const KEYS = [
  "USE_GEMINI_CLI",
  "GEMINI_CLI_MODEL",
  "GEMINI_CLI_TRIAGE_MODEL",
  "MODEL_TRIAGE",
  "MODEL_TRIAGE_CHAIN",
] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.USE_GEMINI_CLI = "0";
  setGeminiCliRunnerForTests(null);
  resetRouterStateForTests();
});

afterEach(() => {
  setGeminiCliRunnerForTests(null);
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetRouterStateForTests();
});

describe("router compatibility with existing suites (gemini-cli only)", () => {
  test("streams content, tool_calls, and token usage", async () => {
    process.env.USE_GEMINI_CLI = "1";
    setGeminiCliRunnerForTests(async () => ({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response: JSON.stringify({
            content: "Thinking...",
            tool_calls: [
              { id: "call_1", name: "writeFile", arguments: { path: "src/app/page.tsx" } },
            ],
          }),
          usage: { input_tokens: 20, output_tokens: 15, total_tokens: 35 },
        },
      }),
    }));

    const chunks: StreamTokenChunk[] = [];
    const res = await new MultiModelRouter().chatCompletion({
      role: "triage",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: { name: "writeFile", description: "Write file", parameters: { type: "object" } },
        },
      ],
      onToken: (c) => chunks.push(c),
    });
    expect(res.provider).toBe("gemini-cli");
    expect(res.message.content).toBe("Thinking...");
    expect(res.message.tool_calls?.[0]?.id).toBe("call_1");
    expect(res.message.tool_calls?.[0]?.function.name).toBe("writeFile");
    expect(res.message.tool_calls?.[0]?.function.arguments).toBe('{"path":"src/app/page.tsx"}');
    expect(res.usage?.totalTokens).toBe(35);
    expect(chunks.some((c) => c.channel === "content" && c.delta === "Thinking...")).toBe(true);
    expect(chunks.some((c) => c.channel === "tool_args")).toBe(true);
  });

  test("captures fallback attempt chain across gemini-cli models", async () => {
    process.env.USE_GEMINI_CLI = "1";
    process.env.MODEL_TRIAGE_CHAIN = "gemini-4-hydrogen-high,gemini-4-hydrogen-medium";

    let callNum = 0;
    setGeminiCliRunnerForTests(async () => {
      callNum += 1;
      if (callNum === 1) return { exitCode: 1, stdout: "", stderr: "429 rate limit exceeded" };
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            response: '{"questions":[]}',
            usage: { input_tokens: 120, output_tokens: 15, total_tokens: 135 },
          },
        }),
      };
    });

    const res = await new MultiModelRouter().chatCompletion({
      role: "triage",
      messages: [{ role: "user", content: "Check telemetry fallback" }],
    });
    expect(res.provider).toBe("gemini-cli");
    expect(res.model).toBe("gemini-4-hydrogen-medium");
    expect(res.usage?.totalTokens).toBe(135);
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
    expect(res.attempts?.length).toBe(2);
    expect(res.attempts?.[0]?.model).toBe("gemini-4-hydrogen-high");
    expect(res.attempts?.[0]?.status).toBe("NETWORK_ERROR");
    expect(res.attempts?.[1]?.model).toBe("gemini-4-hydrogen-medium");
    expect(res.attempts?.[1]?.status).toBe("OK");
  });

  test("enabling USE_GEMINI_CLI after an initial disabled error works without reset", async () => {
    setGeminiCliRunnerForTests(async () => ({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }),
    }));
    const router = new MultiModelRouter();
    await expect(router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "x" }] })).rejects.toThrow(
      /not available or disabled/,
    );
    process.env.USE_GEMINI_CLI = "1";
    const res = await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "x" }] });
    expect(res.provider).toBe("gemini-cli");
  });
});
