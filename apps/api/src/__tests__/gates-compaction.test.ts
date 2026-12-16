import { describe, expect, test } from "bun:test";
import { buildErrorLines, compactVerificationError, parseTscErrors } from "../harness/compaction";
import type { MultiModelRouter } from "../harness/router";
import type { VerificationResult } from "../harness/verifier";

const throwingRouter = {
  generateJSON: async () => {
    throw new Error("router must not be called");
  },
} as unknown as MultiModelRouter;

function countingRouter() {
  const prompts: string[] = [];
  const router = {
    generateJSON: async (params: { messages: Array<{ content: string }> }) => {
      prompts.push(params.messages[1]!.content);
      return {
        data: { rootCauseSummary: "Hydration mismatch", targetFiles: ["src/app/page.tsx"], minimalFixHint: "check" },
        provider: "gemini-cli",
        model: "m",
        totalTokens: 10,
        promptTokens: 8,
        completionTokens: 2,
      };
    },
  } as unknown as MultiModelRouter;
  return { router, prompts };
}

describe("parseTscErrors", () => {
  test("parses --pretty false output with continuation lines", () => {
    const logs = [
      "tsc --noEmit failed:",
      "src/app/page.tsx(12,5): error TS2322: Type '{ a: string; }' is not assignable to type 'Props'.",
      "  Property 'b' is missing in type '{ a: string; }' but required in type 'Props'.",
      "src/lib/db.ts(1,10): error TS2305: Module '\"lucide-react\"' has no exported member 'Foo'.",
      "",
    ].join("\n");
    expect(parseTscErrors(logs)).toEqual([
      {
        file: "src/app/page.tsx",
        line: 12,
        col: 5,
        code: "TS2322",
        message:
          "Type '{ a: string; }' is not assignable to type 'Props'. Property 'b' is missing in type '{ a: string; }' but required in type 'Props'.",
      },
      { file: "src/lib/db.ts", line: 1, col: 10, code: "TS2305", message: "Module '\"lucide-react\"' has no exported member 'Foo'." },
    ]);
  });

  test("parses pretty output", () => {
    const logs = "src/a.ts:3:7 - error TS2304: Cannot find name 'x'.\n\n3 const y = x;\n        ~\n";
    expect(parseTscErrors(logs)).toEqual([{ file: "src/a.ts", line: 3, col: 7, code: "TS2304", message: "Cannot find name 'x'." }]);
  });

  test("returns [] for non-tsc logs", () => {
    expect(parseTscErrors("Route / returned HTTP 500\nnext build failed:\nError: boom")).toEqual([]);
  });
});

describe("compactVerificationError (EF6 / C2)", () => {
  test("Gate 0.5 is compacted from the violations without a model call", async () => {
    const result: VerificationResult = {
      passed: false,
      failedGate: "GATE_0_GUARD",
      violations: [
        { file: "app/pricing/page.tsx", rule: "no-root-app-dir", message: "move under src/app" },
        { file: "src/app/page.tsx", rule: "no-emoji", message: "remove emoji" },
      ],
      logs: "[no-root-app-dir] app/pricing/page.tsx: move under src/app\n[no-emoji] src/app/page.tsx: remove emoji",
      durationMs: 1,
    };
    const out = await compactVerificationError(throwingRouter, 1, result);
    expect(out.usage).toBeUndefined();
    expect(out.compacted.failedGate).toBe("GATE_0_GUARD");
    expect(out.compacted.targetFiles).toEqual(["app/pricing/page.tsx", "src/app/page.tsx"]);
    expect(out.compacted.rootCauseSummary).toContain("2 guard violation(s)");
    expect(out.compacted.errorLines).toEqual(result.logs.split("\n"));
    expect(out.compacted.errorCount).toBe(2);
  });

  test("parsed tsc errors are compacted without a model call", async () => {
    const logs =
      "tsc --noEmit failed:\nsrc/app/page.tsx(3,7): error TS2322: Type 'string' is not assignable to type 'number'.\nsrc/lib/x.ts(1,1): error TS2307: Cannot find module './y' or its corresponding type declarations.\n";
    const out = await compactVerificationError(throwingRouter, 2, {
      passed: false,
      failedGate: "GATE_1_STATIC",
      logs,
      durationMs: 1,
    });
    expect(out.usage).toBeUndefined();
    expect(out.compacted.targetFiles).toEqual(["src/app/page.tsx", "src/lib/x.ts"]);
    expect(out.compacted.rootCauseSummary).toContain("2 error(s) in 2 file(s)");
    expect(out.compacted.rootCauseSummary).toContain("src/app/page.tsx:3:7 TS2322");
    expect(out.compacted.minimalFixHint).toContain("module import cannot be resolved");
    expect(out.compacted.errorCount).toBe(2);
    expect(out.compacted.errorLines.length).toBe(3);
  });

  test("errorHash ignores line/column moves in tsc output", async () => {
    const a = await compactVerificationError(throwingRouter, 1, {
      passed: false, failedGate: "GATE_1_STATIC", durationMs: 1,
      logs: "src/a.ts(3,7): error TS2304: Cannot find name 'x'.",
    });
    const b = await compactVerificationError(throwingRouter, 2, {
      passed: false, failedGate: "GATE_1_STATIC", durationMs: 1,
      logs: "src/a.ts(9,2): error TS2304: Cannot find name 'x'.",
    });
    expect(a.compacted.errorHash).toBe(b.compacted.errorHash);
  });

  test("infra errors are not triaged", async () => {
    const out = await compactVerificationError(throwingRouter, 1, {
      passed: false, failedGate: "GATE_1_STATIC", durationMs: 1, infraError: true, timedOut: true,
      logs: "Infrastructure error during GATE_1_STATIC (not a code error): next build timed out",
    });
    expect(out.usage).toBeUndefined();
    expect(out.compacted.targetFiles).toEqual([]);
    expect(out.compacted.rootCauseSummary).toContain("not a code error");
  });

  test("other failures call the triage model with the head and the tail of the log", async () => {
    const { router, prompts } = countingRouter();
    const middle = Array.from({ length: 400 }, (_, i) => `noise line ${i} ${"z".repeat(40)}`).join("\n");
    const logs = `next build failed:\nHEAD_MARKER Error: first\n${middle}\nTAIL_MARKER Error: last`;
    const out = await compactVerificationError(router, 1, {
      passed: false, failedGate: "GATE_1_STATIC", durationMs: 1, logs,
    });
    expect(out.usage?.totalTokens).toBe(10);
    expect(prompts[0]).toContain("HEAD_MARKER");
    expect(prompts[0]).toContain("TAIL_MARKER");
    expect(prompts[0]!.length).toBeLessThan(6_200);
    expect(out.compacted.errorLines.join("\n")).toContain("HEAD_MARKER");
    expect(out.compacted.errorLines.join("\n")).toContain("TAIL_MARKER");
  });
});

describe("buildErrorLines", () => {
  test("de-duplicates, redacts secrets and stays within ~4000 chars keeping head and tail", () => {
    const lines = [
      "first error",
      "postgresql://user:supersecret@db.example.com:5432/postgres failed",
      "first error",
      ...Array.from({ length: 300 }, (_, i) => `line ${i} ${"y".repeat(50)}`),
      "last error",
    ];
    const out = buildErrorLines(lines.join("\n"));
    const joined = out.join("\n");
    expect(joined.length).toBeLessThanOrEqual(4_100);
    expect(out[0]).toBe("first error");
    expect(out.filter((l) => l === "first error")).toHaveLength(1);
    expect(joined).not.toContain("supersecret");
    expect(out[out.length - 1]).toBe("last error");
    expect(joined).toMatch(/\.\.\. \(\d+ more lines\) \.\.\./);
  });

  test("compacts Prisma schema validation failures locally with Prisma 7 block/url hints", async () => {
    const verification: VerificationResult = {
      passed: false,
      failedGate: "GATE_1_STATIC",
      durationMs: 42,
      failures: [
        {
          gate: "GATE_1_STATIC",
          kind: "prisma",
          file: "prisma/schema.prisma",
          message:
            "Error code: P1012\nerror: Error validating: This line is not a valid definition within a datasource.",
        },
      ],
      logs: [
        "prisma validate failed:",
        "Error: Prisma schema validation - (validate wasm)",
        "Error code: P1012",
        "error: Error validating: This line is not a valid definition within a datasource.",
        " --> prisma/schema.prisma:4",
      ].join("\n"),
    };

    const res = await compactVerificationError(throwingRouter, 1, verification);
    expect(res.usage).toBeUndefined();
    expect(res.compacted.targetFiles).toEqual(["prisma/schema.prisma"]);
    expect(res.compacted.minimalFixHint).toContain("on its own line");
    expect(res.compacted.minimalFixHint).toContain("url = env");
  });
});
