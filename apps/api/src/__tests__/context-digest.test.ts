import { beforeEach, describe, expect, test } from "bun:test";
import {
  buildCodebaseContext,
  clearCodebaseContextCache,
  diffPrismaModels,
  extractPromptKeywords,
  readSandboxFiles,
  toModelFileList,
} from "../harness/codebase-context";
import { makeFakeSandbox } from "./gates-fakes";

function bigSchema(models: number): string {
  const blocks = Array.from(
    { length: models },
    (_, i) => `model Model${i} {\n  id        String   @id @default(cuid())\n  name      String\n  createdAt DateTime @default(now())\n}`,
  );
  return `generator client {\n  provider = "prisma-client"\n}\n\ndatasource db {\n  provider = "postgresql"\n}\n\n${blocks.join("\n\n")}\n`;
}

beforeEach(() => clearCodebaseContextCache());

describe("buildCodebaseContext (C1 / C4 / C7 / C8)", () => {
  test("never truncates the Prisma schema", async () => {
    const schema = bigSchema(80);
    expect(schema.length).toBeGreaterThan(8_000);
    const { sandbox } = makeFakeSandbox({ files: { "prisma/schema.prisma": schema, "src/app/page.tsx": "export default function P() {}" } });
    const ctx = await buildCodebaseContext(sandbox, "add a pricing page", 4_000);
    expect(ctx).toContain(schema.trim());
    expect(ctx).toContain("model Model79 {");
    expect(ctx.endsWith("</codebase_context>")).toBe(true);
  });

  test("includes top-ranked small files whole and ranks path hits above body hits", async () => {
    const pricingLib = `export function applyDiscount(price: number) {\n  return price * 0.9;\n}\n// line 4\n// line 5\n// line 6\n// line 7 tail-of-file-marker\n`;
    const { sandbox } = makeFakeSandbox({
      files: {
        "src/lib/pricing.ts": pricingLib,
        "src/components/Footer.tsx": "export function Footer() { return <footer>price list</footer>; }\n",
        "src/components/Unrelated.tsx": "export function Unrelated() { return null; }\n",
        "src/lib/huge-pricing.ts": `export const x = 1;\n${"// pricing pricing\n".repeat(600)}`,
      },
    });
    const ctx = await buildCodebaseContext(sandbox, "Change the pricing discount");
    expect(ctx).toContain('<file path="src/lib/pricing.ts">');
    expect(ctx).toContain("tail-of-file-marker");
    expect(ctx).not.toMatch(/\d+ \| /);
    const pricingIdx = ctx.indexOf('<file path="src/lib/pricing.ts">');
    const footerIdx = ctx.indexOf('<file path="src/components/Footer.tsx">');
    expect(footerIdx === -1 || pricingIdx < footerIdx).toBe(true);
    expect(ctx).not.toContain('<file path="src/components/Unrelated.tsx">');
    // Files above the size cap are listed in the index but never included whole.
    expect(ctx).not.toContain('<file path="src/lib/huge-pricing.ts">');
    expect(ctx).toContain("- src/lib/huge-pricing.ts [server]");
  });

  test("tight budgets cut on entry boundaries and always close tags", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 60; i++) {
      files[`src/components/Widget${i}.tsx`] = `export function Widget${i}() { return <div>orders ${i}</div>; }\n`;
    }
    const { sandbox } = makeFakeSandbox({ files });
    for (const max of [1_200, 2_500, 6_000]) {
      clearCodebaseContextCache();
      const ctx = await buildCodebaseContext(sandbox, "orders widget", { maxChars: max });
      expect(ctx.length).toBeLessThanOrEqual(max);
      expect(ctx.endsWith("</codebase_context>")).toBe(true);
      const opens = (ctx.match(/<file path=/g) ?? []).length;
      const closes = (ctx.match(/<\/file>/g) ?? []).length;
      expect(opens).toBe(closes);
      expect(ctx).toContain("</module_index>");
      for (const line of ctx.split("\n").filter((l) => l.startsWith("- src/"))) {
        expect(line).toMatch(/^- src\/components\/Widget\d+\.tsx \[server\] \| exports: Widget\d+$/);
      }
      if ((ctx.match(/<relevant_code_excerpts/g) ?? []).length > 0) {
        expect(ctx).toContain("</relevant_code_excerpts>");
      }
    }
  });

  test("reads files in one batch when readFiles exists", async () => {
    const { sandbox, calls } = makeFakeSandbox({
      batch: true,
      files: {
        "prisma/schema.prisma": bigSchema(2),
        "src/app/page.tsx": "export default function P() {}",
        "src/lib/a.ts": "export const a = 1;",
      },
    });
    await buildCodebaseContext(sandbox, "anything");
    expect(calls.readFiles).toHaveLength(1);
    expect(calls.readFile).toHaveLength(0);
  });

  test("caches by sandbox + cacheKey + keywords, and not without a cacheKey", async () => {
    const { sandbox, files } = makeFakeSandbox({ files: { "src/lib/orders.ts": "export const orders = [];" } });
    let listCalls = 0;
    const origList = sandbox.listFiles.bind(sandbox);
    (sandbox as unknown as { listFiles: () => Promise<string[]> }).listFiles = async () => {
      listCalls++;
      return origList();
    };

    const a = await buildCodebaseContext(sandbox, "show orders", { cacheKey: "abc123" });
    const b = await buildCodebaseContext(sandbox, "Show the orders", { cacheKey: "abc123" });
    expect(b).toBe(a);
    expect(listCalls).toBe(1);

    files.set("src/lib/orders.ts", "export const orders = ['changed'];");
    const c = await buildCodebaseContext(sandbox, "show orders", { cacheKey: "def456" });
    expect(listCalls).toBe(2);
    expect(c).toContain("changed");

    await buildCodebaseContext(sandbox, "show orders");
    await buildCodebaseContext(sandbox, "show orders");
    expect(listCalls).toBe(4);
  });

  test("extractPromptKeywords stays exported and keeps prompt order", () => {
    expect(extractPromptKeywords("Update pricing logic: price discount")).toEqual(["pricing", "price", "discount"]);
  });
});

describe("readSandboxFiles", () => {
  test("falls back to readFile and returns null for missing files", async () => {
    const { sandbox, calls } = makeFakeSandbox({ files: { "a.ts": "A" } });
    expect(await readSandboxFiles(sandbox, ["a.ts", "b.ts"])).toEqual([
      { path: "a.ts", content: "A" },
      { path: "b.ts", content: null },
    ]);
    expect(calls.readFile).toEqual(["a.ts", "b.ts"]);
  });
});

describe("toModelFileList (C5)", () => {
  test("drops lock files, docs, generated output and excess binary assets", () => {
    const images = Array.from({ length: 30 }, (_, i) => `public/img${i}.png`);
    const out = toModelFileList([
      "package.json",
      "package-lock.json",
      "bun.lock",
      "docs/GUIDE.md",
      "src/generated/prisma/client.ts",
      "tsconfig.tsbuildinfo",
      "next-env.d.ts",
      "src/app/page.tsx",
      ".gitignore",
      "AGENTS.md",
      ...images,
    ]);
    expect(out.slice(0, 4)).toEqual(["package.json", "src/app/page.tsx", ".gitignore", "AGENTS.md"]);
    expect(out.filter((p) => p.endsWith(".png"))).toHaveLength(20);
    expect(out).not.toContain("package-lock.json");
    expect(out).not.toContain("docs/GUIDE.md");
  });
});

describe("diffPrismaModels (C1)", () => {
  test("reports removed and added model names, ignoring comments and whitespace", () => {
    const current = `// model Ghost {}\nmodel User {\n  id String @id\n}\nmodel   Order{\n id String @id\n}\n/* model Old { } */\nenum Role { A }\n`;
    const planned = `model User {\n  id String @id\n  email String\n}\n\nmodel Invoice {\n  id String @id\n}\n`;
    expect(diffPrismaModels(current, planned)).toEqual({ removed: ["Order"], added: ["Invoice"] });
    expect(diffPrismaModels(current, current)).toEqual({ removed: [], added: [] });
  });
});
