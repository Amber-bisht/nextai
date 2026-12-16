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
  idleTimeoutMs?: number;
  sessionKey?: string;
  signal?: AbortSignal;
  onToken?: (delta: string, channel: "content" | "tool_args") => void;
}

export interface GeminiCliCallResult {
  content: string;
  toolCalls: GeminiCliToolCall[];
  finishReason: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  ttftMs?: number;
  rawModel?: string;
}

export type GeminiCliRunner = (
  args: string[],
  stdinText: string,
  options: { cwd: string; timeoutMs: number; signal?: AbortSignal }
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

let customRunnerForTests: GeminiCliRunner | null = null;
let cachedDefaultAgyModel: string | undefined;
let cachedDefaultAgyModelPromise: Promise<string | undefined> | null = null;

export function setGeminiCliRunnerForTests(runner: GeminiCliRunner | null): void {
  customRunnerForTests = runner;
  cachedDefaultAgyModel = undefined;
  cachedDefaultAgyModelPromise = null;
}

export function parseDefaultModelFromModelsOutput(stdout: string): string | undefined {
  const clean = stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "\n");
  for (const rawLine of clean.split("\n")) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const match = /^([a-z0-9][a-z0-9._-]{2,})(?:\s|$)/i.exec(line);
    if (match) {
      const candidate = match[1]!;
      if (candidate !== "auto" && candidate !== "default") {
        return candidate;
      }
    }
  }
  return undefined;
}

async function resolveActiveGeminiCliDefaultModel(bin: string | null): Promise<string | undefined> {
  if (cachedDefaultAgyModel) return cachedDefaultAgyModel;
  if (!bin || customRunnerForTests || process.env.NODE_ENV === "test") return undefined;
  if (cachedDefaultAgyModelPromise) return cachedDefaultAgyModelPromise;

  cachedDefaultAgyModelPromise = (async () => {
    try {
      const proc = Bun.spawn([bin, "models"], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, NO_COLOR: "1" },
      });
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
      }, 10_000);
      const out = await new Response(proc.stdout).text().catch(() => "");
      clearTimeout(timer);
      const parsed = parseDefaultModelFromModelsOutput(out);
      if (parsed) cachedDefaultAgyModel = parsed;
      return parsed;
    } catch {
      return undefined;
    } finally {
      cachedDefaultAgyModelPromise = null;
    }
  })();

  return cachedDefaultAgyModelPromise;
}

function normalizeExplicitModel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "auto" || trimmed === "default") return undefined;
  return trimmed;
}

function extractModelFromStreamEvent(obj: Record<string, unknown> | undefined): string | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  const direct =
    normalizeExplicitModel(obj.model) ??
    normalizeExplicitModel(obj.model_name) ??
    normalizeExplicitModel(obj.modelName) ??
    normalizeExplicitModel(obj.selected_model) ??
    normalizeExplicitModel(obj.default_model);
  if (direct) return direct;
  if (obj.stats) {
    const statsModel = normalizeExplicitModel(extractStats(obj.stats).rawModel);
    if (statsModel) return statsModel;
  }
  return undefined;
}

const DISABLED_BUILTIN_TOOLS_SETTINGS = JSON.stringify({
  permissions: {
    deny: [
      "run_command",
      "list_dir",
      "view_file",
      "write_to_file",
      "replace_file_content",
      "multi_replace_file_content",
      "sed_file",
      "find_by_name",
      "grep_search",
      "read_url_content",
      "search_web",
      "browser_subagent",
    ],
  },
});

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
 * Uses Antigravity CLI (`agy`) when installed (or opted-in via USE_GEMINI_CLI=1 / test runner).
 * Disabled in automated tests unless opted-in or mocked, or when USE_GEMINI_CLI=0.
 */
export function isGeminiCliEnabled(): boolean {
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

/**
 * Escapes literal control characters (newlines, tabs, CR) inside JSON string literals.
 * LLMs occasionally emit raw newlines inside multi-line source code strings in tool_calls.
 */
export function repairUnescapedStringControlChars(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      out += ch;
      continue;
    }
    if (inString) {
      if (ch === "\n") {
        out += "\\n";
        continue;
      }
      if (ch === "\r") {
        out += "\\r";
        continue;
      }
      if (ch === "\t") {
        out += "\\t";
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        out += `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function extractBalancedJsonObject(raw: string): string | null {
  const start = raw.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) return raw.slice(start, i + 1);
      }
    }
  }
  return null;
}

function parseJsonWithRepair(candidate: string): unknown {
  try {
    return JSON.parse(candidate);
  } catch {
    const repaired = repairUnescapedStringControlChars(candidate);
    try {
      return JSON.parse(repaired);
    } catch {
      const extracted = extractBalancedJsonObject(repaired);
      if (!extracted) throw new Error("malformed JSON object");
      return JSON.parse(extracted);
    }
  }
}

function formatMessagesForPrompt(messages: GeminiCliChatMessage[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      if (msg.content) parts.push(`[SYSTEM]\n${msg.content}`);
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
          )}`,
        );
      }
      parts.push(`[ASSISTANT]\n${blocks.join("\n")}`);
      continue;
    }
    if (msg.role === "tool") {
      const header = msg.name
        ? `[TOOL RESULT name=${msg.name} id=${msg.tool_call_id ?? ""}]`
        : `[TOOL RESULT id=${msg.tool_call_id ?? ""}]`;
      parts.push(`${header}\n${msg.content ?? ""}`);
      continue;
    }
    parts.push(`[USER]\n${msg.content ?? ""}`);
  }
  return parts.join("\n\n");
}

export function buildGeminiCliPrompt(params: {
  messages: GeminiCliChatMessage[];
  tools?: GeminiCliToolDefinition[];
  jsonSchema?: Record<string, unknown>;
  responseFormat?: { type: "json_object" | "json_schema" | "text"; json_schema?: unknown };
}): string {
  const systemParts: string[] = [];
  const transcriptMessages: GeminiCliChatMessage[] = [];

  for (const msg of params.messages) {
    if (msg.role === "system") {
      if (msg.content) systemParts.push(msg.content);
    } else {
      transcriptMessages.push(msg);
    }
  }

  const sections: string[] = [];
  if (systemParts.length > 0) {
    sections.push(`# SYSTEM INSTRUCTIONS\n${systemParts.join("\n\n")}`);
  }

  sections.push(
    `# SANDBOX ISOLATION RULE\nYour OS process directory is an intentionally empty isolation folder — NEVER run built-in CLI tools (list_dir, view_file, write_to_file, run_command, grep_search, find_by_name) against it or inspect it. All workspace files live inside the remote harness sandbox.`,
  );

  if (params.tools && params.tools.length > 0) {
    const toolSpecs = params.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description ?? "",
      parameters: t.function.parameters ?? {},
    }));
    sections.push(
      `# AVAILABLE HARNESS TOOLS & JSON OUTPUT CONTRACT\nAccess the Next.js workspace ONLY by returning a single valid JSON object (no markdown fences, no XML tags) matching:\n` +
        `{"content": string | null, "tool_calls": [{"name": string, "arguments": object}]}\n\n` +
        `Rules:\n` +
        `- Properly escape all newlines (\\n), quotes (\\"), and tabs inside JSON string values.\n` +
        `- When calling harness tools, put them in "tool_calls" and set "content" to null (or a brief note).\n` +
        `- When finished with no more tool calls, set "tool_calls" to [] and put your summary in "content".\n` +
        `- NEVER emit <tool_call> XML tags.\n\n` +
        `Tools:\n${JSON.stringify(toolSpecs)}`,
    );
  } else if (
    params.jsonSchema ||
    params.responseFormat?.type === "json_object" ||
    params.responseFormat?.type === "json_schema"
  ) {
    const schemaBlock = params.jsonSchema ?? params.responseFormat?.json_schema;
    sections.push(
      `# JSON OUTPUT CONTRACT\nRespond ONLY with a valid JSON value (no markdown code fences, no commentary).` +
        (schemaBlock ? `\nExpected schema:\n${JSON.stringify(schemaBlock)}` : ""),
    );
  }

  sections.push(`# CONVERSATION\n${formatMessagesForPrompt(transcriptMessages)}`);
  return sections.join("\n\n");
}

function buildGeminiCliDeltaPrompt(
  deltaMessages: GeminiCliChatMessage[],
  tools?: GeminiCliToolDefinition[],
): string {
  const reminder =
    tools && tools.length > 0
      ? `\n\nRespond ONLY with valid JSON: {"content": string | null, "tool_calls": [{"name": string, "arguments": object}]}. Never use built-in OS tools.`
      : "";
  return `# NEW MESSAGES\n${formatMessagesForPrompt(deltaMessages)}${reminder}`;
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

function transcriptDigest(messages: GeminiCliChatMessage[]): string {
  return messages
    .map((m) => `${m.role}:${m.tool_call_id ?? ""}:${m.content?.length ?? 0}:${m.tool_calls?.length ?? 0}`)
    .join("|");
}

interface StreamTurnResult {
  responseText: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  ttftMs?: number;
  rawModel?: string;
}

interface PersistentAgySession {
  key: string;
  model: string;
  hasTools: boolean;
  proc: ReturnType<typeof Bun.spawn>;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  remainder: string;
  sentCount: number;
  sentDigest: string;
  busy: boolean;
}

const activeSessions = new Map<string, PersistentAgySession>();

function destroySession(session: PersistentAgySession): void {
  activeSessions.delete(session.key);
  try {
    session.reader.cancel().catch(() => undefined);
  } catch {
    // ignore
  }
  try {
    (session.proc.stdin as { end?: () => void } | undefined)?.end?.();
  } catch {
    // ignore
  }
  try {
    session.proc.kill();
  } catch {
    // ignore
  }
}

export function closeGeminiCliSession(sessionKey: string): void {
  const session = activeSessions.get(sessionKey);
  if (session) destroySession(session);
}

function buildAgyArgs(params: {
  model: string;
  jsonSchema?: Record<string, unknown>;
  hasTools: boolean;
}): string[] {
  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    "--settings",
    DISABLED_BUILTIN_TOOLS_SETTINGS,
  ];
  const model = params.model.trim();
  if (model && model !== "auto" && model !== "default") {
    args.push("--model", model);
  }
  if (params.jsonSchema && !params.hasTools) {
    args.push("--json-schema", JSON.stringify(params.jsonSchema));
  }
  return args;
}

async function readStreamJsonTurn(opts: {
  session: PersistentAgySession;
  promptLine: string;
  hasTools: boolean;
  timeoutMs: number;
  idleTimeoutMs: number;
  signal?: AbortSignal;
  startedAt: number;
  onToken?: (delta: string, channel: "content" | "tool_args") => void;
}): Promise<StreamTurnResult> {
  const { session } = opts;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  let abortReason: "idle" | "total" | "cancel" | undefined;
  let rejectAbort: (err: Error) => void = () => {};
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  abortPromise.catch(() => {});

  const triggerAbort = (reason: "idle" | "total" | "cancel") => {
    if (abortReason) return;
    abortReason = reason;
    destroySession(session);
    const messages: Record<typeof reason, string> = {
      idle: `agy idle timeout: no data for ${opts.idleTimeoutMs}ms`,
      total: `agy CLI timed out after ${opts.timeoutMs}ms`,
      cancel: "agy CLI request aborted",
    };
    rejectAbort(new Error(messages[reason]));
  };

  const onCancel = () => triggerAbort("cancel");
  if (opts.signal) {
    if (opts.signal.aborted) {
      triggerAbort("cancel");
      throw new Error("agy CLI request aborted");
    }
    opts.signal.addEventListener("abort", onCancel, { once: true });
  }

  const totalTimer = setTimeout(() => triggerAbort("total"), opts.timeoutMs);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => triggerAbort("idle"), opts.idleTimeoutMs);
  };
  resetIdle();

  try {
    const stdin = session.proc.stdin as { write: (chunk: Uint8Array) => number | Promise<number>; flush?: () => void };
    await stdin.write(encoder.encode(opts.promptLine));
    stdin.flush?.();

    let accumulatedDeltas = "";
    let firstTokenMs: number | undefined;
    let decidedChannel: "content" | "tool_args" | undefined;
    let rawModel: string | undefined;

    while (true) {
      const readRes = await Promise.race([session.reader.read(), abortPromise]);
      resetIdle();
      if (readRes.done) {
        const stderrText = await new Response(session.proc.stderr as ReadableStream<Uint8Array>)
          .text()
          .catch(() => "");
        const exitCode = await session.proc.exited.catch(() => -1);
        const detail = cleanCliErrorText(stderrText) || `agy stream closed unexpectedly (exit ${exitCode})`;
        throw new Error(`agy exited with ${exitCode}: ${detail.slice(0, 600)}`);
      }

      session.remainder += decoder.decode(readRes.value, { stream: true });
      let nl: number;
      while ((nl = session.remainder.indexOf("\n")) !== -1) {
        const line = session.remainder.slice(0, nl).trim();
        session.remainder = session.remainder.slice(nl + 1);
        if (!line || !line.startsWith("{")) continue;
        let evt: Record<string, unknown>;
        try {
          evt = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        rawModel ||= extractModelFromStreamEvent(evt);
        if (evt.event === "init" && evt.init && typeof evt.init === "object") {
          rawModel ||= extractModelFromStreamEvent(evt.init as Record<string, unknown>);
        } else if (evt.event === "step_update" && evt.step_update && typeof evt.step_update === "object") {
          const step = evt.step_update as Record<string, unknown>;
          rawModel ||= extractModelFromStreamEvent(step);
          if (step.step_type === "agent_response" && typeof step.text_delta === "string" && step.text_delta) {
            if (firstTokenMs === undefined) firstTokenMs = Date.now() - opts.startedAt;
            accumulatedDeltas += step.text_delta;
            if (!decidedChannel) {
              const trimmed = accumulatedDeltas.trimStart();
              if (trimmed.length > 0) {
                decidedChannel = opts.hasTools && (trimmed.startsWith("{") || trimmed.startsWith("```")) ? "tool_args" : "content";
              }
            }
            if (opts.onToken && decidedChannel) {
              opts.onToken(step.text_delta, decidedChannel);
            }
          }
        } else if (evt.event === "result" && evt.result && typeof evt.result === "object") {
          const resultObj = evt.result as Record<string, unknown>;
          rawModel ||= extractModelFromStreamEvent(resultObj);
          if (resultObj.status === "ERROR") {
            const errMsg =
              (typeof resultObj.error === "string" && resultObj.error) ||
              (typeof resultObj.response === "string" && resultObj.response) ||
              "agy returned ERROR status";
            throw new Error(`agy error: ${errMsg.slice(0, 600)}`);
          }
          let responseText = "";
          if (resultObj.structured_output !== undefined) {
            responseText = JSON.stringify(resultObj.structured_output);
          } else if (typeof resultObj.response === "string") {
            responseText = resultObj.response;
          } else {
            responseText = accumulatedDeltas;
          }
          const usage = resultObj.usage as Record<string, unknown> | undefined;
          const promptTokens = Number(usage?.input_tokens ?? usage?.prompt_tokens ?? 0) || 0;
          const completionTokens = Number(usage?.output_tokens ?? usage?.completion_tokens ?? 0) || 0;
          const totalTokens = Number(usage?.total_tokens ?? 0) || promptTokens + completionTokens;
          const cacheReadTokens = Number(usage?.cache_read_tokens ?? 0) || 0;
          return {
            responseText,
            promptTokens,
            completionTokens,
            totalTokens,
            ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
            ttftMs: firstTokenMs,
            ...(rawModel ? { rawModel } : {}),
          };
        }
      }
    }
  } finally {
    clearTimeout(totalTimer);
    if (idleTimer) clearTimeout(idleTimer);
    opts.signal?.removeEventListener("abort", onCancel);
  }
}

function cleanCliErrorText(rawText: string): string {
  return rawText
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .filter((line) => !/^(Warning: (Basic terminal|256-color|True color)|Ripgrep is not available)/i.test(line.trim()))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

async function runViaPersistentOrOneShotAgy(params: {
  args: string[];
  cwd: string;
  model: string;
  messages: GeminiCliChatMessage[];
  hasTools: boolean;
  fullPrompt: string;
  timeoutMs: number;
  idleTimeoutMs: number;
  sessionKey?: string;
  signal?: AbortSignal;
  startedAt: number;
  onToken?: (delta: string, channel: "content" | "tool_args") => void;
}): Promise<StreamTurnResult> {
  const bin = resolveGeminiCliBinary();
  if (!bin) {
    throw new Error("Antigravity CLI (agy) binary not found (install via https://antigravity.google/cli/install.sh)");
  }

  let session = params.sessionKey ? activeSessions.get(params.sessionKey) : undefined;
  const canReuseSession =
    Boolean(session) &&
    !session!.busy &&
    session!.model === params.model &&
    session!.hasTools === params.hasTools &&
    params.messages.length > session!.sentCount &&
    transcriptDigest(params.messages.slice(0, session!.sentCount)) === session!.sentDigest;

  if (session && !canReuseSession) {
    destroySession(session);
    session = undefined;
  }

  let promptToSend: string;
  if (session && canReuseSession) {
    promptToSend = buildGeminiCliDeltaPrompt(
      params.messages.slice(session.sentCount),
      params.hasTools ? [] : undefined,
    );
  } else {
    const proc = Bun.spawn([bin, ...params.args], {
      cwd: params.cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        TERM: process.env.TERM && process.env.TERM !== "dumb" ? process.env.TERM : "xterm-256color",
        NO_COLOR: "1",
      },
    });
    session = {
      key: params.sessionKey ?? `__oneshot_${crypto.randomUUID()}`,
      model: params.model,
      hasTools: params.hasTools,
      proc,
      reader: proc.stdout.getReader(),
      remainder: "",
      sentCount: 0,
      sentDigest: "",
      busy: false,
    };
    if (params.sessionKey) {
      activeSessions.set(params.sessionKey, session);
    }
    promptToSend = params.fullPrompt;
  }

  session.busy = true;
  const promptLine = `${JSON.stringify({ event: "user", message: { content: promptToSend } })}\n`;
  try {
    const result = await readStreamJsonTurn({
      session,
      promptLine,
      hasTools: params.hasTools,
      timeoutMs: params.timeoutMs,
      idleTimeoutMs: params.idleTimeoutMs,
      signal: params.signal,
      startedAt: params.startedAt,
      onToken: params.onToken,
    });
    session.busy = false;
    session.sentCount = params.messages.length;
    session.sentDigest = transcriptDigest(params.messages);
    if (!params.sessionKey) {
      destroySession(session);
    }
    return result;
  } catch (err) {
    destroySession(session);
    throw err;
  }
}

async function runViaCustomTestRunner(
  runner: GeminiCliRunner,
  args: string[],
  fullPrompt: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<StreamTurnResult> {
  const stdinPayload = `${JSON.stringify({ event: "user", message: { content: fullPrompt } })}\n`;
  const { exitCode, stdout, stderr } = await runner(args, stdinPayload, { cwd, timeoutMs, signal });
  if (exitCode !== 0) {
    const detail = cleanCliErrorText(stderr || stdout) || `exit code ${exitCode}`;
    throw new Error(`agy exited with ${exitCode}: ${detail.slice(0, 600)}`);
  }

  let responseText = stdout.trim();
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let cacheReadTokens: number | undefined;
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
        rawModel ||= extractModelFromStreamEvent(evt);
        if (evt.event === "init" && evt.init && typeof evt.init === "object") {
          rawModel ||= extractModelFromStreamEvent(evt.init as Record<string, unknown>);
          parsedStreamResult = true;
        } else if (evt.event === "step_update" && evt.step_update && typeof evt.step_update === "object") {
          const step = evt.step_update as Record<string, unknown>;
          rawModel ||= extractModelFromStreamEvent(step);
          if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
            accumulatedDeltas += step.text_delta;
          }
          parsedStreamResult = true;
        } else if (evt.event === "result" && evt.result && typeof evt.result === "object") {
          parsedStreamResult = true;
          const resultObj = evt.result as Record<string, unknown>;
          rawModel ||= extractModelFromStreamEvent(resultObj);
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
            completionTokens = Number(usage.output_tokens ?? usage?.completion_tokens ?? 0) || 0;
            totalTokens = Number(usage.total_tokens ?? 0) || promptTokens + completionTokens;
            const cached = Number(usage.cache_read_tokens ?? 0) || 0;
            if (cached > 0) cacheReadTokens = cached;
          }
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("agy error:")) throw err;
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

  return {
    responseText,
    promptTokens,
    completionTokens,
    totalTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    rawModel,
  };
}

function normalizeParsedToolCalls(
  parsed: unknown,
): { matched: true; content: string; toolCalls: GeminiCliToolCall[] } | { matched: false } {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { matched: false };
  }
  const rec = parsed as Record<string, unknown>;

  // Support both `{ content, tool_calls }` and single-call `{ name, arguments }`.
  type RawCallItem = { id?: string; name?: string; arguments?: unknown; arguments_json?: unknown };
  let rawCalls: RawCallItem[] = [];
  if ("tool_calls" in rec || "content" in rec) {
    rawCalls = Array.isArray(rec.tool_calls) ? (rec.tool_calls as RawCallItem[]) : [];
  } else if (typeof rec.name === "string" && rec.name.trim() && ("arguments" in rec || "arguments_json" in rec)) {
    rawCalls = [
      {
        name: rec.name,
        arguments: rec.arguments,
        arguments_json: rec.arguments_json,
      },
    ];
  } else {
    return { matched: false };
  }

  const calls: GeminiCliToolCall[] = rawCalls
    .filter((tc) => tc && typeof tc.name === "string" && tc.name.trim().length > 0)
    .map((tc, idx) => {
      let argsValue = tc.arguments;
      if (argsValue === undefined && tc.arguments_json !== undefined) {
        argsValue = tc.arguments_json;
      }
      return {
        id:
          typeof tc.id === "string" && tc.id.trim()
            ? tc.id.trim()
            : `gemini-call-${idx}-${crypto.randomUUID().slice(0, 8)}`,
        type: "function",
        function: {
          name: tc.name!.trim(),
          arguments: typeof argsValue === "string" ? argsValue : JSON.stringify(argsValue ?? {}),
        },
      };
    });

  const textContent = typeof rec.content === "string" ? rec.content : "";
  return { matched: true, content: textContent, toolCalls: calls };
}

const CWD_CONFUSION_RE =
  /(\bnextai-(?:agy|gemini)-cli-cwd\b|\bactive workspace\b.*\bis empty\b|\bdirectory\b.*\bis empty\b.*\bls\b|harness tools?\b.*\bare not present\b)/i;

export async function runGeminiCliAttempt(
  params: GeminiCliCallParams,
): Promise<GeminiCliCallResult> {
  const hasTools = Boolean(params.tools && params.tools.length > 0);
  const fullPrompt = buildGeminiCliPrompt({
    messages: params.messages,
    tools: params.tools,
    jsonSchema: params.jsonSchema,
    responseFormat: params.responseFormat,
  });

  const args = buildAgyArgs({
    model: params.model,
    jsonSchema: params.jsonSchema,
    hasTools,
  });

  const cwd = path.join(os.tmpdir(), "nextai-agy-cli-cwd");
  mkdirSync(cwd, { recursive: true });

  const startedAt = Date.now();
  const explicitModel = normalizeExplicitModel(params.model);
  const defaultModelPromise = explicitModel
    ? Promise.resolve(explicitModel)
    : resolveActiveGeminiCliDefaultModel(resolveGeminiCliBinary());

  const streamResult = customRunnerForTests
    ? await runViaCustomTestRunner(
        customRunnerForTests,
        args,
        fullPrompt,
        cwd,
        params.timeoutMs,
        params.signal,
      )
    : await runViaPersistentOrOneShotAgy({
        args,
        cwd,
        model: params.model,
        messages: params.messages,
        hasTools,
        fullPrompt,
        timeoutMs: params.timeoutMs,
        idleTimeoutMs: params.idleTimeoutMs ?? Math.min(params.timeoutMs, 60_000),
        sessionKey: params.sessionKey,
        signal: params.signal,
        startedAt,
        onToken: params.onToken,
      });

  const resolvedRawModel =
    normalizeExplicitModel(streamResult.rawModel) ??
    explicitModel ??
    (await defaultModelPromise);

  const cleaned = stripXmlToolTags(streamResult.responseText);

  if (hasTools) {
    const candidate = stripCodeFences(cleaned);
    let parsed: unknown;
    let parseFailed = false;
    try {
      parsed = parseJsonWithRepair(candidate);
    } catch {
      parseFailed = true;
    }

    if (!parseFailed) {
      const normalized = normalizeParsedToolCalls(parsed);
      if (normalized.matched) {
        if (normalized.toolCalls.length === 0 && CWD_CONFUSION_RE.test(normalized.content)) {
          throw new Error("agy refused due to isolated temp cwd confusion");
        }
        // If custom test runner buffered everything, emit deltas once here; live stream already emitted deltas.
        if (customRunnerForTests && params.onToken) {
          if (normalized.content) params.onToken(normalized.content, "content");
          for (const tc of normalized.toolCalls) {
            params.onToken(`${tc.function.name}(${tc.function.arguments}`, "tool_args");
          }
        }
        return {
          content: normalized.content,
          toolCalls: normalized.toolCalls,
          finishReason: normalized.toolCalls.length > 0 ? "tool_calls" : "stop",
          promptTokens: streamResult.promptTokens,
          completionTokens: streamResult.completionTokens,
          totalTokens: streamResult.totalTokens,
          ...(streamResult.cacheReadTokens !== undefined ? { cacheReadTokens: streamResult.cacheReadTokens } : {}),
          ttftMs: streamResult.ttftMs,
          rawModel: resolvedRawModel,
        };
      }
    }

    // Never silently drop malformed tool_calls JSON as a clean `stop` turn.
    if (candidate.trimStart().startsWith("{") || /"tool_calls"\s*:/.test(cleaned)) {
      throw new Error("agy returned malformed tool_calls JSON");
    }
    if (CWD_CONFUSION_RE.test(cleaned)) {
      throw new Error("agy refused due to isolated temp cwd confusion");
    }
  }

  const finalContent =
    params.jsonSchema ||
    params.responseFormat?.type === "json_object" ||
    params.responseFormat?.type === "json_schema"
      ? stripCodeFences(cleaned)
      : cleaned;

  if (customRunnerForTests && finalContent && params.onToken) {
    params.onToken(finalContent, "content");
  }

  return {
    content: finalContent,
    toolCalls: [],
    finishReason: "stop",
    promptTokens: streamResult.promptTokens,
    completionTokens: streamResult.completionTokens,
    totalTokens: streamResult.totalTokens,
    ...(streamResult.cacheReadTokens !== undefined ? { cacheReadTokens: streamResult.cacheReadTokens } : {}),
    ttftMs: streamResult.ttftMs,
    rawModel: resolvedRawModel,
  };
}
