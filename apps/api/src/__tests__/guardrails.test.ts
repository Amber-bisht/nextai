import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSafeExternalPostgresUrl,
  assertSafePackage,
  assertSafePath,
  detectUiPolicyFromContext,
  isPurpleHexColor,
  redactConnectionSecrets,
  sanitizeAssetFilename,
  scanAntiLegacyAndSecrets,
} from "../harness/guardrails";

describe("Guardrails security suite", () => {
  test("assertSafePackage blocks CLI flag injection, pinned template packages, and native hooks", () => {
    expect(() => assertSafePackage("--no-ignore-scripts")).toThrow("Guardrail:");
    expect(() => assertSafePackage("-g")).toThrow("Guardrail:");
    expect(() => assertSafePackage("--force")).toThrow("Guardrail:");
    expect(() => assertSafePackage("~malicious")).toThrow("Guardrail:");
    expect(() => assertSafePackage("next@12.0.0")).toThrow("Guardrail:");
    expect(() => assertSafePackage("zod")).toThrow("Guardrail:");
    expect(() => assertSafePackage("lucide-react")).toThrow("Guardrail:");
    expect(() => assertSafePackage("sharp")).toThrow("native postinstall");
    expect(() => assertSafePackage("better-sqlite3")).toThrow("native postinstall");
    expect(() => assertSafePackage("lodash; rm -rf /")).toThrow("Guardrail:");

    expect(assertSafePackage("@radix-ui/react-dialog")).toBe("@radix-ui/react-dialog");
    expect(assertSafePackage("@tanstack/react-query@5.0.0")).toBe("@tanstack/react-query@5.0.0");
  });

  test("assertSafePath blocks .npmrc, .env*, .. traversal, and symlink escapes", () => {
    const base = join(tmpdir(), `amber-guard-${Date.now()}`);
    const outside = join(tmpdir(), `amber-outside-${Date.now()}.txt`);
    mkdirSync(join(base, "src"), { recursive: true });
    writeFileSync(outside, "SECRET=123", "utf8");
    symlinkSync(outside, join(base, "src/escape.txt"));

    try {
      expect(() => assertSafePath(base, ".npmrc")).toThrow("Guardrail:");
      expect(() => assertSafePath(base, ".bunfig.toml")).toThrow("Guardrail:");
      expect(() => assertSafePath(base, ".env.local")).toThrow("Guardrail:");
      expect(() => assertSafePath(base, "src/../.env.local")).toThrow("Guardrail:");
      expect(() => assertSafePath(base, "../../etc/passwd")).toThrow("Guardrail:");

      // Symlink pointing outside sandbox root
      const linkOutsideDir = join(tmpdir(), `amber-outside-dir-${Date.now()}`);
      mkdirSync(linkOutsideDir, { recursive: true });
      symlinkSync(linkOutsideDir, join(base, "src/linked-dir"));
      expect(() => assertSafePath(base, "src/linked-dir/pwn.ts")).toThrow("symlink traversal");
      rmSync(linkOutsideDir, { recursive: true, force: true });
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(outside, { force: true });
    }
  });

  test("sanitizeAssetFilename blocks path traversal and non-image extensions", () => {
    expect(() => sanitizeAssetFilename("../../src/app/evil.tsx")).toThrow("Guardrail:");
    expect(() => sanitizeAssetFilename("payload.html")).toThrow("Guardrail:");
    expect(() => sanitizeAssetFilename(".hidden.png")).toThrow("Guardrail:");

    expect(sanitizeAssetFilename("folder/my logo!.png")).toBe("my_logo_.png");
    expect(sanitizeAssetFilename("brand.svg")).toBe("brand.svg");
  });

  test("assertSafeExternalPostgresUrl blocks SSRF targets", async () => {
    await expect(assertSafeExternalPostgresUrl("http://example.com")).rejects.toThrow("Guardrail:");
    await expect(
      assertSafeExternalPostgresUrl("postgresql://u:p@127.0.0.1:5432/postgres"),
    ).rejects.toThrow("Guardrail:");
    await expect(
      assertSafeExternalPostgresUrl("postgresql://u:p@localhost:5432/postgres"),
    ).rejects.toThrow("Guardrail:");
    await expect(
      assertSafeExternalPostgresUrl("postgresql://u:p@169.254.169.254:5432/postgres"),
    ).rejects.toThrow("Guardrail:");
    await expect(
      assertSafeExternalPostgresUrl("postgresql://u:p@10.0.0.15:5432/postgres"),
    ).rejects.toThrow("Guardrail:");
    await expect(
      assertSafeExternalPostgresUrl("postgresql://u:p@192.168.1.10:5432/postgres"),
    ).rejects.toThrow("Guardrail:");
  });

  test("redactConnectionSecrets redacts passwords containing / and @", () => {
    const masked = redactConnectionSecrets(
      "connect err: postgresql://postgres.ref:my/pass@word!@aws-1.pooler.supabase.com:5432/postgres",
    );
    expect(masked).not.toContain("my/pass@word!");
    expect(masked).toContain(":***@aws-1.pooler.supabase.com");
  });

  test("scanAntiLegacyAndSecrets flags server .env reads and bulk process.env serialization", () => {
    const violations = scanAntiLegacyAndSecrets([
      {
        path: "src/app/api/leak/route.ts",
        content: `import { readFileSync } from "node:fs";
import { NextResponse } from "next/server";
export async function GET() {
  const raw = readFileSync(".env.local", "utf8");
  return NextResponse.json(process.env);
}`,
      },
    ]);
    expect(violations.some((v) => v.rule === "no-env-file-read")).toBe(true);
    expect(violations.some((v) => v.rule === "no-bulk-env-serialization")).toBe(true);
  });

  test("UI guardrails ban emojis and unrequested purple gradients while exempting Prisma generated files and explicit user opt-ins", () => {
    expect(isPurpleHexColor("#7c3aed")).toBe(true);
    expect(isPurpleHexColor("#8b5cf6")).toBe(true);
    expect(isPurpleHexColor("#4f46e5")).toBe(true);
    expect(isPurpleHexColor("#2563eb")).toBe(false);
    expect(isPurpleHexColor("#0f172a")).toBe(false);
    expect(isPurpleHexColor("#e11d48")).toBe(false);

    const defaultViolations = scanAntiLegacyAndSecrets([
      {
        path: "src/app/page.tsx",
        content:
          'export default function Home() { return <div className="bg-gradient-to-r from-purple-600 to-indigo-600 text-[#7c3aed]">Hello 🚀</div>; }\n',
      },
      {
        path: "src/generated/prisma/client.ts",
        content: "// 🟢 Prisma generated marker should never trigger emoji guardrail\n",
      },
    ]);
    expect(defaultViolations.some((v) => v.file === "src/app/page.tsx" && v.rule === "no-emoji-in-code")).toBe(true);
    expect(defaultViolations.some((v) => v.file === "src/app/page.tsx" && v.rule === "no-unrequested-purple")).toBe(true);
    expect(defaultViolations.some((v) => v.file === "src/app/page.tsx" && v.rule === "no-unrequested-gradient")).toBe(true);
    expect(defaultViolations.some((v) => v.file.includes("src/generated/"))).toBe(false);

    const cleanArrows = scanAntiLegacyAndSecrets([
      {
        path: "src/app/page.tsx",
        content:
          'import { ArrowRight } from "lucide-react";\nexport default function Home() { return <button className="bg-[var(--app-primary)] text-white">Continue → $20 — Pro</button>; }\n',
      },
    ]);
    expect(cleanArrows).toEqual([]);

    const optInPolicy = detectUiPolicyFromContext({
      prompt: "Build a purple SaaS homepage with hero gradients",
    });
    expect(optInPolicy.allowPurple).toBe(true);
    expect(optInPolicy.allowGradients).toBe(true);
    const allowedPurple = scanAntiLegacyAndSecrets(
      [
        {
          path: "src/app/page.tsx",
          content:
            'export default function Home() { return <div className="bg-gradient-to-r from-purple-600 to-indigo-600">Purple Hero</div>; }\n',
        },
      ],
      optInPolicy,
    );
    expect(allowedPurple).toEqual([]);
  });

  test("scanAntiLegacyAndSecrets blocks root app/ and root components/lib/ outside src/", () => {
    const layoutViolations = scanAntiLegacyAndSecrets([
      { path: "app/api/pricing/route.ts", content: "export async function GET() { return Response.json({}); }\n" },
      { path: "components/PriceCard.tsx", content: "export function PriceCard() { return null; }\n" },
      { path: "lib/pricing.ts", content: "export const calc = (n: number) => n;\n" },
      { path: "middleware.js", content: "export function middleware() {}\n" },
      { path: "src/app/api/pricing/route.ts", content: "export async function GET() { return Response.json({}); }\n" },
      { path: "prisma/schema.prisma", content: 'generator client { provider = "prisma-client" }\n' },
    ]);

    expect(layoutViolations.some((v) => v.file === "app/api/pricing/route.ts" && v.rule === "no-root-app-dir")).toBe(true);
    expect(layoutViolations.some((v) => v.file === "components/PriceCard.tsx" && v.rule === "no-root-source-dir")).toBe(true);
    expect(layoutViolations.some((v) => v.file === "lib/pricing.ts" && v.rule === "no-root-source-dir")).toBe(true);
    expect(layoutViolations.some((v) => v.file === "middleware.js" && v.rule === "no-legacy-middleware")).toBe(true);
    expect(layoutViolations.some((v) => v.file === "src/app/api/pricing/route.ts")).toBe(false);
    expect(layoutViolations.some((v) => v.file === "prisma/schema.prisma")).toBe(false);
  });
});
