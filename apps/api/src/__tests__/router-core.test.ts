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
  zodToJsonSchemaFormat,
  type StreamTokenChunk,
} from "../harness/router";

const ENV_PATTERN =
  /^(USE_GEMINI_CLI|AGY_BIN|GEMINI_CLI_BIN|GEMINI_CLI_.*|NODE_ENV)$|^MODEL_(PLANNER|CODER|TRIAGE|FIXER)/;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const key of Object.keys(process.env)) {
    if (ENV_PATTERN.test(key)) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  }
  process.env.USE_GEMINI_CLI = "0";
  setGeminiCliRunnerForTests(null);
  resetRouterStateForTests();
});

afterEach(() => {
  setGeminiCliRunnerForTests(null);
  for (const key of Object.keys(process.env)) {
    if (ENV_PATTERN.test(key)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value !== undefined) process.env[key] = value;
  }
  resetRouterStateForTests();
});

function ndjsonResult(payload: {
  response?: string;
  structured_output?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number; cache_read_tokens?: number };
}): string {
  return [
    JSON.stringify({ event: "init", conversation_id: "conv-test" }),
    JSON.stringify({
      event: "result",
      result: { status: "SUCCESS", ...payload },
    }),
  ].join("\n");
}

describe("gemini-cli enablement and role chains", () => {
  test("respects USE_GEMINI_CLI overrides in dev and production", () => {
    process.env.NODE_ENV = "production";
    process.env.USE_GEMINI_CLI = "1";
    expect(isGeminiCliEnabled()).toBe(true);
    expect(getProviderApiKeys("gemini-cli")).toEqual(["gemini-cli"]);

    process.env.USE_GEMINI_CLI = "0";
    expect(isGeminiCliEnabled()).toBe(false);
    expect(getProviderApiKeys("gemini-cli")).toEqual([]);
  });

  test("MODEL_<ROLE> and MODEL_<ROLE>_CHAIN accept bare ids or gemini-cli:model and ignore legacy HTTP providers", () => {
    process.env.MODEL_CODER = "gemini-4-hydrogen-high";
    expect(getRoleTargets("coder")).toEqual([{ provider: "gemini-cli", model: "gemini-4-hydrogen-high" }]);

    process.env.MODEL_TRIAGE = "gemini-cli:gemini-4-hydrogen-medium";
    expect(getRoleTargets("triage")).toEqual([{ provider: "gemini-cli", model: "gemini-4-hydrogen-medium" }]);

    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warns.push(args.map(String).join(" "));
    try {
      process.env.MODEL_PLANNER_CHAIN =
        "nvidia:nemotron, bedrock:claude, gemini-cli:gemini-4-hydrogen-high, gemini-4-hydrogen-medium, groq:qwen";
      expect(getRoleTargets("planner")).toEqual([
        { provider: "gemini-cli", model: "gemini-4-hydrogen-high" },
        { provider: "gemini-cli", model: "gemini-4-hydrogen-medium" },
      ]);
      expect(warns.some((w) => w.includes("nvidia:nemotron"))).toBe(true);
      expect(warns.some((w) => w.includes("bedrock:claude"))).toBe(true);

      process.env.MODEL_FIXER = "openrouter:foo/bar";
      expect(getRoleTargets("fixer")).toEqual([{ provider: "gemini-cli", model: "auto" }]);
    } finally {
      console.warn = origWarn;
    }
  });

  test("escalate on fixer routes to the coder chain", () => {
    process.env.MODEL_CODER = "gemini-4-hydrogen-xhigh";
    process.env.MODEL_FIXER = "gemini-4-hydrogen-low";
    expect(getRoleTargets("fixer")).toEqual([{ provider: "gemini-cli", model: "gemini-4-hydrogen-low" }]);
    expect(getRoleTargets("fixer", { escalate: true })).toEqual([
      { provider: "gemini-cli", model: "gemini-4-hydrogen-xhigh" },
    ]);
  });
});

describe("timeouts, deadline, cancellation, and cooldowns", () => {
  test("deadlineMs cuts off across multiple chain targets and past deadline starts no attempt", async () => {
    process.env.USE_GEMINI_CLI = "1";
    process.env.MODEL_TRIAGE_CHAIN = "gemini-4-hydrogen-high,gemini-4-hydrogen-medium";

    let calls = 0;
    setGeminiCliRunnerForTests(
      () =>
        new Promise((resolve) => {
          calls += 1;
          setTimeout(() => resolve({ exitCode: 1, stdout: "", stderr: "slow" }), 250);
        }),
    );

    const router = new MultiModelRouter();
    await expect(
      router.chatCompletion({
        role: "triage",
        messages: [{ role: "user", content: "hi" }],
        deadlineMs: Date.now() - 1,
      }),
    ).rejects.toThrow(/deadline/);
    expect(calls).toBe(0);

    await expect(
      router.chatCompletion({
        role: "triage",
        messages: [{ role: "user", content: "hi" }],
        deadlineMs: Date.now() + 80,
      }),
    ).rejects.toThrow(/timed out|deadline/);
    expect(calls).toBe(1);
  });

  test("user cancellation surfaces as 'Run cancelled by user.'", async () => {
    process.env.USE_GEMINI_CLI = "1";
    const ac = new AbortController();
    setGeminiCliRunnerForTests(
      (_args, _stdin, opts) =>
        new Promise((resolve) => {
          opts.signal?.addEventListener("abort", () => resolve({ exitCode: 1, stdout: "", stderr: "aborted" }), {
            once: true,
          });
        }),
    );

    setTimeout(() => ac.abort(), 30);
    await expect(
      new MultiModelRouter().chatCompletion({
        role: "triage",
        messages: [{ role: "user", content: "hi" }],
        signal: ac.signal,
      }),
    ).rejects.toThrow("Run cancelled by user.");
  });

  test("429 cooldown falls back to next model and skips cooling model on immediate retry", async () => {
    process.env.USE_GEMINI_CLI = "1";
    process.env.MODEL_TRIAGE_CHAIN = "gemini-4-hydrogen-high,gemini-4-hydrogen-medium";

    const invokedModels: string[] = [];
    setGeminiCliRunnerForTests(async (args) => {
      const mIdx = args.indexOf("--model");
      const model = mIdx !== -1 ? args[mIdx + 1]! : "auto";
      invokedModels.push(model);
      if (model === "gemini-4-hydrogen-high") {
        return { exitCode: 1, stdout: "", stderr: "429 rate limit" };
      }
      return {
        exitCode: 0,
        stderr: "",
        stdout: ndjsonResult({
          response: "ok",
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, cache_read_tokens: 4 },
        }),
      };
    });

    const router = new MultiModelRouter();
    const first = await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "1" }] });
    expect(first.model).toBe("gemini-4-hydrogen-medium");
    expect(first.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15, cacheReadTokens: 4 });
    expect(invokedModels).toEqual(["gemini-4-hydrogen-high", "gemini-4-hydrogen-medium"]);

    invokedModels.length = 0;
    const second = await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "2" }] });
    expect(second.model).toBe("gemini-4-hydrogen-medium");
    expect(invokedModels).toEqual(["gemini-4-hydrogen-medium"]);
  });

  test("permanent model error drops target for the router lifetime", async () => {
    process.env.USE_GEMINI_CLI = "1";
    process.env.MODEL_TRIAGE_CHAIN = "retired-model,gemini-4-hydrogen-medium";

    const seen: string[] = [];
    setGeminiCliRunnerForTests(async (args) => {
      const mIdx = args.indexOf("--model");
      const model = mIdx !== -1 ? args[mIdx + 1]! : "auto";
      seen.push(model);
      if (model === "retired-model") return { exitCode: 41, stdout: "", stderr: "model not found" };
      return { exitCode: 0, stderr: "", stdout: ndjsonResult({ response: "live ok" }) };
    });

    const router = new MultiModelRouter();
    await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "1" }] });
    await router.chatCompletion({ role: "triage", messages: [{ role: "user", content: "2" }] });
    expect(seen).toEqual(["retired-model", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-medium"]);
  });
});

describe("tool_calls, think stripping, usage estimation, and generateJSON", () => {
  test("estimates usage when omitted and strips <think> blocks from content and stream", async () => {
    process.env.USE_GEMINI_CLI = "1";
    setGeminiCliRunnerForTests(async () => ({
      exitCode: 0,
      stderr: "",
      stdout: ndjsonResult({ response: "<think>hidden thought</think>\nHello world" }),
    }));

    const chunks: StreamTokenChunk[] = [];
    const res = await new MultiModelRouter().chatCompletion({
      role: "triage",
      messages: [{ role: "user", content: "say hi" }],
      onToken: (c) => chunks.push(c),
    });

    expect(stripThinkBlocks("<think>x</think>ok")).toBe("ok");
    expect(res.message.content).toBe("Hello world");
    expect(res.usageEstimated).toBe(true);
    expect(res.usage?.totalTokens).toBeGreaterThan(0);
    expect(chunks.map((c) => c.delta).join("")).toBe("Hello world");
  });

  test("passes --json-schema to agy, retries invalid JSON once, and handles zodToJsonSchemaFormat", async () => {
    process.env.USE_GEMINI_CLI = "1";
    expect(zodToJsonSchemaFormat(z4.object({ a: z4.string() }))?.schema).toBeTruthy();

    let call = 0;
    let capturedArgs: string[] = [];
    setGeminiCliRunnerForTests(async (args) => {
      capturedArgs = args;
      call += 1;
      return {
        exitCode: 0,
        stderr: "",
        stdout: ndjsonResult({
          response: call === 1 ? "not valid json" : JSON.stringify({ title: "Plan", count: 2 }),
          usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
        }),
      };
    });

    const Schema = z.object({ title: z.string(), count: z.number() });
    const res = await new MultiModelRouter().generateJSON({
      role: "planner",
      schema: Schema,
      messages: [{ role: "user", content: "plan" }],
    });
    expect(call).toBe(2);
    expect(res.data).toEqual({ title: "Plan", count: 2 });
    expect(res.attempts?.some((a) => a.status === "SCHEMA_ERROR")).toBe(true);
    expect(capturedArgs).toContain("--json-schema");
  });

  test("repairs literal unescaped newlines inside agy tool_calls JSON strings", async () => {
    process.env.USE_GEMINI_CLI = "1";
    const malformedJsonWithNewlines =
      '{"content":null,"tool_calls":[{"name":"writeFile","arguments":{"path":"src/app/products/[slug]/page.tsx","content":"export default function Page() {\n  return <main>Hello</main>;\n}"}}]}';

    setGeminiCliRunnerForTests(async () => ({
      exitCode: 0,
      stderr: "",
      stdout: ndjsonResult({
        response: malformedJsonWithNewlines,
        usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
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
    const parsedArgs = JSON.parse(res.message.tool_calls?.[0]?.function.arguments ?? "{}");
    expect(parsedArgs.path).toBe("src/app/products/[slug]/page.tsx");
    expect(parsedArgs.content).toContain("<main>Hello</main>");
  });
});
