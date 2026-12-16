import { basename, posix } from "node:path";
import { z } from "zod";
import type { SandboxInstance } from "../infra/sandbox";
import { uploadSupabaseStorageObject } from "../infra/supabase";
import { generateImageBuffer, mimeTypeForAssetPath } from "./image-gen";
import {
  assertSafePackage,
  autoFixUiPolicy,
  normalizePrismaSchema,
  sanitizeAssetFilename,
  scanAntiLegacyAndSecrets,
  validateSourceWriteLayout,
  type GuardViolation,
  type UiGuardPolicy,
} from "./guardrails";
import type { ToolDefinition } from "./router";
import type { UploadedAsset } from "./run-types";

export interface ImageRegistryEntry {
  title: string;
  url: string;
}

export interface ToolExecutionContext {
  supabase?: { url: string; serviceRoleKey: string };
  defaultBucket?: string;
  uploadedAssetPaths?: Set<string>;
}

const IMAGE_REGISTRY_PATH = "public/assets/image.json";
const RASTER_EXT_RE = /\.(png|jpe?g|webp)$/i;

/**
 * Upserts `{ title, url }` into `public/assets/image.json` inside the sandbox
 * so components, seeders, and follow-up turns reuse verified static & Supabase Storage URLs.
 */
export async function upsertImageRegistryEntry(
  sandbox: SandboxInstance,
  entry: ImageRegistryEntry,
): Promise<ImageRegistryEntry[]> {
  let list: ImageRegistryEntry[] = [];
  try {
    const raw = await sandbox.readFile(IMAGE_REGISTRY_PATH);
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      list = parsed.filter(
        (item): item is ImageRegistryEntry =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as ImageRegistryEntry).title === "string" &&
          typeof (item as ImageRegistryEntry).url === "string",
      );
    }
  } catch {
    list = [];
  }

  const key = entry.title.trim().toLowerCase();
  const idx = list.findIndex((item) => item.title.trim().toLowerCase() === key);
  const cleanEntry = { title: entry.title.trim(), url: entry.url.trim() };
  if (idx >= 0) {
    list[idx] = cleanEntry;
  } else {
    list.push(cleanEntry);
  }
  await sandbox.writeFile(IMAGE_REGISTRY_PATH, `${JSON.stringify(list, null, 2)}\n`);
  return list;
}

/**
 * Places uploaded user assets into `public/assets/`, uploads them to the `brand-assets`
 * Supabase Storage bucket when credentials exist, and records `{ title, url }` in `public/assets/image.json`.
 */
export async function syncUploadedAssetsToSandboxAndStorage(params: {
  sandbox: SandboxInstance;
  assets: UploadedAsset[];
  runId: string;
  env: Record<string, string>;
  onWarning?: (msg: string) => void;
  onUploaded?: (filename: string, url: string) => void;
}): Promise<ImageRegistryEntry[]> {
  const entries: ImageRegistryEntry[] = [];
  const supaUrl = params.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const supaServiceKey = params.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  for (const [idx, asset] of params.assets.entries()) {
    const cleanName = sanitizeAssetFilename(asset.filename);
    const relPath = `public/assets/${cleanName}`;
    const buf = Buffer.from(asset.base64, "base64");
    await params.sandbox.writeFileBuffer(relPath, buf);

    const title =
      idx === 0 && /^logo\./i.test(cleanName)
        ? "brand logo"
        : cleanName.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ");
    let url = `/assets/${cleanName}`;
    if (supaUrl && supaServiceKey) {
      try {
        url = await uploadSupabaseStorageObject({
          supabaseUrl: supaUrl,
          serviceRoleKey: supaServiceKey,
          bucketName: "brand-assets",
          objectPath: `${params.runId}/${cleanName}`,
          data: buf,
          contentType: mimeTypeForAssetPath(cleanName),
        });
        params.onUploaded?.(cleanName, url);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        params.onWarning?.(`Supabase asset upload warning for "${cleanName}": ${msg}. Using ${url}.`);
      }
    }
    entries.push({ title, url });
    await upsertImageRegistryEntry(params.sandbox, { title, url });
  }
  return entries;
}

function sanitizeGeneratedFilename(raw: string, actualExt: "png" | "jpg" | "webp"): string {
  const base = basename(raw.replace(/\\/g, "/")).replace(/[^A-Za-z0-9._-]/g, "_");
  if (!base || base === "." || base === ".." || base.startsWith(".")) {
    throw new Error(`Invalid image filename "${raw}".`);
  }
  if (/\.svg$/i.test(base)) {
    throw new Error(`generateImage outputs raster assets (.png/.jpg/.webp), not SVG ("${base}").`);
  }
  if (!RASTER_EXT_RE.test(base)) {
    throw new Error(`Unsupported image extension "${base}". Expected .png, .jpg, .jpeg, or .webp.`);
  }
  const stem = base.replace(RASTER_EXT_RE, "");
  return `${stem}.${actualExt}`;
}

export interface PackageInstallOutcome {
  ok: boolean;
  packageName: string;
  usedLegacyPeerDeps: boolean;
  message: string;
}

/**
 * Installs an npm package inside the sandbox with `--ignore-scripts` and strict name guardrails.
 * Retries automatically with `--legacy-peer-deps` only on React 19 peer dependency (`ERESOLVE`) conflicts.
 */
export async function installValidatedPackage(
  sandbox: SandboxInstance,
  rawPkg: string,
  signal?: AbortSignal,
): Promise<PackageInstallOutcome> {
  const pkg = assertSafePackage(rawPkg);
  const first = await sandbox.execArgv(["npm", "install", "--ignore-scripts", "--", pkg], {
    timeoutMs: 60_000,
    signal,
  });
  if (first.exitCode === 0) {
    return { ok: true, packageName: pkg, usedLegacyPeerDeps: false, message: `Installed ${pkg}` };
  }

  const combinedErr = `${first.stdout}\n${first.stderr}`;
  const isPeerConflict = /\bERESOLVE\b|unable to resolve dependency tree|peer\s+react/i.test(
    combinedErr,
  );
  if (isPeerConflict) {
    const retry = await sandbox.execArgv(
      ["npm", "install", "--ignore-scripts", "--legacy-peer-deps", "--", pkg],
      { timeoutMs: 60_000, signal },
    );
    if (retry.exitCode === 0) {
      return {
        ok: true,
        packageName: pkg,
        usedLegacyPeerDeps: true,
        message: `Installed ${pkg} (with --legacy-peer-deps for React 19 peer compatibility)`,
      };
    }
    return {
      ok: false,
      packageName: pkg,
      usedLegacyPeerDeps: true,
      message: `npm install ${pkg} failed even with --legacy-peer-deps:\n${retry.stderr.slice(0, 800) || retry.stdout.slice(0, 800)}`,
    };
  }

  return {
    ok: false,
    packageName: pkg,
    usedLegacyPeerDeps: false,
    message: `npm install ${pkg} failed:\n${first.stderr.slice(0, 800) || first.stdout.slice(0, 800)}`,
  };
}

const MAX_READ_CHARS = 24_000;

function normalizeToolPath(relPath: string): string {
  const slashed = relPath.replace(/\\/g, "/");
  // Leave absolute paths alone so the sandbox path guard rejects them.
  return slashed.startsWith("/") ? slashed : posix.normalize(slashed);
}

function formatViolations(violations: GuardViolation[]): string {
  return violations.map((v) => `- [${v.rule}] ${v.message}`).join("\n");
}

const LAYOUT_RULES = new Set(["no-legacy-middleware", "no-pages-router", "no-root-app-dir", "no-root-source-dir"]);

type PreparedWrite =
  | { ok: true; content: string; trailer: string[] }
  | { ok: false; error: string };

/**
 * Shared policy pipeline for writeFile/applyPatch: a wrong directory rejects the write; UI policy
 * hits are fixed in place; unknown lucide icons reject the write; other Gate 0.5 content problems
 * are written anyway and reported so the model can patch a line instead of rewriting the file.
 */
async function prepareGuardedWrite(
  sandbox: SandboxInstance,
  relPath: string,
  content: string,
  uiPolicy: UiGuardPolicy | undefined,
  verb: "writing" | "patching",
  toolContext?: ToolExecutionContext,
): Promise<PreparedWrite> {
  const layout = validateSourceWriteLayout(relPath);
  if (layout.length > 0) {
    return { ok: false, error: `Error: Guardrail blocked ${verb} ${relPath}:\n${formatViolations(layout)}` };
  }

  const normLower = relPath.toLowerCase();
  if (
    normLower.startsWith("public/assets/") &&
    normLower.endsWith(".svg") &&
    !toolContext?.uploadedAssetPaths?.has(relPath)
  ) {
    return {
      ok: false,
      error: `Error: Do not hand-write SVG assets under public/assets/ (${relPath}). Call \`generateImage\` to create a Nano Banana PNG/JPG/WEBP asset instead.`,
    };
  }

  const fixed = autoFixUiPolicy(relPath, content, uiPolicy);
  let normalizedContent = fixed.content;
  let schemaFixed = false;
  if (relPath === "prisma/schema.prisma") {
    const schemaNormalized = normalizePrismaSchema(normalizedContent);
    if (schemaNormalized !== normalizedContent) {
      normalizedContent = schemaNormalized;
      schemaFixed = true;
    }
  }

  const lucideError = await checkLucideImports(sandbox, relPath, normalizedContent);
  if (lucideError) {
    return { ok: false, error: `Error: ${lucideError}\nNothing was written to ${relPath}.` };
  }

  const remaining = scanAntiLegacyAndSecrets([{ path: relPath, content: normalizedContent }], uiPolicy ?? {}).filter(
    (v) => !LAYOUT_RULES.has(v.rule),
  );
  const trailer: string[] = [];
  if (fixed.fixes.length > 0) {
    trailer.push(`Note: auto-fixed UI policy in ${relPath}: ${fixed.fixes.join("; ")}.`);
  }
  if (schemaFixed) {
    trailer.push(`Note: auto-formatted single-line generator/datasource block in ${relPath} to multi-line Prisma 7 format.`);
  }
  if (remaining.length > 0) {
    trailer.push(`Warning: Gate 0.5 will fail until fixed:\n${formatViolations(remaining)}`);
  }
  return { ok: true, content: normalizedContent, trailer };
}

type EditResult =
  | { ok: true; content: string; fuzzyEdits: number[] }
  | { ok: false; error: string };

function leadingWhitespace(line: string): string {
  return /^[ \t]*/.exec(line)?.[0] ?? "";
}

/**
 * Whole-line match that ignores trailing whitespace and leading indentation. Returns the
 * replaced content only when exactly one location matches.
 */
function applyWhitespaceTolerantEdit(
  content: string,
  search: string,
  replace: string,
): { content: string } | { matches: number } {
  const searchLines = search.replace(/\r\n/g, "\n").split("\n");
  const searchEndsWithNewline = searchLines.length > 1 && searchLines[searchLines.length - 1] === "";
  if (searchEndsWithNewline) searchLines.pop();
  while (searchLines.length > 0 && searchLines[0]!.trim() === "") searchLines.shift();
  while (searchLines.length > 0 && searchLines[searchLines.length - 1]!.trim() === "") searchLines.pop();
  if (searchLines.length === 0) return { matches: 0 };

  const lines = content.split("\n");
  const wanted = searchLines.map((l) => l.trim());
  const hits: number[] = [];
  for (let i = 0; i + wanted.length <= lines.length; i++) {
    let ok = true;
    for (let j = 0; j < wanted.length; j++) {
      if (lines[i + j]!.trim() !== wanted[j]) {
        ok = false;
        break;
      }
    }
    if (ok) hits.push(i);
  }
  if (hits.length !== 1) return { matches: hits.length };

  const start = hits[0]!;
  const end = start + wanted.length;
  // Shift the replacement by the indentation difference between the file and the search block.
  const firstSearch = searchLines.find((l) => l.trim() !== "") ?? "";
  const firstFile = lines.slice(start, end).find((l) => l.trim() !== "") ?? "";
  const searchIndent = leadingWhitespace(firstSearch);
  const fileIndent = leadingWhitespace(firstFile);
  let replaceLines = replace.replace(/\r\n/g, "\n").split("\n");
  if (searchEndsWithNewline && replaceLines.length > 1 && replaceLines[replaceLines.length - 1] === "") {
    replaceLines.pop();
  }
  if (fileIndent !== searchIndent) {
    if (fileIndent.startsWith(searchIndent)) {
      const extra = fileIndent.slice(searchIndent.length);
      replaceLines = replaceLines.map((l) => (l.trim() === "" ? l : `${extra}${l}`));
    } else if (searchIndent.startsWith(fileIndent)) {
      const drop = searchIndent.length - fileIndent.length;
      replaceLines = replaceLines.map((l) =>
        leadingWhitespace(l).length >= drop ? l.slice(drop) : l.trimStart(),
      );
    }
  }
  const next = [...lines.slice(0, start), ...(replace === "" ? [] : replaceLines), ...lines.slice(end)];
  return { content: next.join("\n") };
}

function normalizeInlineWhitespace(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

function applyNormalizedWhitespaceEdit(
  content: string,
  search: string,
  replace: string,
): { content: string } | { matches: number } {
  const searchLines = search.replace(/\r\n/g, "\n").split("\n");
  const searchEndsWithNewline = searchLines.length > 1 && searchLines[searchLines.length - 1] === "";
  if (searchEndsWithNewline) searchLines.pop();
  while (searchLines.length > 0 && searchLines[0]!.trim() === "") searchLines.shift();
  while (searchLines.length > 0 && searchLines[searchLines.length - 1]!.trim() === "") searchLines.pop();
  if (searchLines.length === 0) return { matches: 0 };

  const lines = content.split("\n");
  const wanted = searchLines.map(normalizeInlineWhitespace);
  const hits: number[] = [];
  for (let i = 0; i + wanted.length <= lines.length; i++) {
    let ok = true;
    for (let j = 0; j < wanted.length; j++) {
      if (normalizeInlineWhitespace(lines[i + j]!) !== wanted[j]) {
        ok = false;
        break;
      }
    }
    if (ok) hits.push(i);
  }
  if (hits.length !== 1) return { matches: hits.length };

  const start = hits[0]!;
  const end = start + wanted.length;
  const firstSearch = searchLines.find((l) => l.trim() !== "") ?? "";
  const firstFile = lines.slice(start, end).find((l) => l.trim() !== "") ?? "";
  const searchIndent = leadingWhitespace(firstSearch);
  const fileIndent = leadingWhitespace(firstFile);
  let replaceLines = replace.replace(/\r\n/g, "\n").split("\n");
  if (searchEndsWithNewline && replaceLines.length > 1 && replaceLines[replaceLines.length - 1] === "") {
    replaceLines.pop();
  }
  if (fileIndent !== searchIndent) {
    if (fileIndent.startsWith(searchIndent)) {
      const extra = fileIndent.slice(searchIndent.length);
      replaceLines = replaceLines.map((l) => (l.trim() === "" ? l : `${extra}${l}`));
    } else if (searchIndent.startsWith(fileIndent)) {
      const drop = searchIndent.length - fileIndent.length;
      replaceLines = replaceLines.map((l) =>
        leadingWhitespace(l).length >= drop ? l.slice(drop) : l.trimStart(),
      );
    }
  }
  const next = [...lines.slice(0, start), ...(replace === "" ? [] : replaceLines), ...lines.slice(end)];
  return { content: next.join("\n") };
}

function findNearestAnchorLine(content: string, search: string): number | null {
  const firstLine = search
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length >= 6);
  if (!firstLine) return null;
  const probe = firstLine.slice(0, 32);
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.includes(probe)) return i + 1;
  }
  return null;
}

function applyEdits(original: string, edits: Array<{ search: string; replace: string }>): EditResult {
  let content = original;
  const fuzzyEdits: number[] = [];
  for (let i = 0; i < edits.length; i++) {
    const { search, replace } = edits[i]!;
    const label = edits.length > 1 ? `edit ${i + 1}: ` : "";
    const firstIdx = content.indexOf(search);
    if (firstIdx !== -1) {
      if (content.indexOf(search, firstIdx + 1) !== -1) {
        return {
          ok: false,
          error: `${label}search block matched multiple locations in {path}. Include more surrounding context so the match is unique.`,
        };
      }
      content = content.slice(0, firstIdx) + replace + content.slice(firstIdx + search.length);
      continue;
    }
    const tolerant = applyWhitespaceTolerantEdit(content, search, replace);
    if ("content" in tolerant) {
      content = tolerant.content;
      fuzzyEdits.push(i + 1);
      continue;
    }
    if (tolerant.matches > 1) {
      return {
        ok: false,
        error: `${label}search block matched ${tolerant.matches} locations in {path} (ignoring whitespace). Include more surrounding context so the match is unique.`,
      };
    }
    const normalized = applyNormalizedWhitespaceEdit(content, search, replace);
    if ("content" in normalized) {
      content = normalized.content;
      fuzzyEdits.push(i + 1);
      continue;
    }
    const nearLine = findNearestAnchorLine(content, search);
    const hint = nearLine
      ? ` Closest matching anchor is near line ${nearLine}; call readFile({ path, startLine: ${Math.max(1, nearLine - 15)}, endLine: ${nearLine + 35} }) first.`
      : " Read the file first and copy the exact lines.";
    return {
      ok: false,
      error:
        normalized.matches > 1
          ? `${label}search block matched ${normalized.matches} locations in {path} (normalized whitespace). Include more surrounding context.`
          : `${label}search block not found in {path}.${hint}`,
    };
  }
  return { ok: true, content, fuzzyEdits };
}

const LUCIDE_EXPORTS_FILE = "node_modules/lucide-react/dist/esm/lucide-react.js";
// Type-only exports that exist in the .d.ts but not in the ESM bundle.
const LUCIDE_TYPE_EXPORTS = ["LucideIcon", "LucideProps", "IconNode", "SVGAttributes"];
const LUCIDE_CACHE_LIMIT = 64;
const lucideExportsCache = new Map<string, Promise<Set<string> | null>>();

export function parseLucideExports(esmSource: string): Set<string> {
  const names = new Set<string>();
  for (const block of esmSource.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const spec of (block[1] ?? "").split(",")) {
      const parts = spec.trim().split(/\s+as\s+/);
      const exported = (parts[1] ?? parts[0] ?? "").trim();
      if (/^[A-Za-z_$][\w$]*$/.test(exported) && exported !== "default") names.add(exported);
    }
  }
  if (names.size > 0) {
    for (const t of LUCIDE_TYPE_EXPORTS) names.add(t);
  }
  return names;
}

async function loadLucideExports(sandbox: SandboxInstance): Promise<Set<string> | null> {
  const key = sandbox.id;
  let pending = lucideExportsCache.get(key);
  if (!pending) {
    pending = sandbox
      .readFile(LUCIDE_EXPORTS_FILE)
      .then((src) => {
        const names = parseLucideExports(src);
        return names.size > 0 ? names : null;
      })
      .catch(() => null);
    if (lucideExportsCache.size >= LUCIDE_CACHE_LIMIT) {
      const oldest = lucideExportsCache.keys().next().value;
      if (oldest !== undefined) lucideExportsCache.delete(oldest);
    }
    lucideExportsCache.set(key, pending);
  }
  const names = await pending;
  // Do not remember a failed load; the next write retries.
  if (!names && lucideExportsCache.get(key) === pending) lucideExportsCache.delete(key);
  return names;
}

export function clearLucideExportsCache(): void {
  lucideExportsCache.clear();
}

export function extractLucideImportNames(source: string): string[] {
  const names = new Set<string>();
  const re = /\b(?:import|export)\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*["']lucide-react["']/g;
  for (const m of source.matchAll(re)) {
    const body = (m[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    for (const spec of body.split(",")) {
      const name = spec.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]?.trim() ?? "";
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
  return Array.from(names);
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

/** Edit distance from `a` to the closest substring of `b` (free leading/trailing text in `b`). */
function substringDistance(a: string, b: string): number {
  const prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return Math.min(...prev);
}

export function nearestLucideNames(unknown: string, valid: Iterable<string>, limit = 3): string[] {
  const target = unknown.toLowerCase();
  const wantsAlias = /^Lucide|.Icon$/.test(unknown);
  const scored: Array<{ name: string; score: number }> = [];
  for (const name of valid) {
    if (!wantsAlias && (/^Lucide[A-Z]/.test(name) || /.Icon$/.test(name))) continue;
    const lower = name.toLowerCase();
    const full = editDistance(target, lower);
    const partial =
      lower.length > target.length
        ? substringDistance(target, lower) + 1 + 0.05 * (lower.length - target.length)
        : full;
    const score = Math.min(full, partial);
    scored.push({ name, score });
  }
  scored.sort((x, y) => x.score - y.score || x.name.length - y.name.length || x.name.localeCompare(y.name));
  return scored.slice(0, limit).map((s) => s.name);
}

/** Returns an error message when a TS/TSX file imports icon names lucide-react does not export. */
async function checkLucideImports(
  sandbox: SandboxInstance,
  relPath: string,
  content: string,
): Promise<string | null> {
  if (!/\.(ts|tsx)$/.test(relPath) || !content.includes("lucide-react")) return null;
  const imported = extractLucideImportNames(content);
  if (imported.length === 0) return null;
  const valid = await loadLucideExports(sandbox);
  if (!valid) return null;
  const unknown = imported.filter((n) => !valid.has(n));
  if (unknown.length === 0) return null;
  const details = unknown
    .map((n) => `- ${n}: did you mean ${nearestLucideNames(n, valid).join(", ")}?`)
    .join("\n");
  return `lucide-react has no export named ${unknown.map((n) => `"${n}"`).join(", ")}:\n${details}`;
}

/**
 * Phase-scoped Agent-Computer Interface (ACI) tools.
 * Zod-validated at runtime and strictly routed through SandboxInstance (works both locally and on Firecracker VPS).
 */
export const CODING_TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "listFiles",
      description: "List project files inside the sandbox (excludes node_modules, .next, .git, .env*).",
      parameters: {
        type: "object",
        properties: {
          relDir: { type: "string", description: "Optional relative directory, defaults to '.'" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "listDocs",
      description:
        "List offline Next.js 16 and Supabase/Tailwind documentation files inside docs/ and node_modules/next/dist/docs/.",
      parameters: {
        type: "object",
        properties: {
          filter: { type: "string", description: "Optional substring filter (e.g. 'proxy', 'supabase', 'cookies')" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description: "Search project text files for a case-insensitive substring (returns up to 60 file:line matches).",
      parameters: {
        type: "object",
        required: ["pattern"],
        properties: {
          pattern: { type: "string", description: "Substring to search for" },
          relDir: { type: "string", description: "Optional relative directory, defaults to '.'" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "readFile",
      description:
        "Read a file inside the sandbox with 1-based line numbers (including AGENTS.md, docs/*, or node_modules/next/dist/docs/*). Secret .env files are blocked.",
      parameters: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string", description: "Relative path from project root" },
          startLine: { type: "number", description: "1-based start line (optional)" },
          endLine: { type: "number", description: "1-based end line (optional)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "writeFile",
      description:
        "Create or overwrite a file in the sandbox. Emoji, unrequested purple classes and unrequested gradients are auto-fixed (a `Note:` line lists the fixes); a `Warning:` line lists other Gate 0.5 problems to patch. Unknown lucide-react icon names are rejected.",
      parameters: {
        type: "object",
        required: ["path", "content"],
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "applyPatch",
      description:
        "Edit an existing file by replacing unique target strings. Pass either one edit (`search` + `replace`) or several (`edits: [{search, replace}, ...]`), applied in order and all-or-nothing. Exact matching first; if that fails, a unique match ignoring trailing whitespace and leading indentation (whole lines) is used. Prefer this for repairs.",
      parameters: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string" },
          search: { type: "string", description: "Existing text to replace (single-edit form)" },
          replace: { type: "string", description: "Replacement text (single-edit form)" },
          edits: {
            type: "array",
            description: "Several edits applied in order (use instead of search/replace)",
            items: {
              type: "object",
              required: ["search", "replace"],
              properties: {
                search: { type: "string", description: "Existing text to replace" },
                replace: { type: "string", description: "Replacement text" },
              },
            },
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "deleteFile",
      description: "Delete an obsolete or broken file you created inside the sandbox (protected files blocked).",
      parameters: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "runTypecheck",
      description: "Run `tsc --noEmit` inside the sandbox to verify TypeScript types before finishing.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
  {
    type: "function",
    function: {
      name: "generateImage",
      description:
        "Generate a custom raster image (logo, hero visual, product photo, avatar, illustration) via Nano Banana and register { title, url } in public/assets/image.json. Use placement='static' for branding/static sections (saves under public/assets/<filename>, URL '/assets/<filename>'); use placement='storage' for dynamic/DB-backed images like product items or sample catalog rows (uploads to Supabase Storage and returns the public HTTPS URL).",
      parameters: {
        type: "object",
        required: ["title", "placement", "filename", "prompt"],
        properties: {
          title: {
            type: "string",
            description: "Human-readable name recorded in public/assets/image.json (e.g. 'brand logo', 'classic linen shirt')",
          },
          placement: {
            type: "string",
            enum: ["static", "storage"],
            description: "'static' saves in public/assets/ for static UI; 'storage' uploads to user Supabase Storage for DB-backed items",
          },
          filename: {
            type: "string",
            description: "Target filename ending in .png, .jpg, .jpeg, or .webp (e.g. 'logo.png', 'linen-shirt.png')",
          },
          prompt: {
            type: "string",
            description: "Detailed visual prompt including style, subject, background, and matching hex palette colors",
          },
          bucket: {
            type: "string",
            description: "Optional Supabase Storage bucket when placement='storage' (defaults to 'app-assets')",
          },
          aspectRatio: {
            type: "string",
            enum: ["1:1", "16:9", "4:3", "3:2", "9:16"],
            description: "Optional image aspect ratio (default '1:1' for logos/products, '16:9' for heroes)",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "installPackage",
      description: "Install an extra npm package (pinned core packages like next/react are locked).",
      parameters: {
        type: "object",
        required: ["packageName"],
        properties: {
          packageName: { type: "string" },
        },
      },
    },
  },
];

const ListFilesArgsSchema = z.object({
  relDir: z.string().optional(),
});

const ListDocsArgsSchema = z.object({
  filter: z.string().optional(),
});

const GrepArgsSchema = z.object({
  pattern: z.string().min(1),
  relDir: z.string().optional(),
});

const ReadFileArgsSchema = z.object({
  path: z.string().min(1),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
});

const WriteFileArgsSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

const PatchEditSchema = z.object({
  search: z.string().min(1),
  replace: z.string(),
});

const ApplyPatchArgsSchema = z
  .object({
    path: z.string().min(1),
    search: z.string().min(1).optional(),
    replace: z.string().optional(),
    edits: z.array(PatchEditSchema).min(1).max(50).optional(),
  })
  .superRefine((val, ctx) => {
    const single = val.search !== undefined || val.replace !== undefined;
    if (val.edits && single) {
      ctx.addIssue({ code: "custom", message: "pass either edits or search/replace, not both" });
    } else if (!val.edits && (val.search === undefined || val.replace === undefined)) {
      ctx.addIssue({
        code: "custom",
        path: val.search === undefined ? ["search"] : ["replace"],
        message: "search and replace are both required (or pass edits)",
      });
    }
  });

const DeleteFileArgsSchema = z.object({
  path: z.string().min(1),
});

const InstallPackageArgsSchema = z.object({
  packageName: z.string().min(1),
});

const GenerateImageArgsSchema = z.object({
  title: z.string().min(1).max(120),
  placement: z.enum(["static", "storage"]),
  filename: z.string().min(3).max(120),
  prompt: z.string().min(4).max(2000),
  bucket: z.string().min(1).max(64).optional(),
  aspectRatio: z.enum(["1:1", "16:9", "4:3", "3:2", "9:16"]).optional(),
});

export async function executeCodingTool(
  sandbox: SandboxInstance,
  name: string,
  rawArgs: string,
  signal?: AbortSignal,
  uiPolicy?: UiGuardPolicy,
  toolContext?: ToolExecutionContext,
): Promise<string> {
  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(rawArgs || "{}");
  } catch {
    return `Error: invalid JSON arguments for ${name}`;
  }

  try {
    switch (name) {
      case "listFiles": {
        const parsed = ListFilesArgsSchema.parse(rawParsed);
        const files = await sandbox.listFiles(parsed.relDir ?? ".");
        const capped = files.slice(0, 300);
        return capped.length < files.length
          ? `${capped.join("\n")}\n... (${files.length - capped.length} more files)`
          : capped.join("\n");
      }

      case "listDocs": {
        const parsed = ListDocsArgsSchema.parse(rawParsed);
        const docs = await sandbox.listDocs(parsed.filter);
        return docs.length > 0 ? docs.join("\n") : "No matching docs found.";
      }

      case "grep": {
        const parsed = GrepArgsSchema.parse(rawParsed);
        const matches = await sandbox.grep(parsed.pattern, parsed.relDir ?? ".");
        if (matches.length === 0) return "No matches found.";
        return matches.map((m) => `${m.file}:${m.line}: ${m.text}`).join("\n");
      }

      case "readFile": {
        const parsed = ReadFileArgsSchema.parse(rawParsed);
        const content = await sandbox.readFile(parsed.path);
        const lines = content.split("\n");
        const start = parsed.startLine ?? 1;
        const end = Math.min(lines.length, parsed.endLine ?? lines.length);
        if (end < start) {
          return `Error: endLine (${end}) must be >= startLine (${start}).`;
        }
        const slice = lines
          .slice(start - 1, end)
          .map((line, i) => `${start + i} | ${line}`)
          .join("\n");
        if (slice.length > MAX_READ_CHARS) {
          return `${slice.slice(0, MAX_READ_CHARS)}\n... [truncated; pass startLine/endLine to read further]`;
        }
        return slice;
      }

      case "writeFile": {
        const parsed = WriteFileArgsSchema.parse(rawParsed);
        const relPath = normalizeToolPath(parsed.path);
        const prepared = await prepareGuardedWrite(
          sandbox,
          relPath,
          parsed.content,
          uiPolicy,
          "writing",
          toolContext,
        );
        if (!prepared.ok) return prepared.error;
        await sandbox.writeFile(relPath, prepared.content);
        return [`Wrote ${relPath} (${prepared.content.length} chars)`, ...prepared.trailer].join("\n");
      }

      case "applyPatch": {
        const parsed = ApplyPatchArgsSchema.parse(rawParsed);
        const relPath = normalizeToolPath(parsed.path);
        const edits = parsed.edits ?? [{ search: parsed.search!, replace: parsed.replace! }];
        const current = await sandbox.readFile(relPath);
        const patched = applyEdits(current, edits);
        if (!patched.ok) {
          return `Error: ${patched.error.replace("{path}", relPath)}${edits.length > 1 ? " No edits were applied." : ""}`;
        }
        const prepared = await prepareGuardedWrite(
          sandbox,
          relPath,
          patched.content,
          uiPolicy,
          "patching",
          toolContext,
        );
        if (!prepared.ok) return prepared.error;
        await sandbox.writeFile(relPath, prepared.content);
        const fuzzyNote =
          patched.fuzzyEdits.length > 0
            ? [`Note: edit ${patched.fuzzyEdits.join(", ")} matched with whitespace-tolerant matching; re-read the file if indentation matters.`]
            : [];
        const summary = edits.length > 1 ? `Patched ${relPath} (${edits.length} edits)` : `Patched ${relPath}`;
        return [summary, ...fuzzyNote, ...prepared.trailer].join("\n");
      }

      case "deleteFile": {
        const parsed = DeleteFileArgsSchema.parse(rawParsed);
        await sandbox.deleteFile(parsed.path);
        return `Deleted ${parsed.path}`;
      }

      case "runTypecheck": {
        const res = await sandbox.execArgv(["./node_modules/.bin/tsc", "--noEmit", "--pretty", "false"], {
          timeoutMs: 45_000,
          signal,
        });
        if (res.exitCode === 0) return "TypeScript check passed (0 errors).";
        return `TypeScript errors:\n${`${res.stdout}\n${res.stderr}`.trim().slice(0, 6000)}`;
      }

      case "installPackage": {
        const parsed = InstallPackageArgsSchema.parse(rawParsed);
        const res = await installValidatedPackage(sandbox, parsed.packageName, signal);
        return res.ok ? res.message : `Error: ${res.message}`;
      }

      case "generateImage": {
        const parsed = GenerateImageArgsSchema.parse(rawParsed);
        if (/\.svg$/i.test(parsed.filename.trim())) {
          return `Error: generateImage creates raster images (.png/.jpg/.webp), not SVG.`;
        }
        const generated = await generateImageBuffer({
          prompt: parsed.prompt,
          aspectRatio: parsed.aspectRatio,
          signal,
        });
        const actualFilename = sanitizeGeneratedFilename(parsed.filename, generated.ext);

        let url: string;
        let usedPlacement: "static" | "storage" = parsed.placement;
        let note: string | undefined;

        if (parsed.placement === "storage" && toolContext?.supabase) {
          const bucketName = (parsed.bucket?.trim() || toolContext.defaultBucket || "app-assets")
            .toLowerCase()
            .replace(/[^a-z0-9._-]/g, "-");
          url = await uploadSupabaseStorageObject({
            supabaseUrl: toolContext.supabase.url,
            serviceRoleKey: toolContext.supabase.serviceRoleKey,
            bucketName,
            objectPath: `generated/${actualFilename}`,
            data: generated.buffer,
            contentType: generated.mimeType,
          });
        } else {
          if (parsed.placement === "storage" && !toolContext?.supabase) {
            usedPlacement = "static";
            note = "Supabase Storage credentials unavailable (Skip-DB mode); saved as static public asset instead.";
          }
          const staticPath = `public/assets/${actualFilename}`;
          await sandbox.writeFileBuffer(staticPath, generated.buffer);
          url = `/assets/${actualFilename}`;
        }

        await upsertImageRegistryEntry(sandbox, { title: parsed.title, url });
        return JSON.stringify({
          title: parsed.title.trim(),
          url,
          placement: usedPlacement,
          registry: IMAGE_REGISTRY_PATH,
          bytes: generated.buffer.byteLength,
          ...(note ? { note } : {}),
        });
      }

      default:
        return `Error: unknown tool "${name}"`;
    }
  } catch (err) {
    if (err instanceof z.ZodError) {
      return `Error: invalid tool arguments for ${name}: ${err.issues.map((e) => `${e.path.join(".")}: ${e.message}`).join("; ")}`;
    }
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}
