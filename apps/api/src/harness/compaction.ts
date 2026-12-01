import { z } from "zod";
import { redactConnectionSecrets } from "./guardrails";
import type { MultiModelRouter } from "./router";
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

const TriageSchema = z.object({
  rootCauseSummary: z.string(),
  targetFiles: z.array(z.string()).max(6),
  minimalFixHint: z.string(),
});

function countErrors(logs: string): number {
  const matches = logs.match(/\b(error TS\d+|Error:|TypeError:|ReferenceError:|\[no-[a-z-]+\])/g);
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
 * via Groq (`triage` role), with a deterministic fallback if no LLM key is set.
 */
export async function compactVerificationError(
  router: MultiModelRouter,
  attempt: number,
  result: VerificationResult,
): Promise<CompactedAttempt> {
  const safeLogs = redactConnectionSecrets(result.logs);
  const failedGate = result.failedGate ?? "GATE_1_STATIC";
  const errorCount = countErrors(safeLogs);
  const errorHash = hashLogs(safeLogs);
  const fallbackFiles = extractTargetFiles(safeLogs);

  try {
    const triaged = await router.generateJSON({
      role: "triage",
      schema: TriageSchema,
      messages: [
        {
          role: "system",
          content:
            "You are a build-log triage assistant. Compress the error log into concise JSON with keys: rootCauseSummary (max 3 sentences), targetFiles (array of relative paths), minimalFixHint (concrete 1-2 sentence fix).",
        },
        {
          role: "user",
          content: `Failed Gate: ${failedGate}\n\nLogs:\n${safeLogs.slice(0, 6000)}`,
        },
      ],
    });

    return {
      attempt,
      failedGate,
      errorCount,
      errorHash,
      rootCauseSummary: redactConnectionSecrets(triaged.data.rootCauseSummary),
      targetFiles:
        triaged.data.targetFiles.length > 0 ? triaged.data.targetFiles : fallbackFiles,
      minimalFixHint: redactConnectionSecrets(triaged.data.minimalFixHint),
    };
  } catch {
    return {
      attempt,
      failedGate,
      errorCount,
      errorHash,
      rootCauseSummary: safeLogs.split("\n").slice(0, 12).join("\n"),
      targetFiles: fallbackFiles,
      minimalFixHint: "Inspect the target files above and fix the reported type/build/runtime error.",
    };
  }
}
