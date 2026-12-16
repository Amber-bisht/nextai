import type { SandboxInstance } from "../infra/sandbox";
import { readSandboxFiles, toModelFileList } from "./codebase-context";
import { compactVerificationError, type CompactedAttempt } from "./compaction";
import { redactConnectionSecrets, type UiGuardPolicy } from "./guardrails";
import {
  buildFixerSystemPrompt,
  buildFixerUserPrompt,
  type RepairAttemptRecord,
} from "./prompts";
import type { MultiModelRouter } from "./router";
import type { AppSpec, HarnessConfig, RunPhase, RunState } from "./run-types";
import type { RunTelemetry, StreamCallback } from "./telemetry";
import { runToolLoop } from "./tool-loop";
import type { ToolExecutionContext } from "./tools";
import { verifySandbox, type VerificationResult } from "./verifier";

/** The repair budget ran out; the workspace was left at `bestCheckpoint`. */
export class RepairExhaustedError extends Error {
  constructor(
    message: string,
    readonly bestCheckpoint?: string,
  ) {
    super(message);
    this.name = "RepairExhaustedError";
  }
}

/** The gates failed twice for reasons outside the code (timeouts, sandbox errors). */
export class GateInfrastructureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateInfrastructureError";
  }
}

export interface RepairLoopParams {
  router: MultiModelRouter;
  telemetry: RunTelemetry;
  config: HarnessConfig;
  state: RunState;
  sandbox: SandboxInstance;
  appSpec: AppSpec;
  agentsMd: string;
  envManifest: string;
  designSummary: string;
  emit: (phase: RunPhase, msg: string) => void;
  checkBudget: () => void;
  hardDeadlineMs: number;
  /** Evaluated before every gate run when a function. */
  allowDestructiveSql?: boolean | (() => Promise<boolean>);
  signal?: AbortSignal;
  uiPolicy?: UiGuardPolicy;
  toolContext?: ToolExecutionContext;
  onStreamChunk?: StreamCallback;
  /** Evaluated before every gate run; true = Gate 0.5 + Gate 1 only. */
  skipRuntime?: () => boolean;
  /** Paths the fixer changed in one attempt. */
  onFilesChanged?: (paths: string[]) => void;
  /** Called with a checkpoint that improved on the best one so far (H3 snapshots). */
  onImprovement?: (checkpoint: string) => Promise<void>;
}

export interface RepairLoopResult {
  gateRuns: number;
  repairAttempts: number;
}

interface CheckpointResult {
  checkpoint: string;
  verification: VerificationResult;
  compacted: CompactedAttempt;
  rank: number;
  errorCount: number;
}

/**
 * Numeric progress score across gates and sequential GATE_1_STATIC sub-stages.
 * Advancing from Prisma validation (10) -> TypeScript check (11) -> Next build (12) -> Runtime (20)
 * is strictly progress even if downstream `tsc` finds more errors than the 1 Prisma failure.
 */
export function gateRank(verification: Pick<VerificationResult, "failedGate" | "failures">): number {
  const gate = verification.failedGate;
  if (gate === "GATE_2_RUNTIME") return 20;
  if (gate === "GATE_1_STATIC") {
    const kinds = new Set((verification.failures ?? []).map((f) => f.kind));
    if (kinds.has("prisma")) return 10;
    if (kinds.has("tsc")) return 11;
    if (kinds.has("build")) return 12;
    return 10;
  }
  return 0;
}

function firstLine(text: string): string {
  return text.split("\n").find((l) => l.trim())?.slice(0, 300) ?? "";
}

const MAX_TARGET_FILES = 6;

function isReadableTarget(path: string): boolean {
  return !/(^|\/)\.env/.test(path) && !path.startsWith("node_modules/") && !path.startsWith(".git/");
}

/**
 * Gate check + bounded repair loop.
 * - Each checkpoint keeps its own compacted failure; after a regression rollback the
 *   fixer gets the failure that belongs to the restored code (H2).
 * - An `infraError` gate result is retried once without a model call and without using
 *   a repair attempt; a second infra error fails the turn as an infrastructure error (H7).
 * - A fixer attempt that changes nothing is nudged once, then ends without re-running the gates (H10).
 * - From the second attempt the fixer is escalated to the coder chain (M7).
 * - The last entry of `state.checkpoints` always matches the workspace HEAD.
 */
export async function runVerifyAndRepairLoop(p: RepairLoopParams): Promise<RepairLoopResult> {
  const { sandbox, state, emit } = p;
  const history: RepairAttemptRecord[] = [];
  let gateRuns = 0;
  let repairAttempts = 0;
  let best: CheckpointResult | undefined;
  let currentCheckpoint = state.checkpoints[state.checkpoints.length - 1] ?? "";

  const runGateOnce = async (label: string, gateOpts?: { staticOnly?: boolean }): Promise<VerificationResult> => {
    p.checkBudget();
    const skipRuntime = p.skipRuntime?.() ?? false;
    const staticOnly = Boolean(gateOpts?.staticOnly);
    emit(
      "GATE_CHECK",
      staticOnly
        ? `Running fast static check (Gate 0.5 + tsc, ${label})...`
        : `Running Gate 0.5 + Gate 1${skipRuntime ? "" : " + Gate 2"} (${label})...`,
    );
    const startMs = Date.now();
    const allowDestructiveSql =
      typeof p.allowDestructiveSql === "function"
        ? await p.allowDestructiveSql().catch(() => false)
        : (p.allowDestructiveSql ?? state.confirmDestructive);
    const res = await verifySandbox(sandbox, p.appSpec.routes, {
      allowDestructiveSql,
      apiRoutes: p.appSpec.apiRoutes,
      signal: p.signal,
      uiPolicy: p.uiPolicy,
      ...(skipRuntime ? { skipRuntime: true } : {}),
      ...(staticOnly ? { staticOnly: true } : {}),
    });
    gateRuns++;
    const credits = res.usedPlaywright
      ? p.telemetry.trackCredits(state, { kind: "PLAYWRIGHT_RUN" })
      : 0;
    p.telemetry.recordSpan(state, {
      kind: "GATE",
      name: `gate:attempt-${gateRuns}`,
      phase: "GATE_CHECK",
      status: res.passed ? "OK" : "ERROR",
      credits,
      durationMs: res.durationMs,
      startedAtMs: startMs,
      error: res.passed ? undefined : res.logs.slice(0, 400),
      attributes: {
        attempt: gateRuns,
        failedGate: res.failedGate,
        usedPlaywright: Boolean(res.usedPlaywright),
        ...(res.infraError ? { infraError: true } : {}),
        ...(skipRuntime ? { skipRuntime: true } : {}),
        ...(staticOnly ? { staticOnly: true } : {}),
        failureCount: res.failures?.length ?? 0,
      },
    });
    return res;
  };

  const runGate = async (label: string, gateOpts?: { staticOnly?: boolean }): Promise<VerificationResult> => {
    let res = await runGateOnce(label, gateOpts);
    if (res.passed || !res.infraError) return res;
    emit(
      "GATE_CHECK",
      `Infrastructure error during ${res.failedGate ?? "the gates"} (not a code error): ${firstLine(res.logs)}. Retrying the gate once.`,
    );
    if (p.signal?.aborted) throw new Error("Run cancelled by user.");
    res = await runGateOnce(`${label}, infra retry`, gateOpts);
    if (!res.passed && res.infraError) {
      throw new GateInfrastructureError(
        `Infrastructure error during ${res.failedGate ?? "the gates"}, not a code error (failed twice): ${redactConnectionSecrets(firstLine(res.logs))}`,
      );
    }
    return res;
  };

  const compact = async (verification: VerificationResult, attempt: number): Promise<CompactedAttempt> => {
    emit("REPAIR", `Compacting ${verification.failedGate} failure...`);
    const startMs = Date.now();
    const out = await compactVerificationError(p.router, attempt, verification, p.signal);
    p.telemetry.recordExternalLlmCall(state, {
      name: "repair:triage",
      phase: "REPAIR",
      kind: "LLM_TRIAGE",
      role: "triage",
      startedAtMs: startMs,
      usage: out.usage,
      telemetry: out.telemetry,
    });
    return out.compacted;
  };

  const rollbackTo = async (checkpoint: string, reason: string, extra: Record<string, unknown>) => {
    emit("REPAIR", `${reason} Rolling back to ${checkpoint.slice(0, 7)}...`);
    const rbStart = Date.now();
    await sandbox.gitRollback(checkpoint);
    state.checkpoints.push(checkpoint);
    currentCheckpoint = checkpoint;
    p.telemetry.recordSpan(state, {
      kind: "ROLLBACK",
      name: `rollback:${checkpoint.slice(0, 7)}`,
      phase: "REPAIR",
      durationMs: Date.now() - rbStart,
      startedAtMs: rbStart,
      attributes: { toCheckpoint: checkpoint, ...extra },
    });
  };

  let verification = await runGate("attempt 1");
  let compacted: CompactedAttempt | undefined;
  let restoredNote: string | undefined;
  let previousHash: string | undefined;

  while (!verification.passed) {
    if (!compacted) {
      compacted = await compact(verification, repairAttempts + 1);
      state.attempts.push(compacted);
      const rank = gateRank(verification);
      const errorCount = compacted.errorCount;
      const isProgress =
        !best || rank > best.rank || (rank === best.rank && errorCount < best.errorCount);
      if (isProgress) {
        const strictlyBetter =
          best !== undefined && (rank > best.rank || errorCount < best.errorCount);
        best = { checkpoint: currentCheckpoint, verification, compacted, rank, errorCount };
        if (strictlyBetter && p.onImprovement) await p.onImprovement(currentCheckpoint).catch(() => undefined);
      } else if (best && best.checkpoint && best.checkpoint !== currentCheckpoint && (rank < best.rank || errorCount > best.errorCount)) {
        await rollbackTo(
          best.checkpoint,
          `Regression detected (gate=${compacted.failedGate}, ${errorCount} vs best ${best.errorCount} errors).`,
          { errorCount, bestErrorCount: best.errorCount },
        );
        const last = history[history.length - 1];
        if (last) last.outcome = `made it worse (${compacted.failedGate}, ${errorCount} errors); rolled back`;
        // H2: the fixer works on the restored code, so it gets that code's failure.
        verification = best.verification;
        compacted = best.compacted;
        restoredNote = `The previous attempt made things worse and was rolled back. The workspace is back at checkpoint ${best.checkpoint.slice(0, 7)}; the failure below belongs to that code.`;
      }
    }

    if (repairAttempts >= p.config.maxRepairRetries) {
      if (best && best.checkpoint && best.checkpoint !== currentCheckpoint) {
        await rollbackTo(best.checkpoint, "Repair budget used up; keeping the best checkpoint.", {
          exhausted: true,
        }).catch(() => undefined);
      }
      throw new RepairExhaustedError(
        `Max repair retries (${p.config.maxRepairRetries}) exhausted:\n${(best?.verification ?? verification).logs.slice(0, 600)}`,
        best?.checkpoint || currentCheckpoint || undefined,
      );
    }

    repairAttempts++;
    const target = compacted;
    const repeated = previousHash !== undefined && target.errorHash === previousHash;
    if (repeated) {
      emit("REPAIR", "Identical error hash repeated; asking for a different fix strategy.");
    }

    const allFiles = await sandbox.listFiles().catch(() => [] as string[]);
    const targetPaths = Array.from(
      new Set([
        ...target.targetFiles,
        ...(verification.failures ?? []).map((f) => f.file).filter((f): f is string => Boolean(f)),
      ]),
    )
      .map((f) => f.replace(/^\.\//, ""))
      .filter(isReadableTarget)
      .slice(0, MAX_TARGET_FILES);
    const targetFiles = await readSandboxFiles(sandbox, targetPaths).catch(() => []);

    const escalate = repairAttempts >= 2;
    emit(
      "REPAIR",
      `Repair attempt ${repairAttempts}/${p.config.maxRepairRetries}${escalate ? " (escalated model)" : ""}...`,
    );
    const attemptStart = Date.now();
    const loop = await runToolLoop({
      router: p.router,
      telemetry: p.telemetry,
      role: "fixer",
      usageKind: "LLM_FIXER",
      spanPrefix: "fixer",
      phase: "REPAIR",
      state,
      sandbox,
      maxSteps: p.config.maxStepsPerPhase,
      maxLoopContextChars: p.config.maxLoopContextChars,
      deadlineMs: Math.min(attemptStart + p.config.phaseBudgetsMs.repairAttemptMs, p.hardDeadlineMs),
      hardDeadlineMs: p.hardDeadlineMs,
      mutation: "nudge",
      escalate,
      signal: p.signal,
      uiPolicy: p.uiPolicy,
      toolContext: p.toolContext,
      onStreamChunk: p.onStreamChunk,
      onTool: (name, path) => emit("REPAIR", path ? `Repair tool: ${name} ${path}` : `Repair tool: ${name}`),
      messages: [
        {
          role: "system",
          content: buildFixerSystemPrompt({
            agentsMd: p.agentsMd,
            designSummary: p.designSummary,
            envManifest: p.envManifest,
            googleOAuthEnabled: p.uiPolicy?.googleOAuthEnabled,
          }),
        },
        {
          role: "user",
          content: buildFixerUserPrompt({
            compacted: target,
            failures: verification.failures,
            fileList: toModelFileList(allFiles),
            targetFiles,
            appSpec: p.appSpec,
            history,
            repeatedErrorHint: repeated,
            restoredNote,
          }),
        },
      ],
    });
    restoredNote = undefined;

    const record: RepairAttemptRecord = {
      attempt: repairAttempts,
      failedGate: target.failedGate,
      errorCount: target.errorCount,
      filesChanged: loop.changedPaths,
      outcome: "pending",
    };
    history.push(record);

    if (!loop.mutatedFiles) {
      record.outcome = "changed nothing; gates not re-run";
      emit("REPAIR", `Repair attempt ${repairAttempts} changed no files; skipping the gate re-run.`);
      continue;
    }
    previousHash = target.errorHash;
    p.onFilesChanged?.(loop.changedPaths);

    const checkpoint = await sandbox.gitCheckpoint(`chk-repair-${repairAttempts}`);
    state.checkpoints.push(checkpoint);
    currentCheckpoint = checkpoint;

    // Two-tier verification: verify fast static gates (Gate 0.5 + tsc --incremental) before slow next build / Playwright.
    const wasStaticOnlyFailure =
      target.failedGate === "GATE_0_GUARD" ||
      (target.failedGate === "GATE_1_STATIC" && verification.failures?.[0]?.kind !== "build");
    if (wasStaticOnlyFailure) {
      const fastRes = await runGate(`attempt ${repairAttempts + 1} fast-static`, { staticOnly: true });
      if (!fastRes.passed) {
        verification = fastRes;
        compacted = undefined;
        record.outcome = `next result: ${verification.failedGate}`;
        continue;
      }
    }
    verification = await runGate(`attempt ${repairAttempts + 1}`);
    compacted = undefined;
    record.outcome = verification.passed
      ? "fixed every failure"
      : `next result: ${verification.failedGate}`;
  }

  emit("GATE_CHECK", "All verification gates passed!");
  return { gateRuns, repairAttempts };
}
