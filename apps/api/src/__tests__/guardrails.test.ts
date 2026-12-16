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
  normalizePrismaSchema,
  redactConnectionSecrets,
  sanitizeAssetFilename,
  scanAntiLegacyAndSecrets,
  validateEnvVarsAgainstSpecs,
} from "../harness/guardrails";
import { analyzePreflight } from "../harness/preflight";
import { buildEnvManifestPrompt } from "../harness/prompts";
import { normalizePlannedEnvSpecs } from "../harness/state-machine";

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
    const tmpRoot = process.env.TEST_TMPDIR ?? tmpdir();
    const base = join(tmpRoot, `amber-guard-${Date.now()}`);
    const outside = join(tmpRoot, `amber-outside-${Date.now()}.txt`);
    mkdirSync(join(base, "src"), { recursive: true });
    writeFileSync(outside, "SECRET=123", "utf8");
    symlinkSync(outside, join(base, "src/escape.txt"));

    try {
      expect(() => assertSafePath(base, ".npmrc")).toThrow("Guardrail:");
      expect(() => assertSafePath(base, ".bunfig.toml")).toThrow("Guardrail:");
      expect(() => assertSafePath(base, ".env.local")).toThrow("Guardrail:");
      expect(() => assertSafePath(base, "src/../.env.local")).toThrow("Guardrail:");
      expect(() => assertSafePath(base, "../../etc/passwd")).toThrow("Guardrail:");
      // TL1: protected names and .git are checked after resolving the path
      expect(() => assertSafePath(base, "src/../package.json")).toThrow("protected");
      expect(() => assertSafePath(base, "src/../.git/config", { allowProtected: true })).toThrow(".git");

      // Symlink pointing outside sandbox root
      const linkOutsideDir = join(tmpRoot, `amber-outside-dir-${Date.now()}`);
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

  test("validateEnvVarsAgainstSpecs enforces AI-declared envSpecs, typed values, and required keys", () => {
    const specs = [
      { name: "STRIPE_SECRET_KEY", valueType: "secret" as const, required: true },
      { name: "NEXT_PUBLIC_APP_URL", valueType: "url" as const, required: true },
      { name: "MAX_UPLOAD_MB", valueType: "number" as const, required: false },
      { name: "ENABLE_WEBHOOKS", valueType: "boolean" as const, required: false },
      { name: "RESEND_API_KEY", valueType: "secret" as const, required: false },
    ];

    expect(() =>
      validateEnvVarsAgainstSpecs(
        {
          STRIPE_SECRET_KEY: "sk_test_123",
          NEXT_PUBLIC_APP_URL: "https://myapp.example.com",
          UNDECLARED_VAR: "nope",
        },
        specs,
      ),
    ).toThrow("not declared");

    expect(() =>
      validateEnvVarsAgainstSpecs(
        {
          STRIPE_SECRET_KEY: "sk_test_123",
          NEXT_PUBLIC_APP_URL: "javascript:alert(1)",
        },
        specs,
      ),
    ).toThrow("disallowed URL scheme");

    expect(() =>
      validateEnvVarsAgainstSpecs(
        {
          STRIPE_SECRET_KEY: "sk_test_123",
          NEXT_PUBLIC_APP_URL: "https://myapp.example.com",
          MAX_UPLOAD_MB: "not-a-number",
        },
        specs,
      ),
    ).toThrow("finite number");

    expect(() =>
      validateEnvVarsAgainstSpecs(
        {
          STRIPE_SECRET_KEY: "sk_test_123",
          NEXT_PUBLIC_APP_URL: "https://myapp.example.com",
          ENABLE_WEBHOOKS: "yes",
        },
        specs,
      ),
    ).toThrow('"true" or "false"');

    expect(() =>
      validateEnvVarsAgainstSpecs({ STRIPE_SECRET_KEY: "sk_test_123" }, specs),
    ).toThrow('required environment variable "NEXT_PUBLIC_APP_URL"');

    // Required key already configured in existingKeys passes without re-entry
    const valid = validateEnvVarsAgainstSpecs(
      {
        NEXT_PUBLIC_APP_URL: " https://myapp.example.com ",
        MAX_UPLOAD_MB: "25",
        ENABLE_WEBHOOKS: "TRUE",
        RESEND_API_KEY: "   ",
      },
      specs,
      ["STRIPE_SECRET_KEY"],
    );
    expect(valid).toEqual({
      NEXT_PUBLIC_APP_URL: "https://myapp.example.com",
      MAX_UPLOAD_MB: "25",
      ENABLE_WEBHOOKS: "true",
    });
  });

  test("normalizePlannedEnvSpecs strips DB-managed keys, promotes NEXT_PUBLIC_* secrets to public, and preflight omits upfront secret prompts", async () => {
    const normalized = normalizePlannedEnvSpecs([
      { name: "database_url", valueType: "url", required: true, description: "DB" },
      { name: "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY", valueType: "secret", required: true, description: "PK" },
      { name: " stripe_secret_key ", valueType: "secret", required: false, description: "SK" },
      { name: "STRIPE_SECRET_KEY", valueType: "secret", required: true, description: "Duplicate" },
      { name: "bad key!", valueType: "string", required: false, description: "Invalid" },
    ]);

    expect(normalized).toEqual([
      {
        name: "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY",
        valueType: "public",
        required: true,
        description: "PK",
        example: undefined,
      },
      {
        name: "STRIPE_SECRET_KEY",
        valueType: "secret",
        required: true,
        description: "SK",
        example: undefined,
      },
    ]);

    const preflight = await analyzePreflight({
      prompt: "Build AcmeShop SaaS with Stripe subscriptions and avatar file uploads",
      envKeys: [],
      hasSupabase: true,
      hasDbConnectionCredentials: true,
      interactiveMode: true,
      hasUserProvidedSiteName: true,
      hasUserProvidedDesign: true,
    });
    expect(preflight.status).toBe("NEEDS_CLARIFICATION");
    if (preflight.status === "NEEDS_CLARIFICATION") {
      expect(preflight.questions.some((q) => q.type === "secrets")).toBe(false);
      expect(preflight.questions.some((q) => q.id === "asset_storage" && q.type === "choice")).toBe(true);
      expect(preflight.questions.some((q) => q.id === "billing_config" && q.type === "choice")).toBe(true);
    }

    const manifest = buildEnvManifestPrompt(["NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY"], normalized);
    expect(manifest).toContain("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY");
    expect(manifest).toContain("UNCONFIGURED");
    expect(manifest).toContain("STRIPE_SECRET_KEY (secret, required)");
  });

  test("normalizePrismaSchema expands single-line generator/datasource blocks and strips url = env(...)", () => {
    const singleLine = [
      'generator client { provider = "prisma-client" output = "../src/generated/prisma" }',
      'datasource db { provider = "postgresql" url = env("DATABASE_URL") }',
      "model Product {",
      "  id String @id @default(uuid())",
      "}",
    ].join("\n");

    const normalized = normalizePrismaSchema(singleLine);
    expect(normalized).toBe(
      [
        "generator client {",
        '  provider = "prisma-client"',
        '  output = "../src/generated/prisma"',
        "}",
        "datasource db {",
        '  provider = "postgresql"',
        "}",
        "model Product {",
        "  id String @id @default(uuid())",
        "}",
      ].join("\n"),
    );

    const alreadyMultiLine = [
      "generator client {",
      '  provider = "prisma-client"',
      '  output   = "../src/generated/prisma"',
      "}",
      "",
      "datasource db {",
      '  provider = "postgresql"',
      "}",
    ].join("\n");
    expect(normalizePrismaSchema(alreadyMultiLine)).toBe(alreadyMultiLine);
  });

  test("scanAntiLegacyAndSecrets flags untouched base template src/app/page.tsx", () => {
    const untouched = scanAntiLegacyAndSecrets([
      {
        path: "src/app/page.tsx",
        content:
          "export default function HomePage() { return <p>Next.js App Router + Tailwind v4 + Supabase SSR base template.</p>; }\n",
      },
    ]);
    expect(untouched.some((v) => v.rule === "no-untouched-template-home")).toBe(true);

    const customized = scanAntiLegacyAndSecrets([
      { path: "src/app/page.tsx", content: "export default function HomePage() { return <main>Shop</main>; }\n" },
    ]);
    expect(customized.some((v) => v.rule === "no-untouched-template-home")).toBe(false);
  });

  test("scanAntiLegacyAndSecrets blocks Google OAuth UI calls when googleOAuthEnabled is false", () => {
    const loginFile = [
      {
        path: "src/app/login/page.tsx",
        content:
          `export function Login() { return <button onClick={() => supabase.auth.signInWithOAuth({ provider: "google" })}>Google</button>; }\n`,
      },
    ];
    const blocked = scanAntiLegacyAndSecrets(loginFile, { googleOAuthEnabled: false });
    expect(blocked.some((v) => v.rule === "no-disabled-oauth-provider")).toBe(true);

    const allowedWhenEnabled = scanAntiLegacyAndSecrets(loginFile, { googleOAuthEnabled: true });
    expect(allowedWhenEnabled.some((v) => v.rule === "no-disabled-oauth-provider")).toBe(false);
  });
});
