import type { DiffFileEntry, SandboxInstance } from "../infra/sandbox";
import { readSandboxFiles } from "./codebase-context";
import { scanAntiLegacyAndSecrets } from "./guardrails";
import type { DesignPreferences } from "./preflight";
import {
  normalizePlannedEnvSpecs,
  type AppSpec,
  type ConversationTurn,
  type TurnMode,
} from "./run-types";

function union(a: string[], b: string[]): string[] {
  return Array.from(new Set([...a, ...b].map((s) => s.trim()).filter(Boolean)));
}

function normaliseRoute(r: string): string {
  const t = r.trim();
  return t.startsWith("/") ? t : `/${t}`;
}

/** Drops plan-only fields before a spec is stored. */
export function finalizeSpec(spec: AppSpec): AppSpec {
  const { removedRoutes: _removed, ...rest } = spec;
  const cleanSuggestions = (rest.suggestedNextSteps ?? [])
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 4);
  return {
    ...rest,
    envSpecs: normalizePlannedEnvSpecs(rest.envSpecs),
    ...(cleanSuggestions.length > 0 ? { suggestedNextSteps: cleanSuggestions } : {}),
  };
}

/**
 * H6: merges a follow-up plan into the existing AppSpec. Lists are unions (minus
 * `removedRoutes`), an empty planned schema keeps the existing one, and
 * `sqlMigration` holds only the SQL this change adds.
 */
export function mergeAppSpec(existing: AppSpec | undefined, planned: AppSpec): AppSpec {
  if (!existing) return finalizeSpec(planned);
  const removed = new Set((planned.removedRoutes ?? []).map(normaliseRoute));
  const keep = (r: string) => !removed.has(normaliseRoute(r));

  const envByName = new Map(existing.envSpecs.map((s) => [s.name, s]));
  for (const s of planned.envSpecs) envByName.set(s.name, s);

  const routes = union(existing.routes, planned.routes).filter(keep);
  const apiRoutes = union(existing.apiRoutes, planned.apiRoutes).filter(keep);
  return finalizeSpec({
    appName: planned.appName?.trim() || existing.appName,
    summary: planned.summary?.trim() || existing.summary,
    routes: routes.length > 0 ? routes : ["/"],
    apiRoutes: apiRoutes.includes("/api/health") ? apiRoutes : ["/api/health", ...apiRoutes],
    dbTables: union(existing.dbTables, planned.dbTables),
    prismaSchema: planned.prismaSchema.trim() ? planned.prismaSchema : existing.prismaSchema,
    storageBuckets: union(existing.storageBuckets, planned.storageBuckets),
    sqlMigration: planned.sqlMigration,
    envSpecs: Array.from(envByName.values()),
    packages: union(existing.packages, planned.packages),
    implementationPlan: planned.implementationPlan,
    featureChecklist: union(existing.featureChecklist ?? [], planned.featureChecklist ?? []),
    suggestedNextSteps:
      planned.suggestedNextSteps && planned.suggestedNextSteps.length > 0
        ? planned.suggestedNextSteps.slice(0, 4)
        : existing.suggestedNextSteps,
  });
}

export function designHash(design?: DesignPreferences): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(JSON.stringify(design ?? null));
  return hasher.digest("hex").slice(0, 16);
}

/** The design hash recorded by the most recent turn that has one. */
export function lastAppliedDesignHash(turns?: ConversationTurn[]): string | undefined {
  for (let i = (turns?.length ?? 0) - 1; i >= 0; i--) {
    const h = turns![i]!.designHash;
    if (h) return h;
  }
  return undefined;
}

const MIGRATIONS_DIR = "supabase/migrations";

function normaliseSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .split("_")
    .filter(Boolean)
    .slice(0, 5)
    .join("_")
    .slice(0, 40);
  return slug || "change";
}

/**
 * H6: where this turn's SQL goes. `001_init.sql` for the first migration, then
 * `00N_<slug>.sql`. `duplicate` is true when an existing migration already holds
 * the same SQL (it must not be written or run again).
 */
export async function planMigrationFile(
  sandbox: Pick<SandboxInstance, "listFiles" | "readFile"> & Partial<Pick<SandboxInstance, "readFiles">>,
  sql: string,
  slugSource: string,
): Promise<{ path: string; duplicate: boolean }> {
  const files = (await sandbox.listFiles(MIGRATIONS_DIR).catch(() => [] as string[]))
    .filter((p) => /\.sql$/i.test(p))
    .map((p) => (p.includes("/") ? p : `${MIGRATIONS_DIR}/${p}`));
  const wanted = normaliseSql(sql);
  let max = 0;
  for (const p of files) {
    const n = /^(\d+)_/.exec(p.split("/").pop() ?? p);
    if (n) max = Math.max(max, Number(n[1]));
  }
  const existing = await readSandboxFiles(sandbox, files).catch(() => []);
  const dup = existing.find((f) => typeof f.content === "string" && normaliseSql(f.content) === wanted);
  if (dup) return { path: dup.path, duplicate: true };
  const n = max + 1;
  const name = n === 1 ? "001_init.sql" : `${String(n).padStart(3, "0")}_${slugify(slugSource)}.sql`;
  return { path: `${MIGRATIONS_DIR}/${name}`, duplicate: false };
}

const RUNTIME_SURFACE_RE =
  /^src\/(?:app\/(?:.*\/)?(?:page|layout|route|loading|error|not-found|template|default)\.(?:tsx|ts|jsx|js)|proxy\.ts|middleware\.ts)$/;

/** MD1: an edit needs the browser/runtime gate only when it touches routes, layouts or API handlers. */
export function touchesRuntimeSurface(paths: string[]): boolean {
  return paths.some((p) => RUNTIME_SURFACE_RE.test(p.replace(/^\.\//, "")));
}

/** MD1: edits that change the schema or SQL must go through the feature path's provisioning. */
export function needsFeatureProvisioning(paths: string[]): boolean {
  return paths.some((p) => {
    const clean = p.replace(/^\.\//, "");
    return clean === "prisma/schema.prisma" || clean.startsWith("supabase/");
  });
}

/** Paths from a git diff, without the status prefix. */
export function diffPaths(files: DiffFileEntry[] | undefined): string[] {
  return (files ?? []).map((f) => f.path);
}

const NARROW_FILE_PATCH_RE =
  /^(?:I\s+|We\s+)?(?:Replaced|Fixed|Updated|Added|Deleted|Removed|Patched|Read|Wrote|Created|Modified)\s+[`'" ]?(?:src|prisma|public|supabase)\/\S+/i;

function takeUpToSentences(text: string, maxChars: number): string {
  const cleaned = text
    .replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const sentences = cleaned.match(/[^.!?]+[.!?]+/g) ?? [cleaned];
  let out = "";
  for (const s of sentences) {
    if ((out + s).length > maxChars) break;
    out += s;
  }
  return (out || cleaned.slice(0, maxChars)).trim();
}

/** C3 / MD2: formats a readable Markdown build summary without raw git stat dumps. */
export function buildTurnSummary(params: {
  mode?: TurnMode;
  appName?: string;
  routes?: string[];
  featureChecklist?: string[];
  dbTables?: string[];
  files?: DiffFileEntry[];
  finalMessage?: string;
  fallback: string;
}): string {
  const mode = params.mode ?? "iterate";
  const files = params.files ?? [];
  const cleanMessage = takeUpToSentences(params.finalMessage ?? "", 280);
  const cleanFallback = takeUpToSentences(params.fallback ?? "", 280);
  const isNarrowPatch = NARROW_FILE_PATCH_RE.test(cleanMessage);

  if (mode === "initial") {
    const headlineBase =
      cleanMessage && !isNarrowPatch && cleanMessage.length >= 24
        ? cleanMessage
        : cleanFallback || cleanMessage || "Application built and verified.";
    const appName = params.appName?.trim();
    const headline =
      appName && !headlineBase.toLowerCase().includes(appName.toLowerCase())
        ? `**${appName}** — ${headlineBase}`
        : headlineBase;

    const bullets: string[] = [];
    const routes = (params.routes ?? []).filter(Boolean);
    if (routes.length > 0) {
      const shownRoutes = routes.slice(0, 6).map((r) => `\`${r}\``).join(", ");
      bullets.push(`- **Pages:** ${shownRoutes}${routes.length > 6 ? ` (+${routes.length - 6} more)` : ""}`);
    }
    const tables = (params.dbTables ?? []).filter(Boolean);
    if (tables.length > 0) {
      const shownTables = tables.slice(0, 6).join(", ");
      bullets.push(`- **Models:** ${shownTables}${tables.length > 6 ? ` (+${tables.length - 6} more)` : ""}`);
    }
    const features = (params.featureChecklist ?? []).filter(Boolean);
    if (features.length > 0) {
      for (const feat of features.slice(0, 3)) {
        bullets.push(`- ${feat}`);
      }
    }

    const out = bullets.length > 0 ? `${headline}\n\n${bullets.join("\n")}` : headline;
    return out.slice(0, 900);
  }

  const parts: string[] = [];
  if (cleanMessage) {
    parts.push(cleanMessage);
  } else if (cleanFallback) {
    parts.push(cleanFallback);
  }

  if (files.length > 0) {
    const label = mode === "edit" ? "Updated" : "Changed files";
    const shown = files.slice(0, 4).map((f) => `\`${f.path}\``).join(", ");
    parts.push(`- **${label}:** ${shown}${files.length > 4 ? ` (+${files.length - 4} more)` : ""}`);
  }

  const out = parts.join("\n\n").trim();
  return (out || params.fallback).slice(0, 600);
}

const REMOVAL_VERB_RE = /\b(?:remove|delete|drop|get\s+rid\s+of|deprecate|eliminate)\b/i;

/** C1: the user's own words name the model and ask for a removal. */
export function promptRequestsModelRemoval(text: string, model: string): boolean {
  if (!REMOVAL_VERB_RE.test(text)) return false;
  const lower = text.toLowerCase();
  const name = model.toLowerCase();
  const snake = model.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  const variants = new Set([name, `${name}s`, snake, `${snake}s`, snake.replace(/_/g, " ")]);
  return Array.from(variants).some((v) => new RegExp(`\\b${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(lower));
}

export function packageBaseName(pkg: string): string {
  return pkg.startsWith("@") ? `@${pkg.slice(1).split("@")[0]}` : (pkg.split("@")[0] ?? pkg);
}

/** EF10: dependency names in the sandbox's own package.json (empty set when unreadable). */
export async function readSandboxDependencies(
  sandbox: Pick<SandboxInstance, "readFile">,
): Promise<Set<string>> {
  try {
    const pkg = JSON.parse(await sandbox.readFile("package.json")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
  } catch {
    return new Set();
  }
}

/**
 * Gate 0.5 blocks destructive SQL unless the user confirmed it. With single-use
 * confirmations, SQL confirmed in an earlier turn would fail every later gate, so
 * it is allowed when no file changed since `baseCheckpoint` contains destructive SQL.
 */
export async function destructiveSqlAllowed(
  sandbox: SandboxInstance,
  confirmed: boolean | undefined,
  baseCheckpoint: string | undefined,
  headCheckpoint: string | undefined,
): Promise<boolean> {
  if (confirmed) return true;
  if (!baseCheckpoint) return false;
  const diff = await sandbox.gitDiff(baseCheckpoint, headCheckpoint).catch(() => undefined);
  if (!diff) return false;
  const changed = diff.files.filter((f) => f.status !== "deleted").map((f) => f.path);
  if (changed.length === 0) return true;
  const read = await readSandboxFiles(sandbox, changed).catch(() => null);
  if (!read) return false;
  const loaded = read.filter((f): f is { path: string; content: string } => typeof f.content === "string");
  const violations = scanAntiLegacyAndSecrets(loaded, { allowDestructiveSql: false });
  return !violations.some((v) => v.rule === "no-destructive-sql");
}
