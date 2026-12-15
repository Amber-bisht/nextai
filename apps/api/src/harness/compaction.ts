import { z } from "zod";
import { redactConnectionSecrets, redactTelemetryText } from "./guardrails";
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
  /** Raw, de-duplicated error lines (head + tail), secrets redacted, <= ~4000 chars in total. */
  errorLines: string[];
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

export interface TscError {
  file: string;
  line: number;
  col: number;
  code: string;
  message: string;
}

const TriageSchema = z.object({
  rootCauseSummary: z.string(),
  targetFiles: z.array(z.string()).max(6),
  minimalFixHint: z.string(),
});

const MAX_TARGET_FILES = 8;
const ERROR_LINES_MAX_CHARS = 4_000;
const ERROR_LINE_MAX_CHARS = 400;
const TRIAGE_LOG_MAX_CHARS = 6_000;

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
    .replace(/\(\d+,\d+\)/g, "")
    .slice(0, 1500);
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(normalized);
  return hasher.digest("hex").slice(0, 12);
}

function extractTargetFiles(logs: string): string[] {
  const matches = logs.match(/src\/[A-Za-z0-9_./-]+\.(?:ts|tsx|css|js|jsx)/g) ?? [];
  return Array.from(new Set(matches)).slice(0, 6);
}

// `src/a.ts(3,5): error TS2322: msg` (--pretty false) and `src/a.ts:3:5 - error TS2322: msg` (pretty).
const TSC_LINE_RE =
  /^(.+?)(?:\((\d+),(\d+)\)|:(\d+):(\d+))\s*(?::|-)\s*error\s+(TS\d+)\s*:\s*(.*)$/;

/**
 * Parses `tsc` diagnostics (either output style) into file/line/col/code/message.
 * Indented continuation lines are appended to the previous error's message.
 */
export function parseTscErrors(logs: string): TscError[] {
  const errors: TscError[] = [];
  let current: TscError | null = null;
  for (const rawLine of logs.split(/\r?\n/)) {
    const line = rawLine.replace(/\x1b\[[0-9;]*m/g, "");
    const m = TSC_LINE_RE.exec(line.trim());
    if (m) {
      current = {
        file: m[1]!.trim().replace(/^\.\//, ""),
        line: Number(m[2] ?? m[4]),
        col: Number(m[3] ?? m[5]),
        code: m[6]!,
        message: m[7]!.trim(),
      };
      errors.push(current);
      continue;
    }
    if (current && /^\s+\S/.test(line) && !/^\s*\d+\s/.test(line) && !/^\s*~+\s*$/.test(line)) {
      current.message = `${current.message} ${line.trim()}`.slice(0, 600);
      continue;
    }
    current = null;
  }
  return errors;
}

function headTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor((maxChars - 60) / 2);
  const omitted = text.length - half * 2;
  return `${text.slice(0, half)}\n...[${omitted} chars omitted]...\n${text.slice(-half)}`;
}

/**
 * Raw error lines for the fixer: redacted, de-duplicated, each line capped,
 * keeping the head and the tail of the log within ~4000 characters.
 */
export function buildErrorLines(logs: string, maxChars = ERROR_LINES_MAX_CHARS): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const raw of redactTelemetryText(logs).split(/\r?\n/)) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+$/, "");
    if (!line.trim()) continue;
    const key = line.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(line.length > ERROR_LINE_MAX_CHARS ? `${line.slice(0, ERROR_LINE_MAX_CHARS)}...` : line);
  }

  const total = lines.reduce((n, l) => n + l.length + 1, 0);
  if (total <= maxChars) return lines;

  const headBudget = Math.floor(maxChars * 0.6);
  const tailBudget = maxChars - headBudget - 40;
  const head: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > headBudget) break;
    head.push(line);
    used += line.length + 1;
  }
  const tail: string[] = [];
  used = 0;
  for (let i = lines.length - 1; i >= head.length; i--) {
    const line = lines[i]!;
    if (used + line.length + 1 > tailBudget) break;
    tail.unshift(line);
    used += line.length + 1;
  }
  const omitted = lines.length - head.length - tail.length;
  return omitted > 0 ? [...head, `... (${omitted} more lines) ...`, ...tail] : [...head, ...tail];
}

function uniqueFiles(files: Array<string | undefined>): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (f && !out.includes(f)) out.push(f);
    if (out.length >= MAX_TARGET_FILES) break;
  }
  return out;
}

const TSC_CODE_HINTS: Record<string, string> = {
  TS2307: "A module import cannot be resolved: fix the import path or use a package that is installed.",
  TS2305: "An imported name is not exported by that module: check the exact export name (e.g. lucide-react icon names).",
  TS2724: "An imported name is not exported by that module: use the suggested name.",
  TS2339: "A property does not exist on the type: check the model/field names against the Prisma schema and types.",
  TS2322: "A value does not match the expected type: align the value or the declared type.",
  TS2345: "An argument does not match the parameter type: align the call with the function signature.",
  TS7006: "A parameter implicitly has an 'any' type: add an explicit type.",
  TS2304: "A name is not defined: import or declare it.",
};

function compactFromTsc(errors: TscError[]): Pick<CompactedAttempt, "rootCauseSummary" | "targetFiles" | "minimalFixHint"> {
  const files = uniqueFiles(errors.map((e) => e.file));
  const first = errors
    .slice(0, 3)
    .map((e) => `${e.file}:${e.line}:${e.col} ${e.code} ${e.message}`)
    .join("; ");
  const fileCount = new Set(errors.map((e) => e.file)).size;
  const codeHints = Array.from(new Set(errors.map((e) => e.code)))
    .map((code) => TSC_CODE_HINTS[code])
    .filter((h): h is string => Boolean(h))
    .slice(0, 3);
  const portalClassHint = errors.some(
    (e) => /PortalProps/i.test(e.message) && /className/i.test(e.message),
  )
    ? "Radix Portal components (e.g. DialogPrimitive.Portal / DialogPortal) do NOT accept a `className` prop — remove `className` from `<DialogPortal>` / `<DialogPrimitive.Portal>` and put positioning classes on `<DialogOverlay>` or `<DialogContent>` instead."
    : undefined;
  return {
    rootCauseSummary: redactConnectionSecrets(
      `TypeScript reported ${errors.length} error(s) in ${fileCount} file(s). First: ${first}`,
    ),
    targetFiles: files,
    minimalFixHint: [
      "Read each target file around the listed lines and fix every listed type error in one pass; do not rewrite unrelated code.",
      ...(portalClassHint ? [portalClassHint] : []),
      ...codeHints,
    ].join(" "),
  };
}

function compactFromGuard(
  result: VerificationResult,
  safeLogs: string,
): Pick<CompactedAttempt, "rootCauseSummary" | "targetFiles" | "minimalFixHint"> {
  const violations = result.violations ?? [];
  const rules = Array.from(new Set(violations.map((v) => v.rule)));
  const first = violations
    .slice(0, 4)
    .map((v) => `[${v.rule}] ${v.file}: ${v.message}`)
    .join("; ");
  return {
    rootCauseSummary: redactConnectionSecrets(
      violations.length > 0
        ? `Gate 0.5 found ${violations.length} guard violation(s) (${rules.join(", ")}). ${first}`
        : safeLogs.split("\n").slice(0, 6).join("\n"),
    ),
    targetFiles:
      violations.length > 0 ? uniqueFiles(violations.map((v) => v.file)) : extractTargetFiles(safeLogs),
    minimalFixHint:
      "Fix every listed violation in the named files (move, rename or edit the offending code); each line names the rule and the file.",
  };
}

function compactFromPrisma(
  safeLogs: string,
): Pick<CompactedAttempt, "rootCauseSummary" | "targetFiles" | "minimalFixHint"> {
  const errorLines = safeLogs
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^error\b|P10\d\d|Validation Error/i.test(l));
  const summary =
    errorLines.slice(0, 3).join(" | ") ||
    safeLogs.split(/\r?\n/).slice(0, 6).join(" ");
  const hasBlockSyntaxHint =
    /P1012|within a (?:datasource|generator)|Argument .* is missing/i.test(safeLogs);
  return {
    rootCauseSummary: redactConnectionSecrets(`Prisma schema check failed: ${summary.slice(0, 450)}`),
    targetFiles: ["prisma/schema.prisma"],
    minimalFixHint: [
      "Read prisma/schema.prisma first.",
      hasBlockSyntaxHint
        ? "Prisma 7 rejects single-line generator/datasource blocks (P1012): put every property (provider, output) and closing '}' on its own line."
        : "Fix the reported schema syntax or relation error in prisma/schema.prisma.",
      "NEVER put `url = env(...)` inside `datasource db` in schema.prisma — Prisma 7 configures the database URL in `prisma.config.ts`.",
    ].join(" "),
  };
}

/**
 * Turns a failed verification into a compact record for the fixer.
 * Gate 0.5 failures, Prisma schema errors, parsed `tsc` errors and infrastructure failures are
 * compacted locally (no model call, no `usage`); anything else is triaged by
 * the `triage` model from the head and tail of the log.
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
  const errorLines = buildErrorLines(result.logs);
  const base = { attempt, failedGate, errorCount, errorHash, errorLines };

  if (result.infraError) {
    return {
      compacted: {
        ...base,
        rootCauseSummary: `Infrastructure failure during ${failedGate}${result.timedOut ? " (timed out)" : ""}; not a code error.`,
        targetFiles: [],
        minimalFixHint: "Retry the gate; do not edit code for this failure.",
      },
    };
  }

  if (failedGate === "GATE_0_GUARD") {
    return { compacted: { ...base, ...compactFromGuard(result, safeLogs) } };
  }

  const isPrismaFailure =
    Boolean(result.failures?.some((f) => f.kind === "prisma")) ||
    /prisma validate failed:|prisma generate failed:|Prisma schema validation/i.test(safeLogs);
  if (failedGate === "GATE_1_STATIC" && isPrismaFailure) {
    return { compacted: { ...base, ...compactFromPrisma(safeLogs) } };
  }

  const tscErrors = parseTscErrors(safeLogs);
  if (tscErrors.length > 0) {
    return {
      compacted: { ...base, errorCount: Math.max(errorCount, tscErrors.length), ...compactFromTsc(tscErrors) },
    };
  }

  const triageMessages: ChatMessage[] = [
    {
      role: "system",
      content:
        "You are a build-log triage assistant. Compress the error log into concise JSON with keys: rootCauseSummary (max 3 sentences), targetFiles (array of relative paths), minimalFixHint (concrete diagnostic guidance—tell the fixer which files/lines to inspect before editing).",
    },
    {
      role: "user",
      content: `Failed Gate: ${failedGate}\n\nLogs:\n${headTail(safeLogs, TRIAGE_LOG_MAX_CHARS)}`,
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
        ...base,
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
        ...base,
        rootCauseSummary: safeLogs.split("\n").slice(0, 12).join("\n"),
        targetFiles: uniqueFiles([...fallbackFiles, ...(result.failures ?? []).map((f) => f.file)]),
        minimalFixHint: "Inspect the target files above and fix the reported type/build/runtime error.",
      },
    };
  }
}
