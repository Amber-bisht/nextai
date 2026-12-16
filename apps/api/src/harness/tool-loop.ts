import type { UsageKind } from "../infra/credits";
import type { SandboxInstance } from "../infra/sandbox";
import { closeGeminiCliSession } from "./gemini-cli";
import { truncateBoundedText, type UiGuardPolicy } from "./guardrails";
import type {
  AgentRole,
  ChatMessage,
  MultiModelRouter,
  RouterAttemptRecord,
  RouterCompletionResult,
  ToolCall,
  ToolDefinition,
} from "./router";
import type { RunPhase, RunState } from "./run-types";
import type { RunTelemetry, StreamCallback } from "./telemetry";
import { CODING_TOOLS, executeCodingTool, type ToolExecutionContext } from "./tools";

/** Tools that never change the workspace; consecutive calls of one step run in parallel. */
export const READ_ONLY_TOOL_NAMES = new Set(["listFiles", "listDocs", "grep", "readFile"]);
const MUTATING_TOOL_NAMES = new Set(["writeFile", "applyPatch", "deleteFile", "generateImage"]);
const WRITE_TOOL_NAMES = new Set(["writeFile", "applyPatch"]);

export const READ_ONLY_TOOLS: ToolDefinition[] = CODING_TOOLS.filter((t) =>
  READ_ONLY_TOOL_NAMES.has(t.function.name),
);

const LARGE_ARGS_CHARS = 600;
const PROTECTED_TAIL = 6;
const PROTECTED_TURNS = 2;
const MAX_LENGTH_NUDGES = 3;
const READ_ONLY_NUDGE_AT = 3;
const MAX_CONSECUTIVE_READ_STEPS = 6;
const MAX_READS_PER_LOOP = 45;

export const TRUNCATED_OUTPUT_NOTE =
  "Your previous reply was cut off at the output token limit. Continue in smaller pieces: write large files in parts (a smaller writeFile first, then applyPatch with `edits` to add the rest) or split the code into several smaller files.";

function messageChars(m: ChatMessage): number {
  return (m.content?.length ?? 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
}

function totalChars(messages: ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + messageChars(m), 0);
}

function compactToolCallArguments(rawArgs: string): string {
  try {
    const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
    const summary: Record<string, unknown> = { _compactedChars: rawArgs.length };
    if (typeof parsed?.path === "string") summary.path = parsed.path;
    if (typeof parsed?.packageName === "string") summary.packageName = parsed.packageName;
    return JSON.stringify(summary);
  } catch {
    return JSON.stringify({ _compactedChars: rawArgs.length });
  }
}

function compactCalls(
  m: ChatMessage,
  shouldCompact: (tc: ToolCall) => boolean,
): ChatMessage {
  if (m.role !== "assistant" || !m.tool_calls?.length) return m;
  let changed = false;
  const tool_calls = m.tool_calls.map((tc) => {
    if (tc.function.arguments.length <= LARGE_ARGS_CHARS || !shouldCompact(tc)) return tc;
    const compacted = compactToolCallArguments(tc.function.arguments);
    if (compacted.length >= tc.function.arguments.length) return tc;
    changed = true;
    return { ...tc, function: { ...tc.function, arguments: compacted } };
  });
  return changed ? { ...m, tool_calls } : m;
}

function computeProtectedTailStart(messages: ChatMessage[]): number {
  let start = Math.max(2, messages.length - PROTECTED_TAIL);
  let assistantTurnsSeen = 0;
  for (let i = messages.length - 1; i >= 2; i--) {
    if (messages[i]!.role === "assistant") {
      assistantTurnsSeen += 1;
      if (assistantTurnsSeen >= PROTECTED_TURNS) {
        start = Math.min(start, i);
        break;
      }
    }
  }
  return start;
}

/**
 * Keeps a tool-loop history under `maxChars` without ever removing a message
 * (so every tool call keeps its tool result). In order, until it fits:
 * 1. arguments of writes that succeeded are compacted everywhere (the file can be re-read);
 *    other large arguments are compacted outside the system/prompt head and the protected tail;
 * 2. older tool outputs are cut to 300 characters;
 * 3. tool outputs in the tail (except the newest assistant turn) and long older
 *    assistant texts are cut as well.
 */
export function compactLoopHistory(messages: ChatMessage[], maxChars: number): ChatMessage[] {
  if (totalChars(messages) <= maxChars) return messages;

  const results = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "tool" && m.tool_call_id) results.set(m.tool_call_id, m.content ?? "");
  }
  const writeSucceeded = (tc: ToolCall) =>
    WRITE_TOOL_NAMES.has(tc.function.name) && /^(?:Wrote|Patched) /.test(results.get(tc.id) ?? "");
  const tailStart = computeProtectedTailStart(messages);
  const inMiddle = (i: number) => i >= 2 && i < tailStart;

  let out = messages.map((m, i) =>
    compactCalls(m, (tc) => writeSucceeded(tc) || (inMiddle(i) && results.has(tc.id))),
  );
  if (totalChars(out) <= maxChars) return out;

  out = out.map((m, i) => {
    if (inMiddle(i) && m.role === "tool" && (m.content?.length ?? 0) > 350) {
      return { ...m, content: `${m.content!.slice(0, 300)}\n... [truncated earlier tool output]` };
    }
    return m;
  });
  if (totalChars(out) <= maxChars) return out;

  let newestAssistantIdx = messages.length - 2;
  for (let i = messages.length - 1; i >= 2; i--) {
    if (messages[i]!.role === "assistant") {
      newestAssistantIdx = i;
      break;
    }
  }
  return out.map((m, i) => {
    if (i < 2 || i >= newestAssistantIdx) return m;
    if (m.role === "tool" && (m.content?.length ?? 0) > 1_200) {
      return { ...m, content: `${m.content!.slice(0, 1_000)}\n... [truncated tool output]` };
    }
    if (m.role === "assistant" && (m.content?.length ?? 0) > 1_500) {
      return { ...m, content: `${m.content!.slice(0, 1_200)}\n... [truncated]` };
    }
    return m;
  });
}

function parsesAsJson(raw: string): boolean {
  try {
    JSON.parse(raw || "{}");
    return true;
  } catch {
    return false;
  }
}

function pathFromArgs(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as { path?: unknown; filename?: unknown; placement?: unknown };
    if (typeof parsed.path === "string") return parsed.path.replace(/^\.\//, "");
    if (typeof parsed.filename === "string") {
      const clean = parsed.filename.replace(/\\/g, "/").split("/").pop();
      if (clean) return parsed.placement === "storage" ? `storage:${clean}` : `public/assets/${clean}`;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export interface ToolLoopParams {
  router: MultiModelRouter;
  telemetry: RunTelemetry;
  role: AgentRole;
  usageKind: UsageKind;
  spanPrefix: string;
  phase: RunPhase;
  parentSpanId?: string;
  state: RunState;
  sandbox: SandboxInstance;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  maxSteps: number;
  maxLoopContextChars: number;
  /** Soft phase deadline: the loop ends (hitBudget) when it passes. */
  deadlineMs: number;
  /** Overall turn deadline: passing it throws. */
  hardDeadlineMs: number;
  /**
   * "require": nudge once, then throw when the loop ends without a file change (coder, first build).
   * "nudge": nudge once, then end the loop (fixer; the caller sees `mutatedFiles: false`).
   * "none": finishing without writes is fine.
   */
  mutation: "require" | "nudge" | "none";
  /** Last step is sent without tools so the model must answer in text (ask turns). */
  forceAnswerOnLastStep?: boolean;
  escalate?: boolean;
  signal?: AbortSignal;
  uiPolicy?: UiGuardPolicy;
  toolContext?: ToolExecutionContext;
  onTool?: (name: string, path?: string) => void;
  onStreamChunk?: StreamCallback;
  /** Optional fast static check run once before `coder` concludes so type/route errors are fixed inside the warm loop. */
  verifyBeforeFinish?: () => Promise<string | null>;
}

export interface ToolLoopResult {
  hitStepCap: boolean;
  hitBudget: boolean;
  mutatedFiles: boolean;
  /** The model's last non-empty assistant text. */
  finalMessage: string;
  /** Paths written/patched/deleted successfully; "package.json" when a package was installed. */
  changedPaths: string[];
  steps: number;
}

const XML_TOOL_CALL_RE = /<tool_call>[\s\S]*?<\/tool_call>|<tool_call>[\s\S]*$/gi;
const XML_TOOL_FORMAT_NOTE =
  "Do not write <tool_call> XML tags in plain text. Either invoke the tool using structured tool_calls or respond directly in prose/Markdown.";

function stripXmlToolTags(text: string | null | undefined): string {
  return (text ?? "").replace(XML_TOOL_CALL_RE, "").trim();
}

/**
 * Runs one bounded model + tool loop. Within a step, consecutive read-only tool
 * calls run in parallel; results are appended in call order. Tool calls whose
 * JSON arguments were cut by `finishReason: "length"` are never executed.
 */
function readKeyFromArgs(rawArgs: string): { path: string; key: string } | null {
  try {
    const parsed = JSON.parse(rawArgs || "{}") as { path?: unknown; startLine?: unknown; endLine?: unknown };
    if (typeof parsed.path !== "string" || !parsed.path.trim()) return null;
    const normPath = parsed.path.trim().replace(/^\.\//, "");
    const start = typeof parsed.startLine === "number" ? parsed.startLine : 0;
    const end = typeof parsed.endLine === "number" ? parsed.endLine : 0;
    return { path: normPath, key: `${normPath}:${start}:${end}` };
  } catch {
    return null;
  }
}

interface LoopSafetyState {
  /** Maps read key (`path:start:end`) to the `tool_call_id` holding its full response in `history`. */
  fullReadMessageIds: Map<string, { path: string; toolCallId: string }>;
  readCount: number;
  allowWriteTools: boolean;
}

export async function runToolLoop(p: ToolLoopParams): Promise<ToolLoopResult> {
  const tools = p.tools ?? CODING_TOOLS;
  const allowWriteTools = tools.some((t) => MUTATING_TOOL_NAMES.has(t.function.name));
  let history = [...p.messages];
  let loggedCount = 0;
  let mutatedFiles = false;
  let nudged = false;
  let xmlNudged = false;
  let lengthNudges = 0;
  let consecutiveReadOnlySteps = 0;
  let preFinishChecked = false;
  let finalMessage = "";
  let hitBudget = false;
  let hitStepCap = false;
  let steps = 0;
  const changedPaths = new Set<string>();
  const safety: LoopSafetyState = {
    fullReadMessageIds: new Map(),
    readCount: 0,
    allowWriteTools,
  };

  const nudgeText =
    p.mutation === "require"
      ? "You have not written or modified any files yet. Use `writeFile` to implement the planned pages and API routes before concluding."
      : "You have not changed any file, so the failure above is still there. Fix it now with `applyPatch`, `writeFile` or `deleteFile` (read the target files first if needed).";

  const cliSessionKey = `${p.state.id}:${p.spanPrefix}:${crypto.randomUUID().slice(0, 8)}`;
  try {
    for (let step = 0; step < p.maxSteps; step++) {
      if (p.signal?.aborted) throw new Error("Run cancelled by user.");
      if (Date.now() > p.hardDeadlineMs) {
        throw new Error("Wall-time budget exceeded for this turn.");
      }
      if (Date.now() > p.deadlineMs) {
        hitBudget = true;
        break;
      }
      steps = step + 1;

      history = compactLoopHistory(history, p.maxLoopContextChars);
      // Drop cached read entries whose history tool message was truncated by compaction.
      if (safety.fullReadMessageIds.size > 0) {
        const intactIds = new Set<string>();
        for (const m of history) {
          if (
            m.role === "tool" &&
            m.tool_call_id &&
            m.content &&
            !m.content.includes("... [truncated earlier tool output]") &&
            !m.content.includes("... [truncated tool output]")
          ) {
            intactIds.add(m.tool_call_id);
          }
        }
        for (const [key, entry] of safety.fullReadMessageIds) {
          if (!intactIds.has(entry.toolCallId)) {
            safety.fullReadMessageIds.delete(key);
          }
        }
      }
      const lastStep = step === p.maxSteps - 1;
      const offerTools = !(p.forceAnswerOnLastStep && lastStep);
      const newMessages = history.slice(loggedCount);
      const messageOffset = loggedCount;
      loggedCount = history.length;

      const llmStartMs = Date.now();
      let res: RouterCompletionResult;
      try {
        await p.telemetry.assertCreditCap(p.state);
        res = await p.router.chatCompletion({
          role: p.role,
          messages: history,
          ...(offerTools ? { tools } : {}),
          signal: p.signal,
          deadlineMs: p.deadlineMs,
          sessionKey: cliSessionKey,
          ...(p.escalate ? { escalate: true } : {}),
          ...p.telemetry.streamHandlers(p.state, p.phase, p.role, p.onStreamChunk),
        });
      } catch (err) {
      const failedAttempts = (err as { routerAttempts?: RouterAttemptRecord[] }).routerAttempts;
      p.telemetry.recordSpan(p.state, {
        parentSpanId: p.parentSpanId,
        kind: "LLM_CALL",
        name: `${p.spanPrefix}:step-${step + 1}`,
        phase: p.phase,
        status: "ERROR",
        durationMs: Date.now() - llmStartMs,
        startedAtMs: llmStartMs,
        error: err instanceof Error ? err.message : String(err),
        attributes: p.telemetry.buildLlmSpanAttributes({
          runId: p.state.id,
          role: p.role,
          messages: newMessages,
          messageOffset,
          attempts: failedAttempts,
        }),
      });
      // The router stops at the phase deadline; that ends the phase, not the turn.
      if (!p.signal?.aborted && Date.now() >= p.deadlineMs - 250 && Date.now() <= p.hardDeadlineMs) {
        hitBudget = true;
        break;
      }
      throw err;
    }

    const credits = p.telemetry.trackCredits(p.state, {
      kind: p.usageKind,
      provider: res.provider,
      model: res.model,
      promptTokens: res.usage?.promptTokens ?? 0,
      completionTokens: res.usage?.completionTokens ?? 0,
      totalTokens: res.usage?.totalTokens ?? 0,
      cacheReadTokens: res.usage?.cacheReadTokens,
      usageEstimated: res.usageEstimated,
    });
    p.telemetry.recordSpan(p.state, {
      parentSpanId: p.parentSpanId,
      kind: "LLM_CALL",
      name: `${p.spanPrefix}:step-${step + 1}`,
      phase: p.phase,
      provider: res.provider,
      model: res.model,
      promptTokens: res.usage?.promptTokens ?? 0,
      completionTokens: res.usage?.completionTokens ?? 0,
      totalTokens: res.usage?.totalTokens ?? 0,
      credits,
      durationMs: Date.now() - llmStartMs,
      startedAtMs: llmStartMs,
      attributes: p.telemetry.buildLlmSpanAttributes({
        runId: p.state.id,
        role: p.role,
        messages: newMessages,
        messageOffset,
        responseText: res.message.content,
        toolCalls: res.message.tool_calls,
        ttftMs: res.ttftMs,
        attempts: res.attempts,
        finishReason: res.finishReason,
        usageEstimated: res.usageEstimated,
      }),
    });

    const assistant: ChatMessage = {
      role: "assistant",
      content: res.message.content ?? null,
      ...(res.message.tool_calls?.length ? { tool_calls: res.message.tool_calls } : {}),
    };
    history.push(assistant);
    const cleanedText = stripXmlToolTags(assistant.content);
    if (cleanedText) finalMessage = cleanedText;

    const cutOff = res.finishReason === "length";
    const calls = offerTools ? assistant.tool_calls : undefined;
    const emittedXmlToolCall =
      (!calls || calls.length === 0) && /<tool_call>/i.test(assistant.content ?? "");
    if (!calls || calls.length === 0) {
      if (emittedXmlToolCall && !xmlNudged && !lastStep) {
        xmlNudged = true;
        history.push({ role: "user", content: XML_TOOL_FORMAT_NOTE });
        continue;
      }
      if (cutOff && lengthNudges < MAX_LENGTH_NUDGES && !lastStep) {
        lengthNudges++;
        history.push({ role: "user", content: TRUNCATED_OUTPUT_NOTE });
        continue;
      }
      if (p.mutation !== "none" && !mutatedFiles && !nudged && !lastStep) {
        nudged = true;
        history.push({ role: "user", content: nudgeText });
        continue;
      }
      if (p.mutation === "require" && !mutatedFiles) {
        throw new Error("Coder agent finished without creating or modifying any files.");
      }
      if (p.verifyBeforeFinish && mutatedFiles && !preFinishChecked && !lastStep) {
        preFinishChecked = true;
        const errSummary = await p.verifyBeforeFinish().catch(() => null);
        if (errSummary) {
          history.push({
            role: "user",
            content: `Before concluding, fix these fast static/type errors found in the workspace:\n${errSummary}`,
          });
          continue;
        }
      }
      return { hitStepCap: false, hitBudget: false, mutatedFiles, finalMessage, changedPaths: [...changedPaths], steps };
    }

    let stepMutated = false;
    await executeStepCalls(p, calls, cutOff, history, changedPaths, safety, () => {
      mutatedFiles = true;
      stepMutated = true;
    });
    if (cutOff) lengthNudges++;

    if (allowWriteTools) {
      if (stepMutated) {
        consecutiveReadOnlySteps = 0;
      } else {
        consecutiveReadOnlySteps += 1;
        if (consecutiveReadOnlySteps === READ_ONLY_NUDGE_AT && !lastStep) {
          history.push({
            role: "user",
            content:
              "Stop inspecting files — you have already spent 3 consecutive steps reading without editing anything. Start applying your changes now with `writeFile` or `applyPatch` (or finish with a summary if no edits are needed).",
          });
        } else if (consecutiveReadOnlySteps >= MAX_CONSECUTIVE_READ_STEPS) {
          hitStepCap = true;
          break;
        }
      }
    }

    if (lastStep) hitStepCap = true;
  }

  if (p.mutation === "require" && !mutatedFiles) {
    throw new Error(
      hitBudget
        ? "Coder agent ran out of its time budget without creating any files."
        : "Coder agent hit tool call cap without creating any files.",
    );
  }
  return { hitStepCap, hitBudget, mutatedFiles, finalMessage, changedPaths: [...changedPaths], steps };
  } finally {
    closeGeminiCliSession(cliSessionKey);
  }
}

async function executeStepCalls(
  p: ToolLoopParams,
  calls: ToolCall[],
  cutOff: boolean,
  history: ChatMessage[],
  changedPaths: Set<string>,
  safety: LoopSafetyState,
  markMutated: () => void,
): Promise<void> {
  const runOne = async (call: ToolCall): Promise<string> => {
    const name = call.function.name;
    const rawArgs = call.function.arguments ?? "";
    if (cutOff && !parsesAsJson(rawArgs)) {
      return `Error: the arguments of this ${name} call were cut off at the output token limit, so it was NOT executed. ${TRUNCATED_OUTPUT_NOTE}`;
    }
    if (name === "readFile" && safety.allowWriteTools) {
      const readInfo = readKeyFromArgs(rawArgs);
      if (readInfo && safety.fullReadMessageIds.has(readInfo.key)) {
        return `Note: "${readInfo.path}" is unchanged and already in your context from earlier in this turn. Use what you already read and proceed with \`writeFile\` or \`applyPatch\`.`;
      }
      if (safety.readCount >= MAX_READS_PER_LOOP) {
        return `Error: read-file safety limit reached (${MAX_READS_PER_LOOP} reads in this phase). Proceed immediately with \`writeFile\` or \`applyPatch\` using the context already gathered.`;
      }
      safety.readCount += 1;
    }
    const toolTargetPath = pathFromArgs(rawArgs);
    p.onTool?.(name, toolTargetPath);
    const startMs = Date.now();
    const output = await executeCodingTool(p.sandbox, name, rawArgs, p.signal, p.uiPolicy, p.toolContext);
    const failed = /^error:/i.test(output);
    if (!failed) {
      if (name === "readFile" && safety.allowWriteTools) {
        const readInfo = readKeyFromArgs(rawArgs);
        if (readInfo) {
          safety.fullReadMessageIds.set(readInfo.key, { path: readInfo.path, toolCallId: call.id });
        }
      }
      if (MUTATING_TOOL_NAMES.has(name)) {
        markMutated();
        if (name === "generateImage") {
          changedPaths.add("public/assets/image.json");
          try {
            const parsedOut = JSON.parse(output) as { placement?: string; url?: string };
            if (parsedOut.placement === "static" && typeof parsedOut.url === "string" && parsedOut.url.startsWith("/assets/")) {
              changedPaths.add(`public${parsedOut.url}`);
            }
          } catch {
            // ignore non-JSON fallback
          }
        } else {
          const path = pathFromArgs(rawArgs);
          if (path) {
            changedPaths.add(path);
            for (const [k, v] of safety.fullReadMessageIds) {
              if (v.path === path) safety.fullReadMessageIds.delete(k);
            }
          }
        }
      } else if (name === "installPackage") {
        changedPaths.add("package.json");
      }
    }
    const boundedArgs = truncateBoundedText(rawArgs, 24_000);
    const boundedOut = truncateBoundedText(output, 16_000);
    p.telemetry.recordSpan(p.state, {
      parentSpanId: p.parentSpanId,
      kind: "TOOL_CALL",
      name,
      phase: p.phase,
      status: failed ? "ERROR" : "OK",
      durationMs: Date.now() - startMs,
      startedAtMs: startMs,
      error: failed ? output.slice(0, 300) : undefined,
      attributes: {
        toolArgs: boundedArgs.text,
        argsTruncated: boundedArgs.truncated,
        toolOutput: boundedOut.text,
        outputTruncated: boundedOut.truncated,
      },
    });
    return output;
  };

  let i = 0;
  while (i < calls.length) {
    if (p.signal?.aborted) throw new Error("Run cancelled by user.");
    if (Date.now() > p.hardDeadlineMs) throw new Error("Wall-time budget exceeded for this turn.");
    const call = calls[i]!;
    if (READ_ONLY_TOOL_NAMES.has(call.function.name)) {
      let j = i;
      while (j < calls.length && READ_ONLY_TOOL_NAMES.has(calls[j]!.function.name)) j++;
      const batch = calls.slice(i, j);
      const outputs = await Promise.all(batch.map((c) => runOne(c)));
      batch.forEach((c, k) => history.push({ role: "tool", tool_call_id: c.id, content: outputs[k]! }));
      i = j;
      continue;
    }
    if (MUTATING_TOOL_NAMES.has(call.function.name)) {
      const seenPaths = new Set<string>();
      let j = i;
      while (j < calls.length && MUTATING_TOOL_NAMES.has(calls[j]!.function.name)) {
        const targetPath = pathFromArgs(calls[j]!.function.arguments ?? "");
        if (!targetPath || seenPaths.has(targetPath)) break;
        seenPaths.add(targetPath);
        j++;
      }
      if (j - i > 1) {
        const batch = calls.slice(i, j);
        const outputs = await Promise.all(batch.map((c) => runOne(c)));
        batch.forEach((c, k) => history.push({ role: "tool", tool_call_id: c.id, content: outputs[k]! }));
        i = j;
        continue;
      }
    }
    const output = await runOne(call);
    history.push({ role: "tool", tool_call_id: call.id, content: output });
    i++;
  }
}
