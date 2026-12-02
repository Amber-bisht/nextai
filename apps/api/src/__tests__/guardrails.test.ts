import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSafeExternalPostgresUrl,
  assertSafePackage,
  assertSafePath,
  redactConnectionSecrets,
  sanitizeAssetFilename,
  scanAntiLegacyAndSecrets,
} from "../harness/guardrails";

describe("Guardrails security suite", () => {
  test("assertSafePackage blocks CLI flag injection and pinned packages", () => {
    expect(() => assertSafePackage("--no-ignore-scripts")).toThrow("Guardrail:");
    expect(() => assertSafePackage("-g")).toThrow("Guardrail:");
    expect(() => assertSafePackage("--force")).toThrow("Guardrail:");
    expect(() => assertSafePackage("~malicious")).toThrow("Guardrail:");
    expect(() => assertSafePackage("next@12.0.0")).toThrow("Guardrail:");
    expect(() => assertSafePackage("lodash; rm -rf /")).toThrow("Guardrail:");

    expect(assertSafePackage("zod")).toBe("zod");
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
});
