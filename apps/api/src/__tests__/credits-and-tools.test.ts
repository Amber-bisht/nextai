import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countErrors } from "../harness/compaction";
import { executeCodingTool, installValidatedPackage } from "../harness/tools";
import { calculateLlmCredits, recordUsageEvent } from "../infra/credits";
import { LocalSandboxProvider, type SandboxInstance } from "../infra/sandbox";

describe("Credits & ACI Tools suite", () => {
  test("calculateLlmCredits computes weighted token credits cleanly", () => {
    expect(
      calculateLlmCredits({ promptTokens: 1000, completionTokens: 1000, totalTokens: 2000 }),
    ).toBe(4);
    expect(calculateLlmCredits({ promptTokens: 0, completionTokens: 0, totalTokens: 500 })).toBe(
      0.5,
    );
    expect(calculateLlmCredits(undefined)).toBe(0);
  });

  test("recordUsageEvent never throws or blocks when metering credits", async () => {
    const prevDb = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const credits = await recordUsageEvent({
        runId: "run-unit-test",
        kind: "LLM_CODER",
        promptTokens: 500,
        completionTokens: 500,
      });
      expect(credits).toBe(2);
      const bootCredits = await recordUsageEvent({
        runId: "run-unit-test",
        kind: "SANDBOX_BOOT",
      });
      expect(bootCredits).toBe(1);
    } finally {
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
    }
  });

  test("executeCodingTool enforces Zod args, line-numbered readFile, grep, and deleteFile", async () => {
    const tmpRoot = process.env.TEST_TMPDIR ?? tmpdir();
    const tempTpl = join(tmpRoot, `amber-tpl-${Date.now()}`);
    const tempSbx = join(tmpRoot, `amber-sbx-${Date.now()}`);
    mkdirSync(join(tempTpl, "src/app"), { recursive: true });
    writeFileSync(join(tempTpl, "package.json"), '{"name":"test"}\n', "utf8");
    writeFileSync(join(tempTpl, "src/app/page.tsx"), "export default function P(){return null;}\n");

    const provider = new LocalSandboxProvider({ templateDir: tempTpl, sandboxesRoot: tempSbx });
    const sandbox = await provider.boot("tool-unit");

    try {
      // Missing content should fail Zod validation rather than wiping file with "undefined"
      const badWrite = await executeCodingTool(
        sandbox,
        "writeFile",
        JSON.stringify({ path: "src/app/x.ts" }),
      );
      expect(badWrite).toContain("invalid tool arguments");

      // Missing replace should fail Zod validation rather than deleting text
      const badPatch = await executeCodingTool(
        sandbox,
        "applyPatch",
        JSON.stringify({ path: "src/app/page.tsx", search: "null" }),
      );
      expect(badPatch).toContain("invalid tool arguments");

      // Write, grep, readFile with line numbers, and deleteFile
      await executeCodingTool(
        sandbox,
        "writeFile",
        JSON.stringify({ path: "src/app/hello.ts", content: "export const greeting = 'amber';\n" }),
      );

      const grepOut = await executeCodingTool(
        sandbox,
        "grep",
        JSON.stringify({ pattern: "greeting" }),
      );
      expect(grepOut).toContain("src/app/hello.ts:1:");

      const readOut = await executeCodingTool(
        sandbox,
        "readFile",
        JSON.stringify({ path: "src/app/hello.ts", startLine: 1, endLine: 1 }),
      );
      expect(readOut).toContain("1 | export const greeting = 'amber';");

      const delOut = await executeCodingTool(
        sandbox,
        "deleteFile",
        JSON.stringify({ path: "src/app/hello.ts" }),
      );
      expect(delOut).toBe("Deleted src/app/hello.ts");

      const grepAfter = await executeCodingTool(
        sandbox,
        "grep",
        JSON.stringify({ pattern: "greeting" }),
      );
      expect(grepAfter).toBe("No matches found.");

      // UI policy hits are fixed in place: the file is written and a Note lists the fixes
      const fixedEmojiWrite = await executeCodingTool(
        sandbox,
        "writeFile",
        JSON.stringify({
          path: "src/app/emoji.tsx",
          content: "export default function E() { return <div>✨ Hello © 2026</div>; }\n",
        }),
        undefined,
        { allowPurple: false, allowGradients: false },
      );
      expect(fixedEmojiWrite.startsWith("Wrote src/app/emoji.tsx")).toBe(true);
      expect(fixedEmojiWrite).toContain("Note: auto-fixed UI policy");
      expect(await sandbox.readFile("src/app/emoji.tsx")).toBe(
        "export default function E() { return <div>Hello © 2026</div>; }\n",
      );

      const fixedPurpleWrite = await executeCodingTool(
        sandbox,
        "writeFile",
        JSON.stringify({
          path: "src/app/purple.tsx",
          content: 'export default function P() { return <div className="from-purple-600 bg-gradient-to-r" />; }\n',
        }),
        undefined,
        { allowPurple: false, allowGradients: false },
      );
      expect(fixedPurpleWrite.startsWith("Wrote src/app/purple.tsx")).toBe(true);
      expect(fixedPurpleWrite).toContain("from-purple-600 -> from-[var(--app-primary)]");
      expect(fixedPurpleWrite).toContain("gradient");
      const purpleAfter = await sandbox.readFile("src/app/purple.tsx");
      expect(purpleAfter).not.toContain("purple-600");
      expect(purpleAfter).not.toContain("bg-gradient-to-r");

      // Layout drift guardrails reject root app/ and components/ outside src/
      const blockedRootApp = await executeCodingTool(
        sandbox,
        "writeFile",
        JSON.stringify({
          path: "app/api/pricing/route.ts",
          content: "export async function GET() { return Response.json({ ok: true }); }\n",
        }),
      );
      expect(blockedRootApp).toContain("no-root-app-dir");
      expect(blockedRootApp).toContain("src/app/api/pricing/route.ts");

      const blockedRootComponents = await executeCodingTool(
        sandbox,
        "writeFile",
        JSON.stringify({
          path: "components/PriceTag.tsx",
          content: "export function PriceTag() { return <span>100</span>; }\n",
        }),
      );
      expect(blockedRootComponents).toContain("no-root-source-dir");
      expect(blockedRootComponents).toContain("src/components/PriceTag.tsx");

      const blockedLegacyPages = await executeCodingTool(
        sandbox,
        "writeFile",
        JSON.stringify({
          path: "pages/pricing.tsx",
          content: "export default function Pricing() { return null; }\n",
        }),
      );
      expect(blockedLegacyPages).toContain("no-pages-router");
    } finally {
      await sandbox.destroy();
      rmSync(tempTpl, { recursive: true, force: true });
      rmSync(tempSbx, { recursive: true, force: true });
    }
  });

  test("installValidatedPackage retries ERESOLVE with --legacy-peer-deps while preserving --ignore-scripts", async () => {
    const calls: string[][] = [];
    const fakeSandbox = {
      execArgv: async (argv: string[]) => {
        calls.push(argv);
        if (calls.length === 1) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "npm error code ERESOLVE\nnpm error unable to resolve dependency tree for react",
            durationMs: 10,
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: "added 1 package", stderr: "", durationMs: 12, timedOut: false };
      },
    } as unknown as SandboxInstance;

    const res = await installValidatedPackage(fakeSandbox, "@radix-ui/react-dialog");
    expect(res.ok).toBe(true);
    expect(res.usedLegacyPeerDeps).toBe(true);
    expect(calls[0]).toEqual(["npm", "install", "--ignore-scripts", "--", "@radix-ui/react-dialog"]);
    expect(calls[1]).toEqual([
      "npm",
      "install",
      "--ignore-scripts",
      "--legacy-peer-deps",
      "--",
      "@radix-ui/react-dialog",
    ]);
  });

  test("countErrors detects Next.js build and Gate 2 Playwright failures", () => {
    expect(
      countErrors(
        "Playwright Gate 2 failed on /dashboard: HTTP 404\nConsole/Hydration error on /: Hydration failed",
      ),
    ).toBe(2);
    expect(countErrors("Failed to compile.\nModule not found: Can't resolve 'x'")).toBe(2);
  });
});
