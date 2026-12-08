import { describe, expect, test } from "bun:test";
import {
  autoFixUiPolicy,
  scanAntiLegacyAndSecrets,
  validateSourceFileUiPolicy,
  validateToolWritePolicy,
} from "../harness/guardrails";

const PAGE = "src/app/page.tsx";

describe("UI policy: typographic symbols are not emoji (TL2)", () => {
  test("©, ®, ™, arrows, check marks and dashes pass the gate", () => {
    const content =
      'export default function F() { return <footer className="text-[var(--app-muted)]">© 2026 Acme® Widgets™ — Next → ✓ ✔ ★ ↗ • ⌘K</footer>; }\n';
    expect(validateSourceFileUiPolicy(PAGE, content)).toEqual([]);
    expect(validateToolWritePolicy(PAGE, "<footer>© 2026 Acme</footer>")).toEqual([]);
    expect(autoFixUiPolicy(PAGE, content)).toEqual({ content, fixes: [] });
  });

  test("real emoji are still flagged", () => {
    for (const e of ["🚀", "✨", "❤️", "👍🏽", "🇺🇸", "👨‍👩‍👧", "1️⃣", "©️"]) {
      expect(validateSourceFileUiPolicy(PAGE, `<p>Hi ${e}</p>`).map((v) => v.rule)).toContain("no-emoji-in-code");
    }
  });
});

describe("autoFixUiPolicy", () => {
  test("keeps ©, removes emoji and tidies spacing", () => {
    const { content, fixes } = autoFixUiPolicy(PAGE, "<p>✨ Hello 🚀</p><footer>© 2026 Acme 👨‍👩‍👧 Inc ©️</footer>");
    expect(content).toBe("<p>Hello</p><footer>© 2026 Acme Inc ©</footer>");
    expect(fixes.join(" ")).toContain("removed 3 emoji");
    expect(validateSourceFileUiPolicy(PAGE, content)).toEqual([]);
  });

  test("maps purple/violet/indigo/fuchsia classes to theme tokens or neutrals", () => {
    const input =
      '<div className="bg-indigo-600 hover:bg-purple-700/80 text-violet-600 border-fuchsia-400 ring-indigo-500 bg-violet-50 text-indigo-100 border-t-purple-200 shadow-indigo-500/40 focus:ring-offset-violet-300 fill-purple-500 text-[#7c3aed]" />';
    const { content, fixes } = autoFixUiPolicy(PAGE, input);
    expect(content).toContain("bg-[var(--app-primary)] hover:bg-[var(--app-primary)]/80");
    expect(content).toContain("text-[var(--app-primary)]");
    expect(content).toContain("border-[var(--app-border)]");
    expect(content).toContain("ring-[var(--app-primary)]");
    expect(content).toContain("bg-[var(--app-surface)]");
    expect(content).toContain("text-zinc-100");
    expect(content).toContain("border-t-[var(--app-border)]");
    expect(content).toContain("shadow-zinc-500/40");
    expect(content).toContain("focus:ring-offset-zinc-300");
    expect(content).toContain("fill-[var(--app-primary)]");
    expect(content).not.toMatch(/purple|violet|indigo|fuchsia|#7c3aed/);
    expect(fixes.some((f) => f.includes("bg-indigo-600 -> bg-[var(--app-primary)]"))).toBe(true);
    expect(validateSourceFileUiPolicy(PAGE, content)).toEqual([]);
  });

  test("replaces purple hex values outside Tailwind brackets with a neutral", () => {
    const { content } = autoFixUiPolicy("src/app/globals.css", ":root { --brand: #7c3aed; }\n.btn { color: #8b5cf6; background: #2563eb; }\n");
    expect(content).toBe(":root { --brand: #475569; }\n.btn { color: #475569; background: #2563eb; }\n");
  });

  test("replaces Tailwind and CSS gradients with solid token surfaces", () => {
    const input = [
      '<section className="bg-gradient-to-r from-purple-600 to-indigo-600 text-white">Hero</section>',
      '<div className="bg-linear-to-b from-zinc-50 to-white" />',
      '<div style={{ backgroundImage: "linear-gradient(90deg, rgba(0,0,0,.2), #fff), radial-gradient(circle at 50% 0%, red, blue)" }} />',
    ].join("\n");
    const { content, fixes } = autoFixUiPolicy(PAGE, input);
    expect(content).toContain('className="bg-[var(--app-primary)] from-[var(--app-primary)] to-[var(--app-primary)] text-white"');
    expect(content).toContain('className="bg-[var(--app-surface)] from-zinc-50 to-white"');
    expect(content).toContain('style={{ background: "var(--app-surface)" }}');
    expect(fixes.some((f) => f.includes("gradient"))).toBe(true);
    expect(validateSourceFileUiPolicy(PAGE, content)).toEqual([]);
  });

  test("CSS file gradients become a solid background", () => {
    const { content } = autoFixUiPolicy(
      "src/app/globals.css",
      ".hero { background-image: linear-gradient(to right, #111, #222); }\n",
    );
    expect(content).toBe(".hero { background: var(--app-surface); }\n");
  });

  test("policy flags switch each fix off", () => {
    const input = '<div className="bg-gradient-to-r from-purple-600 to-indigo-600">Hi 🚀</div>';
    const keepAll = autoFixUiPolicy(PAGE, input, { allowEmojis: true, allowPurple: true, allowGradients: true });
    expect(keepAll).toEqual({ content: input, fixes: [] });

    const purpleOk = autoFixUiPolicy(PAGE, input, { allowPurple: true });
    expect(purpleOk.content).toContain("from-purple-600");
    expect(purpleOk.content).not.toContain("bg-gradient-to-r");
    expect(purpleOk.content).not.toContain("🚀");

    const gradientOk = autoFixUiPolicy(PAGE, input, { allowGradients: true, allowEmojis: true });
    expect(gradientOk.content).toContain("bg-gradient-to-r");
    expect(gradientOk.content).toContain("from-[var(--app-primary)]");
    expect(gradientOk.content).toContain("🚀");
  });

  test("only touches UI source files", () => {
    const input = "# Notes 🚀 bg-indigo-600";
    expect(autoFixUiPolicy("docs/notes.md", input)).toEqual({ content: input, fixes: [] });
    expect(autoFixUiPolicy("src/generated/prisma/client.ts", input)).toEqual({ content: input, fixes: [] });
  });

  test("fixed output always passes the Gate 0.5 scan with the same policy", () => {
    const samples = [
      'export default function H() { return <main className="min-h-screen bg-gradient-to-br from-violet-900 via-purple-800 to-fuchsia-700 text-indigo-50"><h1>Launch 🚀🔥</h1><p className="text-[#a855f7]">✨ Magic ✨</p></main>; }\n',
      ".card { background: conic-gradient(from 0deg, #7c3aed, #c026d3); border-color: #6d28d9; }\n",
      'const theme = { accent: "#9333ea", bg: "repeating-linear-gradient(45deg, #000 0 2px, #fff 2px 4px)" }; // 🎉\n',
    ];
    const paths = [PAGE, "src/app/cards.css", "src/lib/theme.ts"];
    samples.forEach((sample, i) => {
      const path = paths[i]!;
      expect(validateSourceFileUiPolicy(path, sample).length).toBeGreaterThan(0);
      const fixed = autoFixUiPolicy(path, sample);
      expect(fixed.fixes.length).toBeGreaterThan(0);
      const remaining = scanAntiLegacyAndSecrets([{ path, content: fixed.content }]);
      expect(remaining).toEqual([]);
    });
  });
});
