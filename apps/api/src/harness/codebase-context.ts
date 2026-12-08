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

/** Most source files read for one digest (one batch read). */
const MAX_SOURCE_FILES = 150;
/** Files larger than this are never included whole; they still appear in the module index. */
const WHOLE_FILE_MAX_CHARS = 8_000;
/** Upper bound for the module index section, cut on entry boundaries. */
const MODULE_INDEX_MAX_CHARS = 4_800;
const CACHE_MAX_ENTRIES = 16;
/** Contract 2: the VPS read-many endpoint accepts at most 500 paths. */
const READ_BATCH_SIZE = 500;

export interface ModuleIndexEntry {
  path: string;
  runtime: "client" | "server";
  exports: string[];
  apiCalls: string[];
  prismaModels: string[];
}

type BatchReader = {
  readFiles?: (relPaths: string[]) => Promise<Array<{ path: string; content: string | null }>>;
};

/**
 * Reads many text files in as few sandbox round trips as possible. Uses
 * `sandbox.readFiles` when the provider has it and falls back to per-file
 * `readFile` otherwise (older providers, test fakes). Missing or unreadable
 * files come back as `content: null`, in input order.
 */
export async function readSandboxFiles(
  sandbox: Pick<SandboxInstance, "readFile"> & BatchReader,
  paths: string[],
): Promise<Array<{ path: string; content: string | null }>> {
  if (paths.length === 0) return [];
  if (typeof sandbox.readFiles === "function") {
    try {
      const out: Array<{ path: string; content: string | null }> = [];
      for (let i = 0; i < paths.length; i += READ_BATCH_SIZE) {
        const chunk = paths.slice(i, i + READ_BATCH_SIZE);
        const res = await sandbox.readFiles(chunk);
        const byPath = new Map(res.map((r) => [r.path, r.content]));
        for (const p of chunk) out.push({ path: p, content: byPath.get(p) ?? null });
      }
      return out;
    } catch {
      // Fall through to per-file reads (e.g. an agent without the batch endpoint).
    }
  }
  return Promise.all(
    paths.map(async (path) => ({
      path,
      content: await sandbox.readFile(path).catch(() => null),
    })),
  );
}

/**
 * Extracts concise domain keywords from a prompt so relevant files in the
 * sandbox can be ranked for the planner and coder.
 */
export function extractPromptKeywords(prompt: string, maxKeywords = 12): string[] {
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

/** Crude stem so "pricing" matches "price" / "prices" and "orders" matches "order". */
function matchStem(keyword: string): string {
  if (keyword.length > 5) {
    const stripped = keyword.replace(/(?:ing|ies|es|ed|s)$/, "");
    if (stripped.length >= 4) return stripped;
  }
  return keyword;
}

function countOccurrences(haystack: string, needle: string, cap: number): number {
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1 && count < cap) {
    count++;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

/** Path hits weigh more than body hits; body hits are capped per keyword. */
function scoreFile(path: string, content: string, stems: string[]): number {
  const lowerPath = path.toLowerCase();
  const lowerBody = content.toLowerCase();
  let score = 0;
  for (const stem of stems) {
    if (lowerPath.includes(stem)) score += 6;
    score += countOccurrences(lowerBody, stem, 5);
  }
  return score;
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

/** Joins whole entries until `maxChars` would be exceeded; never splits an entry. */
function takeWholeEntries(
  entries: string[],
  maxChars: number,
  separator: string,
): { text: string; taken: number } {
  const kept: string[] = [];
  let used = 0;
  for (const entry of entries) {
    const cost = entry.length + (kept.length > 0 ? separator.length : 0);
    if (used + cost > maxChars) break;
    kept.push(entry);
    used += cost;
  }
  return { text: kept.join(separator), taken: kept.length };
}

const contextCache = new Map<string, string>();

/** Test hook. */
export function clearCodebaseContextCache(): void {
  contextCache.clear();
}

function cacheGet(key: string): string | undefined {
  const hit = contextCache.get(key);
  if (hit !== undefined) {
    contextCache.delete(key);
    contextCache.set(key, hit);
  }
  return hit;
}

function cacheSet(key: string, value: string): void {
  contextCache.delete(key);
  contextCache.set(key, value);
  while (contextCache.size > CACHE_MAX_ENTRIES) {
    const oldest = contextCache.keys().next().value;
    if (oldest === undefined) break;
    contextCache.delete(oldest);
  }
}

function fileRank(p: string): number {
  return p.startsWith("src/app/api/")
    ? 0
    : p.startsWith("src/lib/")
      ? 1
      : p.startsWith("src/components/")
        ? 2
        : 3;
}

/**
 * Builds a read-only digest of the current sandbox codebase for follow-up
 * planning and coding: the full Prisma schema (never truncated), a one-line
 * module index, and the top keyword-ranked source files included whole.
 * Never reads `.env*` files. Character caps cut on entry boundaries and every
 * opened tag is closed. The schema is always included in full, so the result
 * can exceed `maxChars` when the schema alone is larger.
 *
 * With `cacheKey` (e.g. the current checkpoint hash) results are cached per
 * sandbox + cacheKey + prompt keywords; without it nothing is cached.
 */
export async function buildCodebaseContext(
  sandbox: SandboxInstance,
  prompt: string,
  opts?: number | { maxChars?: number; cacheKey?: string },
): Promise<string> {
  const maxChars = (typeof opts === "number" ? opts : opts?.maxChars) ?? 14_000;
  const cacheKey = typeof opts === "object" ? opts.cacheKey : undefined;
  const keywords = extractPromptKeywords(prompt);

  const fullKey = cacheKey
    ? [sandbox.id, cacheKey, String(maxChars), [...keywords].sort().join(",")].join("\u0000")
    : undefined;
  if (fullKey) {
    const hit = cacheGet(fullKey);
    if (hit !== undefined) return hit;
  }

  const allFiles = await sandbox.listFiles().catch(() => [] as string[]);
  // Pure numbers ("100") would rank any file with that literal; keep them out of scoring.
  const stems = Array.from(new Set(keywords.filter((k) => /[a-z]/.test(k)).map(matchStem)));
  const srcFiles = allFiles
    .filter((p) => p.startsWith("src/") && !p.startsWith("src/generated/") && SOURCE_EXT_RE.test(p))
    .sort((a, b) => {
      // Files whose path matches a keyword are read first, so the cap never drops them.
      const pathHits = (p: string) => stems.filter((s) => p.toLowerCase().includes(s)).length;
      return pathHits(b) - pathHits(a) || fileRank(a) - fileRank(b) || a.localeCompare(b);
    })
    .slice(0, MAX_SOURCE_FILES);

  const hasSchema = allFiles.includes("prisma/schema.prisma");
  const readPaths = hasSchema ? ["prisma/schema.prisma", ...srcFiles] : srcFiles;
  const read = await readSandboxFiles(sandbox, readPaths).catch(
    () => [] as Array<{ path: string; content: string | null }>,
  );
  const contentByPath = new Map(read.map((r) => [r.path, r.content]));

  const sections: string[] = [];

  const schema = hasSchema ? (contentByPath.get("prisma/schema.prisma") ?? "").trim() : "";
  if (schema) {
    sections.push(`<prisma_schema>\n${schema}\n</prisma_schema>`);
  }

  const loadedFiles: Array<{ path: string; content: string }> = [];
  for (const path of srcFiles) {
    const content = contentByPath.get(path);
    if (typeof content === "string") loadedFiles.push({ path, content });
  }
  // The index reads best in a stable order: API routes, lib, components, the rest.
  const indexOrder = [...loadedFiles].sort(
    (a, b) => fileRank(a.path) - fileRank(b.path) || a.path.localeCompare(b.path),
  );

  const wrapperOverhead = "<codebase_context>\n\n</codebase_context>".length;
  let remaining = maxChars - wrapperOverhead - sections.reduce((n, s) => n + s.length + 2, 0);

  if (indexOrder.length > 0 && remaining > 200) {
    const openTag = "<module_index>\n";
    const closeTag = "\n</module_index>";
    const lines = indexOrder.map((f) => formatModuleLine(summarizeSourceModule(f.path, f.content)));
    const moreLineReserve = 40;
    const indexBudget =
      Math.min(MODULE_INDEX_MAX_CHARS, Math.floor(remaining * 0.45)) -
      openTag.length -
      closeTag.length -
      moreLineReserve;
    const { text, taken } = takeWholeEntries(lines, Math.max(0, indexBudget), "\n");
    const omitted = lines.length - taken;
    const body = omitted > 0 ? `${text}${text ? "\n" : ""}- ... (${omitted} more files)` : text;
    const section = `${openTag}${body}${closeTag}`;
    sections.push(section);
    remaining -= section.length + 2;
  }

  if (stems.length > 0 && loadedFiles.length > 0) {
    const ranked = loadedFiles
      .filter((f) => f.content.length <= WHOLE_FILE_MAX_CHARS)
      .map((f) => ({ ...f, score: scoreFile(f.path, f.content, stems) }))
      .filter((f) => f.score > 0)
      .sort((a, b) => b.score - a.score || a.content.length - b.content.length);

    const openTag = `<relevant_code_excerpts keywords="${keywords.join(", ")}" whole_files="true">\n`;
    const closeTag = "\n</relevant_code_excerpts>";
    let budget = remaining - openTag.length - closeTag.length;
    const blocks: string[] = [];
    for (const file of ranked) {
      const block = `<file path="${file.path}">\n${file.content.replace(/\s+$/, "")}\n</file>`;
      const cost = block.length + (blocks.length > 0 ? 2 : 0);
      // Skip files that do not fit, but keep trying smaller lower-ranked ones.
      if (cost > budget) continue;
      blocks.push(block);
      budget -= cost;
    }
    if (blocks.length > 0) {
      sections.push(`${openTag}${blocks.join("\n\n")}${closeTag}`);
    }
  }

  const result =
    sections.length === 0 ? "" : `<codebase_context>\n${sections.join("\n\n")}\n</codebase_context>`;
  if (fullKey) cacheSet(fullKey, result);
  return result;
}

const LOCK_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "npm-shrinkwrap.json",
]);
const BINARY_ASSET_RE =
  /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|mp3|mp4|webm|mov|wav|ogg|pdf|zip|gz|tar)$/i;
const MAX_BINARY_ASSETS_LISTED = 20;

/**
 * Filters a sandbox file list down to what is useful to show a model: drops lock
 * files, `docs/**`, generated output and build artefacts, and lists at most
 * a fixed number of binary assets.
 */
export function toModelFileList(files: string[]): string[] {
  const out: string[] = [];
  let binaryCount = 0;
  for (const raw of files) {
    const p = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    const base = p.split("/").pop() ?? p;
    if (LOCK_FILES.has(base)) continue;
    if (p.startsWith("docs/")) continue;
    if (p.startsWith("src/generated/")) continue;
    if (/^(?:node_modules|\.next|\.git)(?:\/|$)/.test(p)) continue;
    if (base.endsWith(".tsbuildinfo") || base === "next-env.d.ts") continue;
    if (BINARY_ASSET_RE.test(base)) {
      binaryCount++;
      if (binaryCount > MAX_BINARY_ASSETS_LISTED) continue;
    }
    out.push(p);
  }
  return out;
}

function prismaModelNames(schema: string): string[] {
  const stripped = schema.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const names: string[] = [];
  for (const m of stripped.matchAll(/(?:^|\n)\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g)) {
    if (m[1] && !names.includes(m[1])) names.push(m[1]);
  }
  return names;
}

/** Compares `model X { ... }` blocks of two Prisma schemas by name. */
export function diffPrismaModels(
  currentSchema: string,
  plannedSchema: string,
): { removed: string[]; added: string[] } {
  const current = prismaModelNames(currentSchema);
  const planned = prismaModelNames(plannedSchema);
  return {
    removed: current.filter((n) => !planned.includes(n)),
    added: planned.filter((n) => !current.includes(n)),
  };
}
