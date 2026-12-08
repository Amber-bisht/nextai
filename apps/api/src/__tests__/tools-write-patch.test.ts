import { beforeEach, describe, expect, test } from "bun:test";
import { posix } from "node:path";
import { assertSafePath } from "../harness/guardrails";
import { CODING_TOOLS, clearLucideExportsCache, executeCodingTool } from "../harness/tools";
import type { SandboxInstance } from "../infra/sandbox";

const LUCIDE_ESM = `import * as index from './icons/index.js';
export { index as icons };
export { default as ArrowRight, default as ArrowRightIcon, default as LucideArrowRight } from './icons/arrow-right.js';
export { default as CircleCheck, default as CheckCircle, default as CheckCircle2, default as CircleCheckIcon } from './icons/circle-check.js';
export { default as ShoppingCart, default as ShoppingCartIcon } from './icons/shopping-cart.js';
export { default as LayoutDashboard } from './icons/layout-dashboard.js';
export { default as House, default as Home } from './icons/house.js';
export { default as createLucideIcon } from './createLucideIcon.js';
export { default as Icon } from './Icon.js';
`;

interface FakeSandbox extends SandboxInstance {
  files: Map<string, string>;
  reads: string[];
  execCalls: string[][];
}

let counter = 0;

function makeSandbox(initial: Record<string, string> = {}, opts: { lucide?: string | null } = {}): FakeSandbox {
  const files = new Map(Object.entries(initial));
  const lucide = opts.lucide === undefined ? LUCIDE_ESM : opts.lucide;
  if (lucide !== null) files.set("node_modules/lucide-react/dist/esm/lucide-react.js", lucide);
  const reads: string[] = [];
  const execCalls: string[][] = [];
  const key = (p: string) => posix.relative("/workspace", assertSafePath("/workspace", p, { allowProtected: true }));
  const sandbox = {
    id: `fake-${++counter}`,
    files,
    reads,
    execCalls,
    async readFile(p: string) {
      reads.push(p);
      const k = key(p);
      const v = files.get(k);
      if (v === undefined) throw new Error(`ENOENT: ${k}`);
      return v;
    },
    async writeFile(p: string, content: string) {
      assertSafePath("/workspace", p);
      files.set(key(p), content);
    },
    async execArgv(argv: string[]) {
      execCalls.push(argv);
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false };
    },
  };
  return sandbox as unknown as FakeSandbox;
}

const run = (sb: SandboxInstance, name: string, args: unknown, policy = {}) =>
  executeCodingTool(sb, name, JSON.stringify(args), undefined, policy);

beforeEach(() => clearLucideExportsCache());

describe("writeFile policy pipeline (TL2)", () => {
  test("auto-fixes UI policy hits, writes the file and appends a Note", async () => {
    const sb = makeSandbox();
    const out = await run(sb, "writeFile", {
      path: "src/app/page.tsx",
      content: 'export default function P() { return <footer className="bg-indigo-600">© 2026 Acme 🚀</footer>; }\n',
    });
    expect(out.startsWith("Wrote src/app/page.tsx")).toBe(true);
    expect(out).toContain("Note: auto-fixed UI policy");
    expect(out).toContain("bg-indigo-600 -> bg-[var(--app-primary)]");
    expect(out).toContain("removed 1 emoji");
    expect(sb.files.get("src/app/page.tsx")).toBe(
      'export default function P() { return <footer className="bg-[var(--app-primary)]">© 2026 Acme</footer>; }\n',
    );
  });

  test("clean content gets no Note and keeps ©", async () => {
    const sb = makeSandbox();
    const out = await run(sb, "writeFile", { path: "src/app/page.tsx", content: "<footer>© 2026 Acme</footer>\n" });
    expect(out).toBe("Wrote src/app/page.tsx (29 chars)");
  });

  test("policy flags disable the fixes", async () => {
    const sb = makeSandbox();
    const content = '<div className="bg-gradient-to-r from-purple-600">Hi</div>\n';
    const out = await run(sb, "writeFile", { path: "src/app/page.tsx", content }, { allowPurple: true, allowGradients: true });
    expect(out).not.toContain("Note:");
    expect(sb.files.get("src/app/page.tsx")).toBe(content);
  });

  test("layout violations still reject the write", async () => {
    const sb = makeSandbox();
    const out = await run(sb, "writeFile", { path: "app/page.tsx", content: "export default function P() { return null; }\n" });
    expect(out.startsWith("Error: Guardrail blocked writing app/page.tsx")).toBe(true);
    expect(out).toContain("no-root-app-dir");
    expect(sb.files.has("app/page.tsx")).toBe(false);

    const traversal = await run(sb, "writeFile", { path: "src/../app/page.tsx", content: "x" });
    expect(traversal).toContain("no-root-app-dir");
  });

  test("content violations are written with a Gate 0.5 warning", async () => {
    const sb = makeSandbox();
    const content = '"use client";\nimport { useRouter } from "next/router";\nconst k = process.env.STRIPE_SECRET_KEY;\nexport default function P() { return null; }\n';
    const out = await run(sb, "writeFile", { path: "src/app/page.tsx", content });
    expect(out.startsWith("Wrote src/app/page.tsx")).toBe(true);
    expect(out).toContain("Warning: Gate 0.5 will fail until fixed:");
    expect(out).toContain("[no-next-router]");
    expect(out).toContain("[no-server-secret-in-client]");
    expect(sb.files.get("src/app/page.tsx")).toBe(content);
  });

  test("protected files and .git stay blocked through path tricks", async () => {
    const sb = makeSandbox();
    for (const path of ["src/../package.json", "Package.json", "src/../.git/config", "src/../AGENTS.md"]) {
      const out = await run(sb, "writeFile", { path, content: "{}" });
      expect(out.startsWith("Error:")).toBe(true);
    }
    expect(sb.files.has("package.json")).toBe(false);
  });
});

describe("lucide-react import check (T6)", () => {
  test("rejects unknown icon names with nearest suggestions and writes nothing", async () => {
    const sb = makeSandbox();
    const out = await run(sb, "writeFile", {
      path: "src/components/Nav.tsx",
      content: 'import { ArrowRight, Dashbord, ShoppingCartt } from "lucide-react";\nexport const x = 1;\n',
    });
    expect(out.startsWith("Error: lucide-react has no export named")).toBe(true);
    expect(out).toContain('"Dashbord"');
    expect(out).toContain("- Dashbord: did you mean LayoutDashboard");
    expect(out).toContain("- ShoppingCartt: did you mean ShoppingCart");
    expect(out).not.toContain("- ArrowRight");
    expect(out).toContain("Nothing was written to src/components/Nav.tsx");
    expect(sb.files.has("src/components/Nav.tsx")).toBe(false);
  });

  test("accepts real names, aliases and type imports; loads the export list once per sandbox", async () => {
    const sb = makeSandbox();
    const content =
      'import { ArrowRight as Go, CheckCircle2, Home, type LucideIcon } from "lucide-react";\nimport type { LucideProps } from "lucide-react";\nexport const icons: LucideIcon[] = [Go, CheckCircle2, Home];\n';
    expect((await run(sb, "writeFile", { path: "src/components/A.tsx", content })).startsWith("Wrote ")).toBe(true);
    expect((await run(sb, "writeFile", { path: "src/components/B.tsx", content })).startsWith("Wrote ")).toBe(true);
    expect(sb.reads.filter((p) => p.includes("lucide-react")).length).toBe(1);
  });

  test("skips the check when the export list cannot be loaded", async () => {
    const sb = makeSandbox({}, { lucide: null });
    const out = await run(sb, "writeFile", {
      path: "src/components/Nav.tsx",
      content: 'import { NotARealIcon } from "lucide-react";\n',
    });
    expect(out.startsWith("Wrote ")).toBe(true);
  });

  test("ignores non-TS files and files without lucide imports", async () => {
    const sb = makeSandbox();
    await run(sb, "writeFile", { path: "src/app/page.tsx", content: "export default function P() { return null; }\n" });
    await run(sb, "writeFile", { path: "docs/icons.md", content: 'import { Nope } from "lucide-react"' });
    expect(sb.reads.filter((p) => p.includes("lucide-react")).length).toBe(0);
  });
});

describe("applyPatch (TL6)", () => {
  const original = [
    "export function Card() {",
    "  return (",
    '    <div className="card">',
    "      <h2>Title</h2>",
    "      <p>Body</p>",
    "    </div>",
    "  );",
    "}",
    "",
  ].join("\n");

  test("single-edit form keeps working", async () => {
    const sb = makeSandbox({ "src/components/Card.tsx": original });
    const out = await run(sb, "applyPatch", { path: "src/components/Card.tsx", search: "<h2>Title</h2>", replace: "<h2>Hello</h2>" });
    expect(out).toBe("Patched src/components/Card.tsx");
    expect(sb.files.get("src/components/Card.tsx")).toContain("<h2>Hello</h2>");
  });

  test("applies several edits in order", async () => {
    const sb = makeSandbox({ "src/components/Card.tsx": original });
    const out = await run(sb, "applyPatch", {
      path: "src/components/Card.tsx",
      edits: [
        { search: "<h2>Title</h2>", replace: "<h2>Step one</h2>" },
        { search: "Step one", replace: "Step two" },
        { search: "<p>Body</p>", replace: "<p>Text</p>" },
      ],
    });
    expect(out).toBe("Patched src/components/Card.tsx (3 edits)");
    const after = sb.files.get("src/components/Card.tsx")!;
    expect(after).toContain("<h2>Step two</h2>");
    expect(after).toContain("<p>Text</p>");
  });

  test("is all-or-nothing when one edit fails", async () => {
    const sb = makeSandbox({ "src/components/Card.tsx": original });
    const out = await run(sb, "applyPatch", {
      path: "src/components/Card.tsx",
      edits: [
        { search: "<h2>Title</h2>", replace: "<h2>Changed</h2>" },
        { search: "<span>missing</span>", replace: "x" },
      ],
    });
    expect(out.startsWith("Error: edit 2: search block not found in src/components/Card.tsx")).toBe(true);
    expect(out).toContain("No edits were applied.");
    expect(sb.files.get("src/components/Card.tsx")).toBe(original);
  });

  test("falls back to whitespace-tolerant matching and re-indents the replacement", async () => {
    const sb = makeSandbox({ "src/components/Card.tsx": original });
    const out = await run(sb, "applyPatch", {
      path: "src/components/Card.tsx",
      search: "<h2>Title</h2>   \n<p>Body</p>\n",
      replace: "<h2>Title</h2>\n<p>New body</p>\n<p>Extra</p>\n",
    });
    expect(out.startsWith("Patched src/components/Card.tsx")).toBe(true);
    expect(out).toContain("whitespace-tolerant");
    expect(sb.files.get("src/components/Card.tsx")).toBe(
      [
        "export function Card() {",
        "  return (",
        '    <div className="card">',
        "      <h2>Title</h2>",
        "      <p>New body</p>",
        "      <p>Extra</p>",
        "    </div>",
        "  );",
        "}",
        "",
      ].join("\n"),
    );
  });

  test("whitespace-tolerant matching removes extra indentation from an over-indented search", async () => {
    const sb = makeSandbox({ "src/lib/a.ts": "function a() {\n  return 1;\n}\n" });
    const out = await run(sb, "applyPatch", {
      path: "src/lib/a.ts",
      search: "        return 1;",
      replace: "        const v = 2;\n        return v;",
    });
    expect(out.startsWith("Patched ")).toBe(true);
    expect(sb.files.get("src/lib/a.ts")).toBe("function a() {\n  const v = 2;\n  return v;\n}\n");
  });

  test("rejects ambiguous matches (exact and whitespace-tolerant)", async () => {
    const dup = "a();\n  b();\nc();\n    b();\n";
    const sb = makeSandbox({ "src/lib/d.ts": dup });
    const exact = await run(sb, "applyPatch", { path: "src/lib/d.ts", search: "b();", replace: "z();" });
    expect(exact).toContain("matched multiple locations");
    const fuzzy = await run(sb, "applyPatch", { path: "src/lib/d.ts", search: "b();  \n", replace: "z();\n" });
    expect(fuzzy.startsWith("Error:")).toBe(true);
    expect(fuzzy).toContain("2 locations");
    expect(sb.files.get("src/lib/d.ts")).toBe(dup);
  });

  test("validates argument shapes", async () => {
    const sb = makeSandbox({ "src/lib/a.ts": "x" });
    expect(await run(sb, "applyPatch", { path: "src/lib/a.ts", search: "x" })).toContain("invalid tool arguments");
    expect(await run(sb, "applyPatch", { path: "src/lib/a.ts" })).toContain("invalid tool arguments");
    expect(
      await run(sb, "applyPatch", { path: "src/lib/a.ts", search: "x", replace: "y", edits: [{ search: "x", replace: "y" }] }),
    ).toContain("invalid tool arguments");
    expect(await run(sb, "applyPatch", { path: "src/lib/a.ts", edits: [] })).toContain("invalid tool arguments");
  });

  test("patched content goes through the UI auto-fixer", async () => {
    const sb = makeSandbox({ "src/app/page.tsx": '<div className="bg-white">Hi</div>\n' });
    const out = await run(sb, "applyPatch", { path: "src/app/page.tsx", search: "bg-white", replace: "bg-violet-600" });
    expect(out.startsWith("Patched src/app/page.tsx")).toBe(true);
    expect(out).toContain("Note: auto-fixed UI policy");
    expect(sb.files.get("src/app/page.tsx")).toBe('<div className="bg-[var(--app-primary)]">Hi</div>\n');
  });

  test("tool schema advertises the edits form", () => {
    const def = CODING_TOOLS.find((t) => t.function.name === "applyPatch")!;
    const params = def.function.parameters as { required: string[]; properties: Record<string, unknown> };
    expect(params.required).toEqual(["path"]);
    expect(Object.keys(params.properties).sort()).toEqual(["edits", "path", "replace", "search"]);
  });
});

describe("runTypecheck", () => {
  test("calls the local tsc binary directly", async () => {
    const sb = makeSandbox();
    expect(await run(sb, "runTypecheck", {})).toBe("TypeScript check passed (0 errors).");
    expect(sb.execCalls[0]).toEqual(["./node_modules/.bin/tsc", "--noEmit", "--pretty", "false"]);
  });
});
