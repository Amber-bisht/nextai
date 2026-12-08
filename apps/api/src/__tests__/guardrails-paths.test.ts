import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSafePath } from "../harness/guardrails";

const tmpRoot = process.env.TEST_TMPDIR ?? tmpdir();
const base = join(tmpRoot, `amber-paths-${process.pid}-${Date.now()}`);

beforeAll(() => {
  mkdirSync(join(base, "src/app"), { recursive: true });
  mkdirSync(join(base, ".git"), { recursive: true });
  writeFileSync(join(base, "package.json"), "{}\n");
  writeFileSync(join(base, "AGENTS.md"), "# rules\n");
  // Link inside the root that points at a protected file
  symlinkSync(join(base, "package.json"), join(base, "src/pkg-link.json"));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("assertSafePath (TL1): checks run on the resolved path", () => {
  const protectedAliases = [
    "package.json",
    "src/../package.json",
    "././package.json",
    "Package.json",
    "PACKAGE.JSON",
    "src/../AGENTS.md",
    "agents.md",
    "src/..//next.config.ts",
    "src/app/../../tsconfig.json",
    "src\\..\\package.json",
    "src/lib/../lib/prisma.ts",
    "src/pkg-link.json",
  ];

  for (const p of protectedAliases) {
    test(`rejects protected alias ${JSON.stringify(p)} without allowProtected`, () => {
      expect(() => assertSafePath(base, p)).toThrow("Guardrail:");
    });
  }

  test("allowProtected skips only the protected-file check", () => {
    expect(assertSafePath(base, "src/../package.json", { allowProtected: true })).toBe(join(base, "package.json"));
    expect(assertSafePath(base, "Package.json", { allowProtected: true })).toBe(join(base, "Package.json"));
    expect(assertSafePath(base, "src/..//next.config.ts", { allowProtected: true })).toBe(
      join(base, "next.config.ts"),
    );
  });

  const alwaysBlocked = [
    ".git/config",
    "src/../.git/config",
    ".GIT/config",
    "./.git",
    "src/../.git",
    ".env",
    ".env.local",
    "src/../.env.local",
    ".ENV.LOCAL",
    "src/.env.production",
    "../outside.txt",
    "src/../../outside.txt",
    "/etc/passwd",
    "C:/windows/system32",
    "",
    "src/\0x.ts",
  ];
  for (const p of alwaysBlocked) {
    test(`rejects ${JSON.stringify(p)} even with allowProtected`, () => {
      expect(() => assertSafePath(base, p, { allowProtected: true })).toThrow("Guardrail:");
    });
  }

  test("allowEnvFiles lets harness code reach .env.local but never .git", () => {
    expect(assertSafePath(base, ".env.local", { allowEnvFiles: true })).toBe(join(base, ".env.local"));
    expect(() => assertSafePath(base, "src/../.git/HEAD", { allowEnvFiles: true, allowProtected: true })).toThrow(
      ".git",
    );
  });

  const accepted = [
    "src/app/page.tsx",
    "./src/app/page.tsx",
    "src/app/../app/layout.tsx",
    ".gitignore",
    ".env.example",
    "src/lib/prisma-helpers.ts",
    "docs/notes.md",
    "node_modules/lucide-react/dist/esm/lucide-react.js",
  ];
  for (const p of accepted) {
    test(`accepts ${JSON.stringify(p)}`, () => {
      expect(() => assertSafePath(base, p)).not.toThrow();
    });
  }

  test("returns the resolved absolute path", () => {
    expect(assertSafePath(base, "./src/app/../app/page.tsx")).toBe(join(base, "src/app/page.tsx"));
  });

  test("still blocks symlinks escaping the root", () => {
    const outsideDir = join(tmpRoot, `amber-paths-outside-${process.pid}-${Date.now()}`);
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(base, "src/escape"));
    try {
      expect(() => assertSafePath(base, "src/escape/pwn.ts")).toThrow("symlink traversal");
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test("works for a root that does not exist on this host (Firecracker paths)", () => {
    expect(assertSafePath("/workspace", "src/app/page.tsx")).toBe("/workspace/src/app/page.tsx");
    expect(() => assertSafePath("/workspace", "src/../package.json")).toThrow("protected");
    expect(() => assertSafePath("/workspace", "src/../.git/config", { allowProtected: true })).toThrow(".git");
  });
});
