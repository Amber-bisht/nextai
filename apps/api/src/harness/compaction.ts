import { z } from "zod";
import { redactConnectionSecrets } from "./guardrails";
import type { ChatMessage, MultiModelRouter, ProviderId, RouterAttemptRecord } from "./router";
import type { VerificationResult } from "./verifier";

export interface CompactedAttempt {
  attempt: number;
  failedGate: NonNullable<VerificationResult["failedGate"]>;
  errorCount: number;
  errorHash: string;
  rootCauseSummary: string;
  targetFiles: string[];
  minimalFixHint: string;
}

export interface CompactionOutput {
  compacted: CompactedAttempt;
  usage?: {
    provider: ProviderId;
    model: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  telemetry?: {
    messages: ChatMessage[];
    responseText: string;
    ttftMs?: number;
    attempts?: RouterAttemptRecord[];
  };
}

const TriageSchema = z.object({
  rootCauseSummary: z.string(),
  targetFiles: z.array(z.string()).max(6),
  minimalFixHint: z.string(),
});

export function countErrors(logs: string): number {
  const matches = logs.match(
    /(?:error TS\d+|Error:|TypeError:|ReferenceError:|SyntaxError:|Module not found|Build error occurred|Failed to compile|\[no-[a-z-]+\]|(?:returned|:) HTTP (?:4\d\d|5\d\d)|scripts-dead detected|Console\/Hydration error|Blank screen detected)/gi,
  );
  return Math.max(1, matches?.length ?? 1);
}

function hashLogs(logs: string): string {
  const normalized = logs
    .replace(/\d+ms/g, "")
    .replace(/:\d+:\d+/g, "")
    .slice(0, 1500);
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(normalized);
  return hasher.digest("hex").slice(0, 12);
}

function extractTargetFiles(logs: string): string[] {
  const matches = logs.match(/src\/[A-Za-z0-9_./-]+\.(?:ts|tsx|css|js|jsx)/g) ?? [];
  return Array.from(new Set(matches)).slice(0, 6);
}

/**
 * Compresses noisy compiler/runtime logs into a <=15-line structured summary
 * via Groq (`triage` role), returning token usage for credit metering.
 */
export async function compactVerificationError(
  router: MultiModelRouter,
  attempt: number,
  result: VerificationResult,
  signal?: AbortSignal,
): Promise<CompactionOutput> {
  const safeLogs = redactConnectionSecrets(result.logs);
  const failedGate = result.failedGate ?? "GATE_1_STATIC";
  const errorCount = countErrors(safeLogs);
  const errorHash = hashLogs(safeLogs);
  const fallbackFiles = extractTargetFiles(safeLogs);

  const triageMessages: ChatMessage[] = [
    {
      role: "system",
      content:
        "You are a build-log triage assistant. Compress the error log into concise JSON with keys: rootCauseSummary (max 3 sentences), targetFiles (array of relative paths), minimalFixHint (concrete diagnostic guidance—tell the fixer which files/lines to inspect before editing).",
    },
    {
      role: "user",
      content: `Failed Gate: ${failedGate}\n\nLogs:\n${safeLogs.slice(0, 6000)}`,
    },
  ];

  try {
    const triaged = await router.generateJSON({
      role: "triage",
      schema: TriageSchema,
      signal,
      messages: triageMessages,
    });

    return {
      compacted: {
        attempt,
        failedGate,
        errorCount,
        errorHash,
        rootCauseSummary: redactConnectionSecrets(triaged.data.rootCauseSummary),
        targetFiles:
          triaged.data.targetFiles.length > 0 ? triaged.data.targetFiles : fallbackFiles,
        minimalFixHint: redactConnectionSecrets(triaged.data.minimalFixHint),
      },
      usage: {
        provider: triaged.provider,
        model: triaged.model,
        promptTokens: triaged.promptTokens ?? 0,
        completionTokens: triaged.completionTokens ?? 0,
        totalTokens: triaged.totalTokens,
      },
      telemetry: {
        messages: triaged.finalMessages ?? triageMessages,
        responseText: triaged.rawText ?? JSON.stringify(triaged.data, null, 2),
        ttftMs: triaged.ttftMs,
        attempts: triaged.attempts,
      },
    };
  } catch {
    return {
      compacted: {
        attempt,
        failedGate,
        errorCount,
        errorHash,
        rootCauseSummary: safeLogs.split("\n").slice(0, 12).join("\n"),
        targetFiles: fallbackFiles,
        minimalFixHint: "Inspect the target files above and fix the reported type/build/runtime error.",
      },
    };
  }
}
