import type { SandboxInstance } from "../infra/sandbox";

const SOURCE_EXT_RE = /\.(ts|tsx|js|jsx)$/i;

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "your", "our", "you",
  "add", "make", "create", "update", "change", "edit", "fix", "remove", "delete",
  "use", "using", "via", "api", "app", "page", "route", "file", "code", "logic",
  "new", "old", "also", "then", "when", "where", "what", "how", "should", "need",
  "want", "like", "have", "has", "been", "being", "will", "would", "could", "can",
  "option", "feature", "support", "show", "display", "keep", "save", "data",
]);

export interface ModuleIndexEntry {
  path: string;
  runtime: "client" | "server";
  exports: string[];
  apiCalls: string[];
  prismaModels: string[];
}

/**
 * Extracts concise domain keywords from a prompt so relevant lines in existing
 * sandbox files can be surfaced to the planner and coder without dumping whole files.
 */
export function extractPromptKeywords(prompt: string, maxKeywords = 8): string[] {
  const tokens = prompt
    .toLowerCase()
    .replace(/[^a-z0-9_/-]+/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^\/+|\/+$/g, ""))
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!seen.has(token)) {
      seen.add(token);
      unique.push(token);
      if (unique.length >= maxKeywords) break;
    }
  }
  return unique;
}

function summarizeSourceModule(path: string, content: string): ModuleIndexEntry {
  const trimmedHead = content.replace(/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)+/, "");
  const isClient = /^["']use client["']\s*;?/.test(trimmedHead);

  const exportNames = new Set<string>();
  for (const m of content.matchAll(
    /export\s+(?:default\s+)?(?:async\s+)?(?:function|const|let|class|type|interface)\s+([A-Za-z0-9_]+)/g,
  )) {
    if (m[1]) exportNames.add(m[1]);
  }
  if (/export\s+default\s+function\s*\(/.test(content) && exportNames.size === 0) {
    exportNames.add("default");
  }

  const apiCalls = new Set<string>();
  for (const m of content.matchAll(/["'`](\/api\/[A-Za-z0-9_./${}-]+)["'`]/g)) {
    if (m[1]) apiCalls.add(m[1]);
  }

  const prismaModels = new Set<string>();
  for (const m of content.matchAll(/getPrisma\(\)\s*\.\s*([a-zA-Z0-9_]+)/g)) {
    if (m[1]) prismaModels.add(m[1]);
  }

  return {
    path,
    runtime: isClient ? "client" : "server",
    exports: Array.from(exportNames).slice(0, 8),
    apiCalls: Array.from(apiCalls).slice(0, 6),
    prismaModels: Array.from(prismaModels).slice(0, 6),
  };
}

function formatModuleLine(entry: ModuleIndexEntry): string {
  const parts = [`- ${entry.path} [${entry.runtime}]`];
  if (entry.exports.length > 0) parts.push(`exports: ${entry.exports.join(", ")}`);
  if (entry.prismaModels.length > 0) parts.push(`prisma: ${entry.prismaModels.join(", ")}`);
  if (entry.apiCalls.length > 0) parts.push(`calls: ${entry.apiCalls.join(", ")}`);
  return parts.join(" | ");
}

/**
 * Builds a bounded, read-only digest of the current sandbox codebase for follow-up
 * planning (`iterate` / `replan`) so the planner targets actual existing files and
 * preserves Prisma models instead of guessing filenames or duplicating logic.
 * Never reads `.env*` files.
 */
export async function buildCodebaseContext(
  sandbox: SandboxInstance,
  prompt: string,
  maxChars = 14_000,
): Promise<string> {
  const allFiles = await sandbox.listFiles().catch(() => [] as string[]);
  const srcFiles = allFiles.filter(
    (p) => p.startsWith("src/") && !p.startsWith("src/generated/") && SOURCE_EXT_RE.test(p),
  );

  // Prioritize API routes & lib files first so core backend logic is always indexed
  const orderedSrc = [...srcFiles].sort((a, b) => {
    const rank = (p: string) =>
      p.startsWith("src/app/api/") ? 0 : p.startsWith("src/lib/") ? 1 : p.startsWith("src/components/") ? 2 : 3;
    return rank(a) - rank(b) || a.localeCompare(b);
  });

  const sections: string[] = [];

  if (allFiles.includes("prisma/schema.prisma")) {
    const schema = await sandbox.readFile("prisma/schema.prisma").catch(() => "");
    if (schema.trim()) {
      sections.push(`<prisma_schema>\n${schema.trim().slice(0, 3200)}\n</prisma_schema>`);
    }
  }

  const loadedFiles: Array<{ path: string; content: string }> = [];
  for (const path of orderedSrc.slice(0, 45)) {
    const content = await sandbox.readFile(path).catch(() => null);
    if (content !== null) {
      loadedFiles.push({ path, content });
    }
  }

  if (loadedFiles.length > 0) {
    const indexLines = loadedFiles.map((f) => formatModuleLine(summarizeSourceModule(f.path, f.content)));
    sections.push(`<module_index>\n${indexLines.join("\n").slice(0, 4800)}\n</module_index>`);
  }

  const keywords = extractPromptKeywords(prompt);
  if (keywords.length > 0 && loadedFiles.length > 0) {
    const excerptBlocks: string[] = [];
    let excerptChars = 0;
    const maxExcerptChars = Math.max(2500, maxChars - sections.join("\n\n").length - 400);

    for (const file of loadedFiles) {
      if (excerptChars >= maxExcerptChars) break;
      const lines = file.content.split("\n");
      const matchedRanges: Array<[number, number]> = [];

      for (let i = 0; i < lines.length; i++) {
        const lower = lines[i]!.toLowerCase();
        if (keywords.some((kw) => lower.includes(kw))) {
          const start = Math.max(0, i - 2);
          const end = Math.min(lines.length - 1, i + 2);
          const prev = matchedRanges[matchedRanges.length - 1];
          if (prev && start <= prev[1] + 1) {
            prev[1] = Math.max(prev[1], end);
          } else {
            matchedRanges.push([start, end]);
          }
          if (matchedRanges.length >= 3) break;
        }
      }

      if (matchedRanges.length > 0) {
        const snippets = matchedRanges.map(([s, e]) =>
          lines
            .slice(s, e + 1)
            .map((line, idx) => `${s + idx + 1} | ${line.slice(0, 160)}`)
            .join("\n"),
        );
        const block = `--- ${file.path} ---\n${snippets.join("\n...\n")}`;
        if (excerptChars + block.length <= maxExcerptChars) {
          excerptBlocks.push(block);
          excerptChars += block.length + 2;
        }
      }
    }

    if (excerptBlocks.length > 0) {
      sections.push(
        `<relevant_code_excerpts keywords="${keywords.join(", ")}">\n${excerptBlocks.join("\n\n")}\n</relevant_code_excerpts>`,
      );
    }
  }

  if (sections.length === 0) return "";
  return `<codebase_context>\n${sections.join("\n\n")}\n</codebase_context>`.slice(0, maxChars);
}
