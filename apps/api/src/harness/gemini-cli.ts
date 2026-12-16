import { existsSync, mkdirSync, realpathSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface GeminiCliChatMessage {
  role: string;
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

export interface GeminiCliToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface GeminiCliToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface GeminiCliCallParams {
  model: string;
  messages: GeminiCliChatMessage[];
  tools?: GeminiCliToolDefinition[];
  jsonSchema?: Record<string, unknown>;
  responseFormat?: { type: "json_object" | "json_schema" | "text"; json_schema?: unknown };
  timeoutMs: number;
  signal?: AbortSignal;
  onToken?: (delta: string) => void;
}

export interface GeminiCliCallResult {
  content: string;
  toolCalls: GeminiCliToolCall[];
  finishReason: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  rawModel?: string;
}

export type GeminiCliRunner = (
  args: string[],
  stdinText: string,
  options: { cwd: string; timeoutMs: number; signal?: AbortSignal }
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

let customRunnerForTests: GeminiCliRunner | null = null;

export function setGeminiCliRunnerForTests(runner: GeminiCliRunner | null): void {
  customRunnerForTests = runner;
}

export function resolveGeminiCliBinary(): string | null {
  const configured = (process.env.AGY_BIN ?? process.env.GEMINI_CLI_BIN)?.trim();
  if (configured && existsSync(configured)) return configured;

  const home = os.homedir();
  const standaloneCandidates = [
    path.join(home, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
  for (const candidate of standaloneCandidates) {
    if (existsSync(candidate)) return candidate;
  }

  // Only accept `agy` from PATH if it is the standalone CLI, not the Antigravity.app GUI launcher.
  const fromPath = Bun.which("agy");
  if (fromPath) {
    try {
      const resolved = realpathSync(fromPath);
      if (!resolved.includes("Antigravity.app") && !resolved.includes("Antigravity IDE.app")) {
        return fromPath;
      }
    } catch {
      // ignore dangling symlink
    }
  }
  return null;
}

/**
 * Local dev uses Gemini CLI when installed (or explicitly forced with USE_GEMINI_CLI=1).
 * Never enabled in production, in automated tests unless opted-in, or when USE_GEMINI_CLI=0.
 */
export function isGeminiCliEnabled(): boolean {
  if (process.env.NODE_ENV === "production") return false;
  const override = process.env.USE_GEMINI_CLI?.trim().toLowerCase();
  if (override === "0" || override === "false" || override === "off") return false;
  if (override === "1" || override === "true" || override === "on") return true;
  if (customRunnerForTests) return true;
  if (process.env.NODE_ENV === "test") return false;
  return Boolean(resolveGeminiCliBinary());
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

function stripXmlToolTags(text: string): string {
  return text.replace(/<\/?tool_call>/gi, "").trim();
}

export function buildGeminiCliPrompt(params: {
  messages: GeminiCliChatMessage[];
  tools?: GeminiCliToolDefinition[];
  jsonSchema?: Record<string, unknown>;
  responseFormat?: { type: "json_object" | "json_schema" | "text"; json_schema?: unknown };
}): string {
  const systemParts: string[] = [];
  const transcriptParts: string[] = [];

  for (const msg of params.messages) {
    if (msg.role === "system") {
      if (msg.content) systemParts.push(msg.content);
      continue;
    }
    if (msg.role === "assistant") {
      const blocks: string[] = [];
      if (msg.content) blocks.push(msg.content);
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        blocks.push(
          `Tool Calls Requested:\n${JSON.stringify(
            msg.tool_calls.map((tc) => ({
              id: tc.id,
              name: tc.function.name,
              arguments: tc.function.arguments,
            })),
            null,
            2
          )}`
        );
      }
      transcriptParts.push(`[ASSISTANT]\n${blocks.join("\n")}`);
      continue;
    }
    if (msg.role === "tool") {
      const header = msg.name
        ? `[TOOL RESULT name=${msg.name} id=${msg.tool_call_id ?? ""}]`
        : `[TOOL RESULT id=${msg.tool_call_id ?? ""}]`;
      transcriptParts.push(`${header}\n${msg.content ?? ""}`);
      continue;
    }
    transcriptParts.push(`[USER]\n${msg.content ?? ""}`);
  }

  const sections: string[] = [];
  if (systemParts.length > 0) {
    sections.push(`# SYSTEM INSTRUCTIONS\n${systemParts.join("\n\n")}`);
  }

  if (params.tools && params.tools.length > 0) {
    const toolSpecs = params.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description ?? "",
      parameters: t.function.parameters ?? {},
    }));
    sections.push(
      `# AVAILABLE TOOLS & OUTPUT CONTRACT\nDo NOT invoke any built-in CLI tools (like list_dir, view_file, write_to_file, run_command, grep_search, or find_by_name). To invoke harness tools, you MUST return a single JSON object (no markdown fences, no XML tags) matching this shape:\n` +
        `{\n  "content": string | null,\n  "tool_calls": [{ "name": string, "arguments": object }]\n}\n\n` +
        `Rules:\n` +
        `- When calling one or more tools, set "tool_calls" to the list of calls and "content" to null (or a brief sentence).\n` +
        `- When you have no tool calls and are giving your final answer, set "tool_calls" to [] and put your answer in "content".\n` +
        `- NEVER emit <tool_call> XML tags.\n\n` +
        `Tools:\n${JSON.stringify(toolSpecs, null, 2)}`
    );
  } else if (
    params.jsonSchema ||
    params.responseFormat?.type === "json_object" ||
    params.responseFormat?.type === "json_schema"
  ) {
    const schemaBlock = params.jsonSchema ?? params.responseFormat?.json_schema;
    sections.push(
      `# JSON OUTPUT CONTRACT\nDo NOT invoke any built-in CLI tools (like list_dir, view_file, or run_command). Respond ONLY with a valid JSON value (no markdown code fences, no commentary).` +
        (schemaBlock ? `\nExpected schema:\n${JSON.stringify(schemaBlock, null, 2)}` : "")
    );
  } else {
    sections.push(
      `# RUNNER CONSTRAINT\nDo NOT invoke any built-in CLI tools (like list_dir, view_file, write_to_file, or run_command). Answer directly in plain text from the conversation context below.`
    );
  }

  sections.push(`# CONVERSATION\n${transcriptParts.join("\n\n")}`);
  return sections.join("\n\n");
}

function extractStats(stats: unknown): {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  rawModel?: string;
} {
  if (!stats || typeof stats !== "object") {
    return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  }
  const rec = stats as Record<string, unknown>;
  let promptTokens = Number(rec.promptTokens ?? 0) || 0;
  let completionTokens = Number(rec.responseTokens ?? rec.completionTokens ?? 0) || 0;
  let totalTokens = Number(rec.totalTokens ?? 0) || 0;
  let rawModel: string | undefined;

  if (rec.models && typeof rec.models === "object") {
    const entries = Object.entries(rec.models as Record<string, unknown>);
    if (entries.length > 0 && !rawModel) {
      rawModel = entries[0]![0];
    }
    let modelPrompt = 0;
    let modelCompletion = 0;
    let modelTotal = 0;
    for (const [, val] of entries) {
      if (!val || typeof val !== "object") continue;
      const tokens = (val as Record<string, unknown>).tokens as Record<string, unknown> | undefined;
      if (!tokens || typeof tokens !== "object") continue;
      modelPrompt += Number(tokens.prompt ?? tokens.input ?? 0) || 0;
      modelCompletion += Number(tokens.candidates ?? tokens.output ?? 0) || 0;
      modelTotal += Number(tokens.total ?? 0) || 0;
    }
    if (modelPrompt > 0 || modelCompletion > 0 || modelTotal > 0) {
      promptTokens = modelPrompt;
      completionTokens = modelCompletion;
      totalTokens = modelTotal || modelPrompt + modelCompletion;
    }
  }

  if (totalTokens === 0) {
    totalTokens = promptTokens + completionTokens;
  }
  return { promptTokens, completionTokens, totalTokens, rawModel };
}

async function defaultSpawnRunner(
  args: string[],
  stdinText: string,
  options: { cwd: string; timeoutMs: number; signal?: AbortSignal }
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const bin = resolveGeminiCliBinary();
  if (!bin) {
    throw new Error("Antigravity CLI (agy) binary not found (install via https://antigravity.google/cli/install.sh)");
  }
  const proc = Bun.spawn([bin, ...args], {
    cwd: options.cwd,
    stdin: new Blob([stdinText]),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      TERM: process.env.TERM && process.env.TERM !== "dumb" ? process.env.TERM : "xterm-256color",
      NO_COLOR: "1",
    },
  });

  let timedOut = false;
  let aborted = false;

  const onAbort = () => {
    aborted = true;
    try {
      proc.kill();
    } catch {
      // ignore already exited
    }
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, options.timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error(`gemini CLI timed out after ${options.timeoutMs}ms`);
    }
    if (aborted) {
      throw new Error("gemini CLI request aborted");
    }
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export async function runGeminiCliAttempt(
  params: GeminiCliCallParams
): Promise<GeminiCliCallResult> {
  const prompt = buildGeminiCliPrompt({
    messages: params.messages,
    tools: params.tools,
    jsonSchema: params.jsonSchema,
    responseFormat: params.responseFormat,
  });

  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
  ];
  const model = params.model.trim();
  if (model && model !== "auto" && model !== "default") {
    args.push("--model", model);
  }
  if (params.jsonSchema && (!params.tools || params.tools.length === 0)) {
    args.push("--json-schema", JSON.stringify(params.jsonSchema));
  }

  const cwd = path.join(os.tmpdir(), "nextai-agy-cli-cwd");
  mkdirSync(cwd, { recursive: true });

  const stdinPayload = `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
  const runner = customRunnerForTests ?? defaultSpawnRunner;
  const { exitCode, stdout, stderr } = await runner(args, stdinPayload, {
    cwd,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
  });

  if (exitCode !== 0) {
    const raw = (stderr || stdout || `exit code ${exitCode}`)
      .replace(/\x1b\[[0-9;]*m/g, "")
      .split(/\r?\n/)
      .filter((line) => !/^(Warning: (Basic terminal|256-color)|Ripgrep is not available)/i.test(line.trim()))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const detail = (raw || stderr || stdout || `exit code ${exitCode}`).trim().slice(0, 600);
    throw new Error(`agy exited with ${exitCode}: ${detail}`);
  }

  let responseText = stdout.trim();
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let rawModel: string | undefined;

  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let parsedStreamResult = false;
  if (lines.length > 0 && lines.every((l) => l.startsWith("{"))) {
    let accumulatedDeltas = "";
    for (const line of lines) {
      try {
        const evt = JSON.parse(line) as Record<string, unknown>;
        if (evt.event === "step_update" && evt.step_update && typeof evt.step_update === "object") {
          const step = evt.step_update as Record<string, unknown>;
          if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
            accumulatedDeltas += step.text_delta;
          }
          parsedStreamResult = true;
        } else if (evt.event === "result" && evt.result && typeof evt.result === "object") {
          parsedStreamResult = true;
          const resultObj = evt.result as Record<string, unknown>;
          if (resultObj.status === "ERROR") {
            const errMsg =
              (typeof resultObj.error === "string" && resultObj.error) ||
              (typeof resultObj.response === "string" && resultObj.response) ||
              "agy returned ERROR status";
            throw new Error(`agy error: ${errMsg.slice(0, 600)}`);
          }
          if (resultObj.structured_output !== undefined) {
            responseText = JSON.stringify(resultObj.structured_output);
          } else if (typeof resultObj.response === "string") {
            responseText = resultObj.response;
          } else if (accumulatedDeltas) {
            responseText = accumulatedDeltas;
          }
          const usage = resultObj.usage as Record<string, unknown> | undefined;
          if (usage && typeof usage === "object") {
            promptTokens = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
            completionTokens = Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0;
            totalTokens =
              Number(usage.total_tokens ?? 0) || promptTokens + completionTokens;
          }
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("agy error:")) {
          throw err;
        }
      }
    }
  }

  if (!parsedStreamResult && responseText.startsWith("{")) {
    try {
      const outer = JSON.parse(responseText) as Record<string, unknown>;
      if (typeof outer.response === "string") {
        responseText = outer.response;
      }
      const stats = extractStats(outer.stats);
      promptTokens = stats.promptTokens;
      completionTokens = stats.completionTokens;
      totalTokens = stats.totalTokens;
      rawModel = stats.rawModel;
    } catch {
      // fall back to treating stdout as raw text
    }
  }

  const cleaned = stripXmlToolTags(responseText);

  if (params.tools && params.tools.length > 0) {
    const candidate = stripCodeFences(cleaned);
    try {
      const parsed = JSON.parse(candidate) as {
        content?: string | null;
        tool_calls?: Array<{ id?: string; name?: string; arguments?: unknown }>;
      };
      if (parsed && typeof parsed === "object" && ("tool_calls" in parsed || "content" in parsed)) {
        const calls: GeminiCliToolCall[] = Array.isArray(parsed.tool_calls)
          ? parsed.tool_calls
              .filter((tc) => tc && typeof tc.name === "string" && tc.name.trim().length > 0)
              .map((tc, idx) => ({
                id:
                  typeof tc.id === "string" && tc.id.trim()
                    ? tc.id.trim()
                    : `gemini-call-${idx}-${crypto.randomUUID().slice(0, 8)}`,
                type: "function",
                function: {
                  name: tc.name!.trim(),
                  arguments:
                    typeof tc.arguments === "string"
                      ? tc.arguments
                      : JSON.stringify(tc.arguments ?? {}),
                },
              }))
          : [];
        const textContent = typeof parsed.content === "string" ? parsed.content : "";
        if (textContent && params.onToken) params.onToken(textContent);
        return {
          content: textContent,
          toolCalls: calls,
          finishReason: calls.length > 0 ? "tool_calls" : "stop",
          promptTokens,
          completionTokens,
          totalTokens,
          rawModel,
        };
      }
    } catch {
      // Fall back to plain content if Gemini responded directly without wrapper JSON
    }
  }

  const finalContent =
    params.jsonSchema ||
    params.responseFormat?.type === "json_object" ||
    params.responseFormat?.type === "json_schema"
      ? stripCodeFences(cleaned)
      : cleaned;

  if (finalContent && params.onToken) {
    params.onToken(finalContent);
  }

  return {
    content: finalContent,
    toolCalls: [],
    finishReason: "stop",
    promptTokens,
    completionTokens,
    totalTokens,
    rawModel,
  };
}
