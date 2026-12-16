import { existsSync, realpathSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

/**
 * Deterministic guardrails for agent tool calls, uploaded assets, URLs, and generated code.
 */

const PROTECTED_PATHS = new Set([
  "package.json",
  "package-lock.json",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".bunfig.toml",
  ".pnpmfile.cjs",
  "AGENTS.md",
  "next.config.ts",
  "next.config.mjs",
  "next.config.js",
  "postcss.config.mjs",
  "tsconfig.json",
  "prisma.config.ts",
  "src/lib/prisma.ts",
  "src/lib/supabase/client.ts",
  "src/lib/supabase/server.ts",
  "src/lib/supabase/proxy.ts",
  "src/app/api/health/route.ts",
]);

const PROTECTED_PATHS_LOWER = new Set(Array.from(PROTECTED_PATHS, (p) => p.toLowerCase()));

const ENV_FILE_RE = /^\.env(?:\.(?!example$)[\w.-]+)?$/i;

export const PROTECTED_PACKAGES = new Set([
  "next",
  "react",
  "react-dom",
  "tailwindcss",
  "@tailwindcss/postcss",
  "typescript",
  "@supabase/ssr",
  "@supabase/supabase-js",
  "prisma",
  "@prisma/client",
  "@prisma/adapter-pg",
  "pg",
  "@types/pg",
  "@types/node",
  "@types/react",
  "@types/react-dom",
  "lucide-react",
  "zod",
]);

const UNSUPPORTED_NATIVE_PACKAGES: Record<string, string> = {
  sharp:
    "Use standard <img> / next/image unoptimized or Supabase Image Transformations instead of sharp native binaries.",
  puppeteer:
    "Browser binaries cannot run inside user app sandboxes; use standard HTTP fetches instead.",
  playwright:
    "Playwright browser binaries cannot be bundled inside user app packages; use standard HTTP fetches instead.",
  "playwright-core": "Browser binaries cannot run inside user app packages.",
  sqlite3:
    "Use the configured Postgres + Prisma 7 database (`getPrisma()`) instead of native sqlite3.",
  "better-sqlite3":
    "Use the configured Postgres + Prisma 7 database (`getPrisma()`) instead of better-sqlite3.",
  canvas: "Use SVG, browser <canvas>, or pure JS charting libraries instead of native Cairo canvas.",
  cypress: "Cypress Electron binaries cannot be installed inside the sandbox.",
  electron: "Desktop Electron binaries cannot be installed inside the sandbox.",
};

export interface UiGuardPolicy {
  allowEmojis?: boolean;
  allowPurple?: boolean;
  allowGradients?: boolean;
  /** `false` when Supabase Auth Google provider is disabled so broken Google OAuth buttons are rejected. */
  googleOAuthEnabled?: boolean;
}

// Strictly require alphanumeric start (no leading '-' CLI flags or '~' shell expansion)
const NPM_NAME_RE =
  /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(?:@[0-9a-zA-Z._^~-]+)?$/;
export const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const ALLOWED_ASSET_EXT_RE = /\.(png|jpe?g|webp|gif|ico|svg)$/i;

export interface GuardViolation {
  file: string;
  rule: string;
  message: string;
}

export interface DestructiveIntentResult {
  isDestructive: boolean;
  matches: string[];
  reason?: string;
}

function findNearestExistingAncestor(absTarget: string): string | null {
  let cur = absTarget;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return cur;
}

function isOutsideRoot(rel: string): boolean {
  return rel === ".." || rel.startsWith("../") || isAbsolute(rel);
}

// Checks run on the resolved, root-relative path. Comparison is case-insensitive because the
// local sandbox may sit on a case-insensitive filesystem (APFS default).
function assertResolvedPathAllowed(
  rel: string,
  relPath: string,
  opts: { allowProtected?: boolean; allowEnvFiles?: boolean },
): void {
  const lower = rel.toLowerCase();
  const segments = lower.split("/");
  if (segments.includes(".git")) {
    throw new Error(`Guardrail: cannot access .git directory ("${relPath}")`);
  }
  if (!opts.allowEnvFiles && segments.some((seg) => ENV_FILE_RE.test(seg))) {
    throw new Error(`Guardrail: access to secret env file "${rel}" is blocked`);
  }
  if (!opts.allowProtected && PROTECTED_PATHS_LOWER.has(lower)) {
    throw new Error(`Guardrail: "${rel}" is a protected file`);
  }
}

/**
 * Resolves a relative path inside `sandboxRoot`, blocking traversal, symlinks escaping
 * `sandboxRoot`, `.git`, secret `.env*` files, and protected template files. Every check runs on
 * the resolved relative path (so `src/../package.json` is treated as `package.json`).
 * `allowProtected` skips only the protected-template-file check.
 */
export function assertSafePath(
  sandboxRoot: string,
  relPath: string,
  opts: { allowProtected?: boolean; allowEnvFiles?: boolean } = {},
): string {
  if (!relPath || relPath.includes("\0")) {
    throw new Error(`Guardrail: invalid relative path "${relPath}"`);
  }
  const slashed = relPath.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) {
    throw new Error(`Guardrail: invalid relative path "${relPath}"`);
  }

  const absRoot = resolve(sandboxRoot);
  const absTarget = resolve(absRoot, slashed);
  const rel = relative(absRoot, absTarget).replace(/\\/g, "/");

  if (!rel || isOutsideRoot(rel)) {
    throw new Error(`Guardrail: path traversal blocked ("${relPath}")`);
  }

  assertResolvedPathAllowed(rel, relPath, opts);

  // Symlink escape guard on host filesystem when sandboxRoot exists locally
  if (existsSync(absRoot)) {
    const realRoot = realpathSync(absRoot);
    const existing = findNearestExistingAncestor(absTarget);
    if (existing) {
      const realExisting = realpathSync(existing);
      const realRel = relative(realRoot, realExisting).replace(/\\/g, "/");
      if (isOutsideRoot(realRel)) {
        throw new Error(`Guardrail: symlink traversal blocked ("${relPath}")`);
      }
      // A link inside the root may still point at a protected file, .git or an env file.
      if (realRel && realRel !== rel) {
        const tail = relative(existing, absTarget).replace(/\\/g, "/");
        const effective = tail ? `${realRel}/${tail}` : realRel;
        assertResolvedPathAllowed(effective, relPath, opts);
      }
    }
  }

  return absTarget;
}

/**
 * Normalizes uploaded asset filenames strictly under `public/assets/`.
 */
export function sanitizeAssetFilename(rawFilename: string): string {
  const base = basename(rawFilename.replace(/\\/g, "/")).replace(/[^A-Za-z0-9._-]/g, "_");
  if (!base || base === "." || base === ".." || base.startsWith(".")) {
    throw new Error(`Guardrail: invalid asset filename "${rawFilename}"`);
  }
  if (!ALLOWED_ASSET_EXT_RE.test(base)) {
    throw new Error(
      `Guardrail: unsupported asset extension "${base}". Allowed: png, jpg, jpeg, webp, gif, ico, svg.`,
    );
  }
  return base;
}

export type EnvVarValueType = "secret" | "public" | "url" | "string" | "number" | "boolean";

export interface EnvVarSpec {
  name: string;
  valueType: EnvVarValueType;
  required?: boolean;
  description?: string;
  example?: string;
}

const ALLOWED_URL_PROTOCOLS = new Set([
  "http:",
  "https:",
  "ws:",
  "wss:",
  "postgres:",
  "postgresql:",
  "redis:",
  "rediss:",
]);

/**
 * Validates and sanitizes user-provided environment variables.
 */
export const MAX_ENV_VARS = 100;
export const MAX_ENV_VALUE_CHARS = 8192;

export function sanitizeEnvVars(raw?: Record<string, string>): Record<string, string> {
  if (!raw) return {};
  const entries = Object.entries(raw);
  if (entries.length > MAX_ENV_VARS) {
    throw new Error(
      `Guardrail: too many environment variables (${entries.length}); the limit is ${MAX_ENV_VARS}.`,
    );
  }
  const clean: Record<string, string> = {};
  for (const [k, v] of entries) {
    const key = k.trim();
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(
        `Guardrail: invalid env var key "${k}". Use uppercase letters, digits, and underscores (e.g. AWS_S3_BUCKET).`,
      );
    }
    const rawVal = String(v ?? "");
    if (rawVal.length > MAX_ENV_VALUE_CHARS) {
      throw new Error(
        `Guardrail: value of "${key}" is too long (${rawVal.length} chars); the limit is ${MAX_ENV_VALUE_CHARS}.`,
      );
    }
    const val = rawVal.replace(/[\r\n\0]/g, "");
    if (val.length > 0) {
      clean[key] = val;
    }
  }
  return clean;
}

/**
 * Validates submitted environment variables strictly against the AI-declared
 * `envSpecs` (plus any already-configured keys on the project/run) and checks
 * each key's declared `valueType` and `required` status.
 */
export function validateEnvVarsAgainstSpecs(
  rawEnvVars: Record<string, string> | undefined,
  envSpecs: EnvVarSpec[] = [],
  existingKeys: Iterable<string> = [],
): Record<string, string> {
  const sanitized = sanitizeEnvVars(rawEnvVars);
  const specMap = new Map<string, EnvVarSpec>();
  for (const spec of envSpecs) {
    specMap.set(spec.name.trim(), spec);
  }
  const existingSet = new Set(Array.from(existingKeys, (k) => k.trim()));

  const validated: Record<string, string> = {};

  for (const [key, rawVal] of Object.entries(sanitized)) {
    const spec = specMap.get(key);
    if (!spec && !existingSet.has(key)) {
      throw new Error(
        `Guardrail: "${key}" was not declared in the current plan's envSpecs. Re-plan first if a new environment variable is needed.`,
      );
    }

    const trimmed = rawVal.trim();
    if (trimmed.length === 0) {
      // Treat whitespace-only submission for an optional field as omitted.
      continue;
    }

    const valueType: EnvVarValueType = spec?.valueType ?? "secret";
    switch (valueType) {
      case "url": {
        let parsed: URL;
        try {
          parsed = new URL(trimmed);
        } catch {
          throw new Error(`Guardrail: "${key}" must be a valid URL (e.g. https://example.com).`);
        }
        if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol)) {
          throw new Error(
            `Guardrail: "${key}" uses disallowed URL scheme "${parsed.protocol}". Use http(s) or a supported service URL.`,
          );
        }
        validated[key] = trimmed;
        break;
      }
      case "number": {
        const num = Number(trimmed);
        if (!Number.isFinite(num)) {
          throw new Error(`Guardrail: "${key}" must be a valid finite number.`);
        }
        validated[key] = trimmed;
        break;
      }
      case "boolean": {
        const lower = trimmed.toLowerCase();
        if (lower !== "true" && lower !== "false") {
          throw new Error(`Guardrail: "${key}" must be "true" or "false".`);
        }
        validated[key] = lower;
        break;
      }
      case "public":
      case "string":
      case "secret":
      default: {
        validated[key] = valueType === "public" || valueType === "string" ? trimmed : rawVal;
        break;
      }
    }
  }

  for (const spec of envSpecs) {
    if (!spec.required) continue;
    const key = spec.name.trim();
    if (!validated[key] && !existingSet.has(key)) {
      throw new Error(
        `Guardrail: required environment variable "${key}" (${spec.valueType}) must be provided before build.`,
      );
    }
  }

  return validated;
}

export function sanitizePromptInput(prompt: string): string {
  return prompt.replace(/\0/g, "").trim();
}

export function redactConnectionSecrets(text: string): string {
  return text.replace(
    /\b(postgres(?:ql)?:\/\/[^:\s/]+):([^\s]+)@([A-Za-z0-9._-]+(?::\d+)?)/gi,
    "$1:***@$3",
  );
}

/**
 * Scrubs database passwords, Bearer tokens, common third-party API key prefixes,
 * and inline `.env`-style secret assignments before persisting trace/debug logs.
 */
export function redactTelemetryText(text: string): string {
  if (!text) return "";
  let clean = redactConnectionSecrets(text);
  // Bearer / Basic / token headers
  clean = clean.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{10,}/gi, "$1 ***REDACTED***");
  // Common provider & cloud token prefixes
  clean = clean.replace(
    /\b(?:nvapi-|gsk_|sk-or-v1-|sk_live_|sk_test_|rk_live_|rk_test_|whsec_|ghp_|gho_|ghs_|github_pat_|sbp_|re_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{12,})[A-Za-z0-9._-]{4,}/g,
    (match) => `${match.slice(0, 6)}***REDACTED***`,
  );
  // Inline ENV_KEY=VALUE or SECRET_KEY: "value" assignments (skip empty or ***REDACTED***)
  clean = clean.replace(
    /\b([A-Z][A-Z0-9_]*(?:_KEY|_SECRET|_TOKEN|_PASSWORD|_URL)|DATABASE_URL|DIRECT_URL|SUPABASE_SERVICE_ROLE_KEY|NVIDIA_API_KEY|OPENROUTER_API_KEY|GROQ_API_KEY)\b(\s*[:=]\s*["']?)([^\s"'`,;}\n]{6,})/g,
    (_full, key: string, sep: string, val: string) => {
      if (val.includes("REDACTED") || val.startsWith("process.env") || val === "***") {
        return `${key}${sep}${val}`;
      }
      return `${key}${sep}***REDACTED***`;
    },
  );
  return clean;
}

export function truncateBoundedText(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const omitted = text.length - maxChars;
  return {
    text: `${text.slice(0, maxChars)}\n...[truncated ${omitted} chars]`,
    truncated: true,
  };
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18.0.0/15
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol / TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast/reserved/broadcast
  return false;
}

/** Parses an IPv6 literal into 8 hextets (handles `::` and a trailing dotted IPv4). */
function parseIpv6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const tail: number[] = [];
  const v4 = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (v4?.[1]) {
    const nums = v4[1].split(".").map(Number);
    if (nums.some((n) => n > 255)) return null;
    tail.push(((nums[0] ?? 0) << 8) | (nums[1] ?? 0), ((nums[2] ?? 0) << 8) | (nums[3] ?? 0));
    s = s.slice(0, s.length - v4[1].length);
    if (s.endsWith(":") && !s.endsWith("::")) s = s.slice(0, -1);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const toHextets = (part: string) => (part ? part.split(":").map((h) => parseInt(h, 16)) : []);
  const head = toHextets(halves[0] ?? "");
  const rest = halves.length === 2 ? toHextets(halves[1] ?? "") : [];
  const fixed = [...head, ...rest].length + tail.length;
  if (halves.length === 1 && fixed !== 8) return null;
  if (fixed > 8) return null;
  const out = [...head, ...new Array(halves.length === 2 ? 8 - fixed : 0).fill(0), ...rest, ...tail];
  if (out.length !== 8 || out.some((h) => !Number.isInteger(h) || h < 0 || h > 0xffff)) return null;
  return out;
}

function embeddedIpv4(h6: number, h7: number): string {
  return `${h6 >> 8}.${h6 & 0xff}.${h7 >> 8}.${h7 & 0xff}`;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return isPrivateOrReservedIpv4(ip);
  if (kind !== 6) return true;
  const h = parseIpv6(ip);
  if (!h) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
  const firstFiveZero = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0;
  if (firstFiveZero && h5 === 0xffff) return isPrivateOrReservedIpv4(embeddedIpv4(h6, h7)); // IPv4-mapped
  if (firstFiveZero && h5 === 0) {
    // ::, ::1 and deprecated IPv4-compatible ::a.b.c.d
    if (h6 === 0 && h7 <= 1) return true;
    return isPrivateOrReservedIpv4(embeddedIpv4(h6, h7));
  }
  if (h0 === 0x64 && h1 === 0xff9b) {
    if (h2 === 1) return true; // 64:ff9b:1::/48 local-use NAT64
    if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return isPrivateOrReservedIpv4(embeddedIpv4(h6, h7));
  }
  if (h0 === 0x2002) return isPrivateOrReservedIpv4(embeddedIpv4(h1, h2)); // 6to4
  if (h0 === 0x2001 && (h1 === 0 || h1 === 0xdb8)) return true; // Teredo / documentation
  if (h0 === 0x100 && h1 === 0 && h2 === 0 && h3 === 0) return true; // discard-only
  if ((h0 & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true; // link/site-local
  if ((h0 & 0xff00) === 0xff00) return true; // multicast
  return false;
}

export interface SafePostgresTarget {
  url: string;
  hostname: string;
  address: string;
  port: number;
}

/**
 * SSRF guard for user-provided custom DATABASE_URL / DIRECT_URL strings. Resolves the host once
 * and returns the vetted address; callers must connect to `address` (not re-resolve `hostname`).
 */
export async function resolveSafePostgresTarget(rawUrl: string): Promise<SafePostgresTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Guardrail: invalid PostgreSQL URL format.");
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("Guardrail: URL scheme must be postgres:// or postgresql://.");
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host.includes("%") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new Error("Guardrail: private or local database hosts are blocked (SSRF protection).");
  }

  const port = parsed.port ? Number(parsed.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Guardrail: invalid PostgreSQL port.");
  }

  if (isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error("Guardrail: private/loopback/metadata IP addresses are blocked.");
    }
    return { url: parsed.toString(), hostname: host, address: host, port };
  }

  const resolved = await lookup(host, { all: true }).catch(() => null);
  if (!resolved || resolved.length === 0) {
    throw new Error(`Guardrail: could not resolve database host "${host}".`);
  }
  for (const addr of resolved) {
    if (isPrivateOrReservedIp(addr.address)) {
      throw new Error("Guardrail: database hostname resolves to a private/reserved IP address.");
    }
  }
  const preferred = resolved.find((a) => a.family === 4) ?? resolved[0]!;
  return { url: parsed.toString(), hostname: host, address: preferred.address, port };
}

/**
 * SSRF guard for user-provided custom DATABASE_URL / DIRECT_URL strings.
 */
export async function assertSafeExternalPostgresUrl(rawUrl: string): Promise<string> {
  return (await resolveSafePostgresTarget(rawUrl)).url;
}

export function isValidSupabaseProjectRef(ref: string): boolean {
  return typeof ref === "string" && /^[a-z0-9]{20}$/.test(ref);
}

// Only real wipe/drop intent aimed at the database, schema, project, repo or production.
// Ordinary CRUD wording ("admins can delete records", "clear the form") must not match.
const DB_TARGET = String.raw`(?:(?:the|my|our|your|this|that|entire|whole|existing|production|prod|live|supabase|postgres|app(?:'s)?)\s+)*(?:databases?|db|schemas?)`;
const DESTRUCTIVE_INTENT_PATTERNS: Array<{ label: string; re: RegExp }> = [
  {
    label: "delete/wipe database",
    re: new RegExp(
      String.raw`\b(?:drop|wipe|erase|destroy|purge|nuke|delete|clear|reset|truncate|empty)\s+(?:out\s+)?(?:all\s+(?:of\s+)?)?${DB_TARGET}\b`,
      "i",
    ),
  },
  {
    label: "delete all data in the database",
    re: new RegExp(
      String.raw`\b(?:delete|clear|remove|reset|wipe|erase|purge)\s+(?:all|every)\s+(?:of\s+)?(?:the\s+)?(?:data|records|rows|tables|users|entries)\s+(?:in|from|of)\s+${DB_TARGET}\b`,
      "i",
    ),
  },
  {
    label: "wipe all data",
    re: /\b(?:wipe|erase|purge|nuke|destroy)\s+(?:out\s+)?(?:all\s+(?:of\s+)?(?:the\s+|my\s+|our\s+)?(?:data|records|rows|tables|users|content)\b|everything\b|the\s+(?:entire|whole)\s+(?:app|project|data|dataset)\b)/i,
  },
  {
    label: "truncate/drop SQL",
    re: /\b(?:truncate\s+(?:table\s+[\w."]+|(?:the\s+|all\s+(?:the\s+)?)?(?:[\w"]+\s+)?tables?\b)|(?<!\bdrag[\s-]*(?:and|&|n)?[\s-]*)drop\s+(?:table|schema|database|column)\s+(?:if\s+exists\s+)?[\w."]+|(?<!\bdrag[\s-]*(?:and|&|n)?[\s-]*)drop\s+(?:the\s+|all\s+(?:the\s+)?|my\s+|our\s+)(?:(?!down\b)[\w"]+\s+)?(?:tables?|columns?|schemas?)\b)/i,
  },
  {
    label: "delete production/repo",
    re: /\b(?:delete|destroy|wipe|nuke|remove|drop)\s+(?:the\s+|my\s+|our\s+|this\s+)?(?:entire\s+|whole\s+)?(?:prod|production)\b|\b(?:delete|destroy|wipe|nuke|remove)\s+(?:(?:the|my|our|this)\s+(?:github\s+|git\s+)?|github\s+)(?:repo|repository)\b|\b(?:delete|destroy|wipe|nuke|remove)\s+(?:the\s+|my\s+|our\s+|this\s+)?(?:(?:supabase|vercel|whole|entire)\s+project|this\s+project)\b/i,
  },
  { label: "shell wipe", re: /\brm\s+-(?:rf|fr|r)\b/i },
];

export function detectDestructiveIntent(input: string): DestructiveIntentResult {
  const matches: string[] = [];
  for (const { label, re } of DESTRUCTIVE_INTENT_PATTERNS) {
    if (re.test(input)) {
      matches.push(label);
    }
  }
  if (matches.length === 0) {
    return { isDestructive: false, matches: [] };
  }
  return {
    isDestructive: true,
    matches,
    reason: `Detected potentially destructive operation (${matches.join(", ")}). Explicit user confirmation is required before proceeding.`,
  };
}

export interface SqlSafetyReport {
  statementCount: number;
  /** DROP of any object, TRUNCATE, DELETE, ALTER ... DROP, UPDATE without WHERE */
  destructive: boolean;
  /** Statements outside the DDL/seed allowlist (GRANT, ALTER ROLE, COPY, DO blocks, unknown, ...) */
  disallowed: string[];
  /** Short human-readable labels, de-duplicated */
  reasons: string[];
}

const SAFE_EXTENSIONS = new Set([
  "pgcrypto",
  "uuid-ossp",
  "citext",
  "pg_trgm",
  "vector",
  "unaccent",
  "moddatetime",
  "btree_gin",
  "btree_gist",
]);

// Drops of objects that hold no rows; destructive only with CASCADE.
const DROP_NON_DATA_KINDS = new Set(["POLICY", "TRIGGER", "FUNCTION", "PROCEDURE", "INDEX", "VIEW", "RULE"]);
// Privilege/infrastructure drops: always need confirmation, but are not data loss by themselves.
const DROP_PRIVILEGED_KINDS = new Set(["EXTENSION", "ROLE", "USER", "GROUP", "OWNED", "PUBLICATION", "SUBSCRIPTION"]);

interface SqlSkeleton {
  /** SQL with comments removed and every string/dollar-quoted literal replaced by `__lit_N__`. */
  text: string;
  literals: string[];
}

/**
 * Removes comments and replaces literal contents so keywords inside them are never classified.
 * Double-quoted identifiers are kept (minus any `;`) so names like "uuid-ossp" stay readable.
 */
function skeletonizeSql(sql: string): SqlSkeleton {
  const literals: string[] = [];
  let out = "";
  let i = 0;
  const n = sql.length;
  const pushLiteral = (body: string) => {
    out += ` __lit_${literals.length}__ `;
    literals.push(body);
  };
  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? n : end;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      out += " ";
      continue;
    }
    if (ch === "'") {
      const prev = sql[i - 1] ?? "";
      const escapes = /[eE]/.test(prev) && !/[\w$]/.test(sql[i - 2] ?? "");
      let j = i + 1;
      let body = "";
      while (j < n) {
        const c = sql[j]!;
        if (escapes && c === "\\") {
          body += sql.slice(j, j + 2);
          j += 2;
          continue;
        }
        if (c === "'") {
          if (sql[j + 1] === "'") {
            body += "'";
            j += 2;
            continue;
          }
          break;
        }
        body += c;
        j++;
      }
      if (escapes) out = out.slice(0, -1);
      pushLiteral(body);
      i = j + 1;
      continue;
    }
    if (ch === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end === -1 ? n : end;
      out += `"${sql.slice(i + 1, stop).replace(/[;\s]/g, "_")}"`;
      i = stop + 1;
      continue;
    }
    if (ch === "$" && !/[\w$]/.test(sql[i - 1] ?? "")) {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 66));
      if (tag) {
        const open = tag[0];
        const close = sql.indexOf(open, i + open.length);
        const stop = close === -1 ? n : close;
        pushLiteral(sql.slice(i + open.length, stop));
        i = close === -1 ? n : close + open.length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return { text: out, literals };
}

function statementSnippet(stmt: string): string {
  const flat = stmt.replace(/\s*__lit_\d+__\s*/g, " '...' ").replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

const TRIVIAL_WHERE_RE = /\bWHERE\s+(?:TRUE|NOT\s+FALSE|1\s*=\s*1)\s*(?:$|RETURNING\b)/;

/**
 * Looks for data-destroying statements inside a function/procedure body. The body language is
 * usually plpgsql, so statements are not classified fully; only destructive verbs are detected.
 */
function inspectRoutineBody(body: string, reasons: Set<string>, disallowed: string[]): boolean {
  const upper = skeletonizeSql(body).text.replace(/"[^"]*"/g, " _ident_ ").replace(/\s+/g, " ").toUpperCase();
  let destructive = false;
  if (/\bDROP\s+(?:TABLE|SCHEMA|DATABASE|MATERIALIZED|SEQUENCE|TYPE|DOMAIN)\b|\bDROP\b[^;]*\bCASCADE\b/.test(upper)) {
    reasons.add("DROP inside function body");
    destructive = true;
  }
  if (/\bTRUNCATE\b/.test(upper)) {
    reasons.add("TRUNCATE inside function body");
    destructive = true;
  }
  if (/\bDELETE\s+FROM\b/.test(upper)) {
    reasons.add("DELETE inside function body");
    destructive = true;
  }
  for (const part of upper.split(";")) {
    if (/\bUPDATE\s+\S+\s+(?:AS\s+\S+\s+)?SET\b/.test(part) && (!/\bWHERE\b/.test(part) || TRIVIAL_WHERE_RE.test(part.trim()))) {
      reasons.add("UPDATE without WHERE inside function body");
      destructive = true;
    }
  }
  if (/\bEXECUTE\b/.test(upper)) {
    reasons.add("dynamic SQL (EXECUTE) inside function body");
    disallowed.push(statementSnippet(body));
  }
  return destructive;
}

/**
 * Statement-level SQL safety analysis for migrations and raw queries: comments and literals are
 * stripped first, the text is split on top-level `;`, and each statement is classified by its
 * leading keywords.
 */
export function analyzeSqlSafety(sql: string): SqlSafetyReport {
  const { text, literals } = skeletonizeSql(sql ?? "");
  const reasons = new Set<string>();
  const disallowed: string[] = [];
  let destructive = false;
  let statementCount = 0;

  const markDestructive = (reason: string) => {
    destructive = true;
    reasons.add(reason);
  };
  const markDisallowed = (reason: string, stmt: string) => {
    reasons.add(reason);
    disallowed.push(statementSnippet(stmt));
  };

  for (const rawStmt of text.split(";")) {
    const stmt = rawStmt.trim();
    if (!stmt) continue;
    statementCount++;
    const upper = stmt.replace(/"[^"]*"/g, " _ident_ ").replace(/\s+/g, " ").trim().toUpperCase();
    const words = upper.match(/[A-Z_][A-Z0-9_]*/g) ?? [];
    const w0 = words[0] ?? "";
    const w1 = words[1] ?? "";

    switch (w0) {
      case "DROP": {
        const kind = w1 === "MATERIALIZED" ? "MATERIALIZED VIEW" : w1 || "statement";
        if (DROP_PRIVILEGED_KINDS.has(w1)) {
          markDisallowed(`DROP ${kind} (privileged)`, stmt);
        } else if (/\bCASCADE\b/.test(upper)) {
          markDestructive(`DROP ${kind} ... CASCADE`);
        } else if (!DROP_NON_DATA_KINDS.has(w1)) {
          // Data-holding objects (TABLE, SCHEMA, DATABASE, MATERIALIZED VIEW, SEQUENCE, TYPE,
          // DOMAIN) and anything not known to be harmless.
          markDestructive(`DROP ${kind}`);
        }
        break;
      }
      case "TRUNCATE":
        markDestructive("TRUNCATE");
        break;
      case "DELETE":
        markDestructive(!/\bWHERE\b/.test(upper) || TRIVIAL_WHERE_RE.test(upper) ? "DELETE without WHERE" : "DELETE");
        break;
      case "UPDATE":
        if (!/\bWHERE\b/.test(upper) || TRIVIAL_WHERE_RE.test(upper)) {
          markDestructive("UPDATE without WHERE");
        }
        break;
      case "INSERT":
      case "SELECT":
      case "VALUES":
      case "COMMENT":
      case "BEGIN":
      case "COMMIT":
      case "END":
      case "ROLLBACK":
      case "SAVEPOINT":
      case "RELEASE":
        break;
      case "START":
        if (w1 !== "TRANSACTION") markDisallowed(`unrecognised statement (${w0})`, stmt);
        break;
      case "WITH":
        if (/\bDELETE\b/.test(upper) || /\bTRUNCATE\b/.test(upper) || /\bDROP\b/.test(upper)) {
          markDestructive("DELETE in WITH query");
        } else if (/\bUPDATE\b/.test(upper) && !/\bWHERE\b/.test(upper)) {
          markDestructive("UPDATE without WHERE");
        }
        break;
      case "SET":
        if (/^SET (?:(?:LOCAL|SESSION) )?(?:ROLE|SESSION AUTHORIZATION)\b/.test(upper)) {
          markDisallowed("SET ROLE", stmt);
        }
        break;
      case "GRANT":
      case "REVOKE":
        markDisallowed(w0, stmt);
        break;
      case "DO":
        markDisallowed("DO block", stmt);
        break;
      case "COPY":
        markDisallowed(/\bPROGRAM\b/.test(upper) ? "COPY ... PROGRAM" : "COPY", stmt);
        break;
      case "ALTER": {
        const alterable = new Set([
          "TABLE",
          "TYPE",
          "SEQUENCE",
          "VIEW",
          "INDEX",
          "FUNCTION",
          "PROCEDURE",
          "DOMAIN",
          "POLICY",
          "MATERIALIZED",
          "TRIGGER",
          "PUBLICATION",
          "SCHEMA",
        ]);
        if (!alterable.has(w1)) {
          markDisallowed(`ALTER ${w1 || "statement"}`.trim(), stmt);
          break;
        }
        // DROP DEFAULT / DROP NOT NULL / DROP IDENTITY change metadata only; any other DROP removes something.
        // DROP DEFAULT / NOT NULL / IDENTITY / EXPRESSION / CONSTRAINT keep the stored rows; any other
        // DROP in ALTER TABLE/TYPE removes a column or attribute (COLUMN is optional in Postgres).
        const withoutBenign = upper.replace(
          /\bDROP\s+(?:DEFAULT|NOT\s+NULL|IDENTITY(?:\s+IF\s+EXISTS)?|EXPRESSION(?:\s+IF\s+EXISTS)?|CONSTRAINT)\b/g,
          " ",
        );
        if (/\bCASCADE\b/.test(upper)) {
          markDestructive(`ALTER ${w1} ... CASCADE`);
        } else if (w1 !== "PUBLICATION" && /\bDROP\b/.test(withoutBenign)) {
          markDestructive(`ALTER ${w1} ... DROP`);
        } else if (/\bOWNER\s+TO\b/.test(upper)) {
          markDisallowed(`ALTER ${w1} ... OWNER TO`, stmt);
        } else if (/\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b|\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/.test(upper)) {
          markDisallowed("DISABLE ROW LEVEL SECURITY", stmt);
        }
        break;
      }
      case "CREATE": {
        let k = 1;
        while (["OR", "REPLACE", "UNIQUE", "TEMP", "TEMPORARY", "UNLOGGED", "GLOBAL", "LOCAL", "MATERIALIZED", "CONSTRAINT", "RECURSIVE", "TRUSTED"].includes(words[k] ?? "")) {
          k++;
        }
        const kind = words[k] ?? "";
        if (["TABLE", "INDEX", "VIEW", "SCHEMA", "TYPE", "DOMAIN", "SEQUENCE", "POLICY", "TRIGGER"].includes(kind)) {
          break;
        }
        if (kind === "FUNCTION" || kind === "PROCEDURE") {
          for (const m of stmt.matchAll(/__lit_(\d+)__/g)) {
            const body = literals[Number(m[1])] ?? "";
            if (inspectRoutineBody(body, reasons, disallowed)) destructive = true;
          }
          break;
        }
        if (kind === "EXTENSION") {
          const nameMatch = /\bEXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?("[^"]*"|[\w-]+)/i.exec(stmt);
          const extName = (nameMatch?.[1] ?? "").replace(/"/g, "").toLowerCase();
          if (!SAFE_EXTENSIONS.has(extName)) {
            markDisallowed(`CREATE EXTENSION ${extName || "?"}`, stmt);
          }
          break;
        }
        markDisallowed(`CREATE ${kind || "statement"}`.trim(), stmt);
        break;
      }
      default:
        markDisallowed(`unrecognised statement (${w0 || "?"})`, stmt);
    }
  }

  return { statementCount, destructive, disallowed, reasons: Array.from(reasons) };
}

export function requiresSqlConfirmation(sql: string): boolean {
  const report = analyzeSqlSafety(sql);
  return report.destructive || report.disallowed.length > 0;
}

const RAW_SQL_CALL_RE =
  /(?:\$(?:executeRaw|queryRaw)(?:Unsafe)?\s*(?=[`(])|\bsql\s*(?=`)|\.query\s*(?=\())/g;

function readJsStringLiteral(src: string, start: number): string | null {
  const quote = src[start];
  if (quote !== "`" && quote !== '"' && quote !== "'") return null;
  let out = "";
  let i = start + 1;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\\") {
      out += src[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (c === quote) return out;
    if (quote === "`" && c === "$" && src[i + 1] === "{") {
      let depth = 1;
      i += 2;
      while (i < src.length && depth > 0) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}") depth--;
        i++;
      }
      out += " 0 ";
      continue;
    }
    if (quote !== "`" && c === "\n") return null;
    out += c;
    i++;
  }
  return null;
}

/** SQL strings passed to raw-query calls or `sql` tagged templates in JS/TS source. */
export function extractRawSqlStrings(source: string): string[] {
  const found: string[] = [];
  for (const m of source.matchAll(RAW_SQL_CALL_RE)) {
    let i = (m.index ?? 0) + m[0].length;
    if (source[i] === "(") {
      i++;
      while (i < source.length && /\s/.test(source[i]!)) i++;
    }
    const literal = readJsStringLiteral(source, i);
    if (literal !== null) found.push(literal);
  }
  return found;
}

/**
 * Validates an npm package name strictly (no leading hyphens/flags, no shell expansion, no pinned downgrades).
 */
export function assertSafePackage(pkgSpec: string): string {
  const trimmed = pkgSpec.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed.startsWith("~") || !NPM_NAME_RE.test(trimmed)) {
    throw new Error(`Guardrail: invalid npm package name "${pkgSpec}"`);
  }

  const baseName = trimmed.startsWith("@")
    ? `@${trimmed.slice(1).split("@")[0]}`
    : trimmed.split("@")[0];

  if (PROTECTED_PACKAGES.has(baseName)) {
    throw new Error(
      `Guardrail: "${baseName}" is pinned by the base template and cannot be reinstalled or downgraded`,
    );
  }

  if (UNSUPPORTED_NATIVE_PACKAGES[baseName]) {
    throw new Error(
      `Guardrail: "${baseName}" requires native postinstall binaries which are blocked in the sandbox. ${UNSUPPORTED_NATIVE_PACKAGES[baseName]}`,
    );
  }

  return trimmed;
}

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "OpenAI/OpenRouter-style key", re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "Stripe live/restricted key", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/ },
  { name: "AWS Access Key ID", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub PAT", re: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { name: "Supabase PAT", re: /\bsbp_[A-Za-z0-9]{20,}\b/ },
  { name: "Groq API key", re: /\bgsk_[A-Za-z0-9]{20,}\b/ },
  { name: "NVIDIA API key", re: /\bnvapi-[A-Za-z0-9_-]{20,}\b/ },
  { name: "Private key block", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: "Hardcoded JWT / Supabase key", re: /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/ },
];

const PROCESS_ENV_RE = /\bprocess\.env\.([A-Z0-9_]+)\b/g;

// One emoji "unit": a flag, a keycap, or a pictograph with optional VS16/skin tone and ZWJ joins.
const EMOJI_SEQUENCE_SRC = String.raw`\p{Regional_Indicator}{2}|[#*0-9]️?⃣|\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier})?(?:‍\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier})?)*`;
// Plain typographic symbols that Unicode also lists as pictographic. Kept unless written with VS16.
const TYPOGRAPHIC_SYMBOLS = new Set(
  Array.from("©®™‼⁉↔↕↖↗↘↙↩↪⌘⏎▪▫▶◀◻◼☐☑☒✓✔✕✖✗✘★☆♠♣♥♦♡♢♤♧➡⬅⬆⬇⤴⤵〰"),
);

function isTypographicSymbol(seq: string): boolean {
  return seq.length === 1 && TYPOGRAPHIC_SYMBOLS.has(seq);
}

function containsRealEmoji(content: string): boolean {
  for (const m of content.matchAll(new RegExp(EMOJI_SEQUENCE_SRC, "gu"))) {
    if (!isTypographicSymbol(m[0])) return true;
  }
  return false;
}

const PURPLE_UTILITY_SRC = String.raw`(?<![\w-])(bg|text|from|via|to|border(?:-[xytrbl])?|ring-offset|ring|outline|divide|shadow|fill|stroke|accent|caret|decoration|placeholder)-(?:purple|violet|indigo|fuchsia)-(50|[1-9]00|950)(?![\w-])`;
const TAILWIND_PURPLE_RE = new RegExp(PURPLE_UTILITY_SRC);
const HEX_COLOR_RE = /#([0-9a-fA-F]{6})\b/g;
const GRADIENT_CLASS_SRC = String.raw`(?<![\w-])(?:bg-gradient-to-(?:tr|tl|br|bl|r|l|t|b)|bg-linear-(?:to-(?:tr|tl|br|bl|r|l|t|b)|\d+|\[[^\]\s]*\])|bg-radial(?:-\[[^\]\s]*\]|-[a-z]+(?:-[a-z]+)*)?|bg-conic(?:-\[[^\]\s]*\]|-\d+)?)(?![\w-])`;
const TAILWIND_GRADIENT_RE = new RegExp(GRADIENT_CLASS_SRC);
const CSS_GRADIENT_SRC = String.raw`(?<![\w-])(?:repeating-)?(?:linear|radial|conic)-gradient\s*\(`;
const CSS_GRADIENT_RE = new RegExp(CSS_GRADIENT_SRC, "i");
const NEUTRAL_HEX = "#475569";

function isUiPolicyFile(norm: string): boolean {
  if (norm.startsWith("src/generated/") || norm.includes("/src/generated/")) return false;
  return (norm.startsWith("src/") || norm.startsWith("pages/")) && /\.(ts|tsx|js|jsx|css)$/.test(norm);
}

function hasPurpleColor(content: string): boolean {
  if (TAILWIND_PURPLE_RE.test(content)) return true;
  for (const m of content.matchAll(HEX_COLOR_RE)) {
    if (m[1] && isPurpleHexColor(m[1])) return true;
  }
  return false;
}

function hasGradient(content: string): boolean {
  return TAILWIND_GRADIENT_RE.test(content) || CSS_GRADIENT_RE.test(content);
}

export function isPurpleHexColor(hex: string): boolean {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return false;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return b >= 120 && b - g >= 35 && r - g >= 8 && b >= r - 25;
}

export function detectUiPolicyFromContext(params: {
  prompt?: string;
  clarificationAnswers?: Record<string, string>;
  design?: {
    primaryColor?: string;
    accentColor?: string;
    backgroundColor?: string;
    surfaceColor?: string;
  };
}): {
  allowEmojis: boolean;
  allowPurple: boolean;
  allowGradients: boolean;
  googleOAuthEnabled?: boolean;
} {
  const combinedText = [
    params.prompt ?? "",
    ...Object.values(params.clarificationAnswers ?? {}),
  ].join(" ");

  const promptAsksPurple =
    /\b(purple|violet|indigo|lavender|plum|lilac|amethyst|fuchsia|magenta)\b/i.test(combinedText);
  const designAsksPurple = Boolean(
    (params.design?.primaryColor && isPurpleHexColor(params.design.primaryColor)) ||
      (params.design?.accentColor && isPurpleHexColor(params.design.accentColor)) ||
      (params.design?.backgroundColor && isPurpleHexColor(params.design.backgroundColor)) ||
      (params.design?.surfaceColor && isPurpleHexColor(params.design.surfaceColor)),
  );
  const promptAsksGradient = /\b(gradient|gradients|mesh\s+bg|aurora)\b/i.test(combinedText);

  return {
    allowEmojis: false,
    allowPurple: promptAsksPurple || designAsksPurple,
    allowGradients: promptAsksGradient,
  };
}

export function validateSourceFileUiPolicy(
  relPath: string,
  content: string,
  policy: UiGuardPolicy = {},
): GuardViolation[] {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!isUiPolicyFile(norm)) {
    return [];
  }

  const out: GuardViolation[] = [];
  if (!policy.allowEmojis && containsRealEmoji(content)) {
    out.push({
      file: norm,
      rule: "no-emoji-in-code",
      message:
        "Do not write Unicode emojis in generated code or UI. Import crisp icons from pre-installed `lucide-react` (or use clean inline SVG / plain text) instead.",
    });
  }

  if (!policy.allowPurple && hasPurpleColor(content)) {
    out.push({
      file: norm,
      rule: "no-unrequested-purple",
      message:
        "Do not default to purple/violet/indigo/fuchsia colors when no purple palette was requested. Use theme CSS tokens (var(--app-bg), var(--app-surface), var(--app-primary), var(--app-accent)) or neutral slate/zinc classes.",
    });
  }

  if (!policy.allowGradients && hasGradient(content)) {
    out.push({
      file: norm,
      rule: "no-unrequested-gradient",
      message:
        "Do not add unrequested CSS/Tailwind gradients. Use clean solid surfaces (bg-[var(--app-surface)], bg-[var(--app-bg)]) with subtle 1px borders (border-[var(--app-border)]) instead.",
    });
  }

  return out;
}

function mapPurpleUtility(prefix: string, shade: number): string {
  if (prefix === "shadow") return `shadow-zinc-${shade}`;
  if (shade >= 500) return `${prefix}-[var(--app-primary)]`;
  if (prefix === "bg" && shade <= 100) return "bg-[var(--app-surface)]";
  if (prefix.startsWith("border") || prefix === "divide") return `${prefix}-[var(--app-border)]`;
  return `${prefix}-zinc-${shade}`;
}

function summarizeExamples(examples: string[]): string {
  const unique = Array.from(new Set(examples));
  const shown = unique.slice(0, 4).join(", ");
  return unique.length > 4 ? `${shown}, ...` : shown;
}

/** Index just past the `)` closing the `(` at `openIdx`, or -1. */
function findClosingParen(content: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < content.length; i++) {
    const c = content[i];
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * Deterministic in-place repair of UI policy hits (emoji, unrequested purple, unrequested
 * gradients) so a whole generated file is not thrown away for one class name. Content returned
 * here always passes `validateSourceFileUiPolicy` with the same policy.
 */
export function autoFixUiPolicy(
  relPath: string,
  content: string,
  policy: UiGuardPolicy = {},
): { content: string; fixes: string[] } {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!isUiPolicyFile(norm)) {
    return { content, fixes: [] };
  }
  const fixes: string[] = [];
  let out = content;

  if (!policy.allowGradients && hasGradient(out)) {
    let count = 0;
    out = out.replace(new RegExp(GRADIENT_CLASS_SRC, "g"), (_m, offset: number, whole: string) => {
      count++;
      // Pick a dark token when the gradient started from a dark stop (likely white text on top).
      const after = whole.slice(offset, offset + 240).split(/["'`]/)[0] ?? "";
      const before = whole.slice(Math.max(0, offset - 240), offset).split(/["'`]/).pop() ?? "";
      const stop = /(?<![\w-])from-[a-z]+-(\d{2,3})(?![\w-])/.exec(`${before} ${after}`);
      return stop && Number(stop[1]) >= 500 ? "bg-[var(--app-primary)]" : "bg-[var(--app-surface)]";
    });

    const cssRe = new RegExp(CSS_GRADIENT_SRC, "gi");
    let rebuilt = "";
    let last = 0;
    for (let m = cssRe.exec(out); m; m = cssRe.exec(out)) {
      const openIdx = m.index + m[0].length - 1;
      const end = findClosingParen(out, openIdx);
      if (end === -1) break;
      rebuilt += `${out.slice(last, m.index)}var(--app-surface)`;
      last = end;
      cssRe.lastIndex = end;
      count++;
    }
    out = rebuilt + out.slice(last);
    out = out
      .replace(/var\(--app-surface\)(?:\s*,\s*var\(--app-surface\))+/g, "var(--app-surface)")
      .replace(/background-image(\s*:\s*)var\(--app-surface\)/gi, "background$1var(--app-surface)")
      .replace(/backgroundImage(\s*:\s*)(["'`])var\(--app-surface\)\2/g, "background$1$2var(--app-surface)$2");
    if (count > 0) fixes.push(`replaced ${count} unrequested gradient(s) with solid theme surfaces`);
  }

  if (!policy.allowPurple && hasPurpleColor(out)) {
    const examples: string[] = [];
    let count = 0;
    out = out.replace(new RegExp(PURPLE_UTILITY_SRC, "g"), (match: string, prefix: string, shade: string) => {
      const mapped = mapPurpleUtility(prefix, Number(shade));
      examples.push(`${match} -> ${mapped}`);
      count++;
      return mapped;
    });
    out = out.replace(HEX_COLOR_RE, (match: string, hex: string, offset: number, whole: string) => {
      if (!isPurpleHexColor(hex)) return match;
      const inArbitraryClass = whole.slice(Math.max(0, offset - 2), offset) === "-[" && whole[offset + 7] === "]";
      const mapped = inArbitraryClass ? "var(--app-primary)" : NEUTRAL_HEX;
      examples.push(`${match} -> ${mapped}`);
      count++;
      return mapped;
    });
    if (count > 0) fixes.push(`replaced ${count} unrequested purple color(s): ${summarizeExamples(examples)}`);
  }

  if (!policy.allowEmojis && containsRealEmoji(out)) {
    let removed = 0;
    let plain = 0;
    out = out.replace(
      new RegExp(`( ?)(${EMOJI_SEQUENCE_SRC})( ?)`, "gu"),
      (match: string, pre: string, seq: string, post: string) => {
        if (isTypographicSymbol(seq)) return match;
        const base = seq.replace(/️/g, "");
        if (isTypographicSymbol(base)) {
          plain++;
          return `${pre}${base}${post}`;
        }
        removed++;
        return pre && post ? " " : "";
      },
    );
    if (removed > 0) fixes.push(`removed ${removed} emoji`);
    if (plain > 0) fixes.push(`converted ${plain} emoji-style symbol(s) to plain text symbols`);
  }

  return { content: out, fixes };
}

const ROOT_SOURCE_DIRS = new Set([
  "components",
  "lib",
  "hooks",
  "utils",
  "types",
  "actions",
  "services",
  "server",
]);

/**
 * Validates that agent-authored application files follow the Next.js 16 `src/` App Router layout
 * rather than legacy `pages/`, `middleware.ts`, or root `app/` / `components/` drift.
 */
export function validateSourceWriteLayout(relPath: string): GuardViolation[] {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const violations: GuardViolation[] = [];

  if (
    norm === "middleware.ts" ||
    norm === "src/middleware.ts" ||
    norm === "middleware.js" ||
    norm === "src/middleware.js"
  ) {
    violations.push({
      file: norm,
      rule: "no-legacy-middleware",
      message: "In Next.js 16, use src/proxy.ts (export function proxy) instead of middleware.ts.",
    });
  }

  if (norm.startsWith("pages/") || norm.startsWith("src/pages/")) {
    violations.push({
      file: norm,
      rule: "no-pages-router",
      message: "Use App Router (src/app/**) instead of legacy pages/ router.",
    });
  }

  if (norm.startsWith("app/")) {
    violations.push({
      file: norm,
      rule: "no-root-app-dir",
      message: `This template uses src/app/** (not root app/). Write to src/${norm} instead.`,
    });
  } else {
    const firstSeg = norm.split("/")[0] ?? "";
    if (norm.includes("/") && ROOT_SOURCE_DIRS.has(firstSeg)) {
      violations.push({
        file: norm,
        rule: "no-root-source-dir",
        message: `This template maps @/* to ./src/*. Write source files under src/${norm} instead of root ${firstSeg}/.`,
      });
    }
  }

  return violations;
}

/**
 * Pre-write policy check run synchronously inside writeFile/applyPatch tools.
 */
export function validateToolWritePolicy(
  relPath: string,
  content: string,
  policy: UiGuardPolicy = {},
): GuardViolation[] {
  return [
    ...validateSourceWriteLayout(relPath),
    ...validateSourceFileUiPolicy(relPath, content, policy),
  ];
}

// Destructive SQL is only looked for where SQL actually lives: migration/schema files and raw SQL
// strings in source code. UI copy such as "drag and drop table rows" is never SQL.
function findDestructiveSqlInFile(norm: string, content: string): string[] {
  if (/\.(sql|prisma)$/i.test(norm)) {
    const report = analyzeSqlSafety(content);
    return report.destructive ? report.reasons.filter((r) => !isNonDestructiveReason(r)) : [];
  }
  if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(norm)) return [];
  const reasons = new Set<string>();
  for (const sql of extractRawSqlStrings(content)) {
    const report = analyzeSqlSafety(sql);
    // A guarded `DELETE ... WHERE id = $1` in a route handler is ordinary CRUD, not a wipe.
    for (const r of report.reasons) {
      if (!isNonDestructiveReason(r) && r !== "DELETE") reasons.add(r);
    }
  }
  return Array.from(reasons);
}

function isNonDestructiveReason(reason: string): boolean {
  if (reason.endsWith("(privileged)")) return true;
  return !/^(?:DROP|TRUNCATE|DELETE|ALTER .* (?:DROP|CASCADE)|UPDATE without WHERE)/.test(reason);
}

function stripLeadingComments(content: string): string {
  return content.replace(/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)+/, "");
}

/**
 * Fast (<50ms) static gate run before `next build` and before pushing to GitHub.
 */
export function scanAntiLegacyAndSecrets(
  files: Array<{ path: string; content: string }>,
  opts: { allowDestructiveSql?: boolean } & UiGuardPolicy = {},
): GuardViolation[] {
  const violations: GuardViolation[] = [];

  for (const { path, content } of files) {
    const norm = path.replace(/\\/g, "/").replace(/^\.\//, "");
    if (norm.startsWith("src/generated/") || norm.includes("/src/generated/")) {
      continue;
    }

    violations.push(...validateSourceWriteLayout(norm));
    violations.push(...validateSourceFileUiPolicy(norm, content, opts));

    if (/\b(getServerSideProps|getStaticProps|getInitialProps)\b/.test(content)) {
      violations.push({
        file: norm,
        rule: "no-legacy-data-fetching",
        message: "Use React Server Components or Route Handlers instead of getServerSideProps/getStaticProps.",
      });
    }

    if (
      norm === "src/app/page.tsx" &&
      content.includes("Next.js App Router + Tailwind v4 + Supabase SSR base template")
    ) {
      violations.push({
        file: norm,
        rule: "no-untouched-template-home",
        message:
          "src/app/page.tsx still renders the base template placeholder ('App Ready'). Replace src/app/page.tsx with the actual home page for the user's app.",
      });
    }

    if (/from\s+["']next\/router["']/.test(content)) {
      violations.push({
        file: norm,
        rule: "no-next-router",
        message: 'Import router hooks from "next/navigation", not "next/router".',
      });
    }

    if (content.includes("@supabase/auth-helpers-nextjs")) {
      violations.push({
        file: norm,
        rule: "no-deprecated-supabase-helpers",
        message: 'Use "@supabase/ssr" instead of deprecated "@supabase/auth-helpers-nextjs".',
      });
    }

    if (norm.endsWith(".css") && /@tailwind\s+(base|components|utilities)\s*;/.test(content)) {
      violations.push({
        file: norm,
        rule: "tailwind-v4-import",
        message: 'Tailwind v4 uses `@import "tailwindcss";` instead of `@tailwind base;`.',
      });
    }

    if (norm === "prisma/schema.prisma" && /\burl\s*=\s*env\s*\(/.test(content)) {
      violations.push({
        file: norm,
        rule: "no-prisma-v6-datasource-url",
        message:
          "Prisma 7 does not allow `url = env(...)` inside prisma/schema.prisma; datasource URL is configured in prisma.config.ts.",
      });
    }

    if (
      opts.googleOAuthEnabled === false &&
      norm.startsWith("src/") &&
      /\.(ts|tsx|js|jsx)$/i.test(norm) &&
      /(?:signInWithOAuth\s*\([\s\S]{0,160}?provider\s*:\s*["']google["']|\/auth\/v1\/authorize\?[^"'\s]*provider=google)/.test(
        content,
      )
    ) {
      violations.push({
        file: norm,
        rule: "no-disabled-oauth-provider",
        message:
          "Google OAuth is not enabled on the connected Supabase project (SUPABASE_GOOGLE_CLIENT_ID / SUPABASE_GOOGLE_CLIENT_SECRET were not configured). Remove the Google OAuth button/handler and keep Email + Password auth only.",
      });
    }

    if (!opts.allowDestructiveSql) {
      const reasons = findDestructiveSqlInFile(norm, content);
      if (reasons.length > 0) {
        violations.push({
          file: norm,
          rule: "no-destructive-sql",
          message: `Destructive SQL (${reasons.join(", ")}) is blocked unless explicitly confirmed by the user.`,
        });
      }
    }

    // Server-side secret exfiltration guard: prevent reading .env* files or serializing entire process.env
    if (/\.(ts|tsx|js|jsx)$/.test(norm)) {
      if (/readFile(?:Sync)?\s*\([^)]*["'`]\.env/i.test(content)) {
        violations.push({
          file: norm,
          rule: "no-env-file-read",
          message: "Generated application code must never read .env files directly from disk.",
        });
      }
      if (/(?:JSON\.stringify|NextResponse\.json|Response\.json)\s*\(\s*(?:\{[^}]*\.\.\.)?process\.env\b/.test(content)) {
        violations.push({
          file: norm,
          rule: "no-bulk-env-serialization",
          message: "Never serialize or return process.env directly in HTTP responses.",
        });
      }
    }

    const isClientFile = /^["']use client["']\s*;?/.test(stripLeadingComments(content));
    if (isClientFile) {
      if (
        /\bsupabase\s*\.\s*from\s*\(/.test(content) ||
        /from\s+["'](?:@\/lib\/prisma|@prisma\/client)["']/.test(content)
      ) {
        violations.push({
          file: norm,
          rule: "no-client-db-call",
          message:
            "Database queries must stay on the server (/api/* or Server Components via getPrisma()). Never call supabase.from() or import Prisma in a 'use client' file.",
        });
      }
      if (content.includes("SUPABASE_SERVICE_ROLE_KEY")) {
        violations.push({
          file: norm,
          rule: "no-server-secret-in-client",
          message: "SUPABASE_SERVICE_ROLE_KEY must never be referenced in a 'use client' file.",
        });
      }
      for (const match of content.matchAll(PROCESS_ENV_RE)) {
        const envName = match[1];
        if (envName && !envName.startsWith("NEXT_PUBLIC_") && envName !== "NODE_ENV") {
          violations.push({
            file: norm,
            rule: "no-server-secret-in-client",
            message: `Server env "${envName}" cannot be accessed inside a 'use client' file; use NEXT_PUBLIC_* or move logic to a Server Action / Route Handler.`,
          });
        }
      }
    }

    for (const { name, re } of SECRET_PATTERNS) {
      if (re.test(content)) {
        violations.push({
          file: norm,
          rule: "no-hardcoded-secret",
          message: `Detected possible hardcoded ${name}. Use environment variables instead.`,
        });
      }
    }
  }

  return violations;
}

const PRISMA_BLOCK_HEADER_RE = /^([ \t]*(?:generator|datasource)\s+[A-Za-z_]\w*\s*\{)([^\n]+)$/;
const PRISMA_ASSIGNMENT_RE = /([A-Za-z_]\w*)\s*=\s*(?:"[^"]*"|'[^']*'|\[[^\]]*\]|[^ \t\}]+)/g;

/**
 * Prisma 7's WASM schema parser rejects single-line `generator` / `datasource` blocks (`P1012`)
 * and rejects `url = env(...)` inside `schema.prisma` (`prisma.config.ts` provides the URL).
 * Expands any single-line `generator`/`datasource` declarations onto separate indented lines.
 */
export function normalizePrismaSchema(raw: string): string {
  if (!raw.trim()) return raw;
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];

  for (const line of lines) {
    const m = PRISMA_BLOCK_HEADER_RE.exec(line);
    if (!m) {
      out.push(line);
      continue;
    }

    const prefix = m[1]!;
    let tail = m[2]!.trim();
    const isDatasource = /^\s*datasource\b/.test(prefix);
    const closedOnSameLine = tail.endsWith("}");
    if (closedOnSameLine) {
      tail = tail.slice(0, -1).trim();
    }

    const assignments: string[] = [];
    for (const am of tail.matchAll(PRISMA_ASSIGNMENT_RE)) {
      const prop = am[0]!.trim();
      const key = am[1]!;
      if (isDatasource && key === "url") continue;
      assignments.push(prop);
    }

    if (assignments.length === 0 && !closedOnSameLine) {
      out.push(line);
      continue;
    }

    out.push(prefix.trimStart());
    for (const prop of assignments) {
      out.push(`  ${prop}`);
    }
    if (closedOnSameLine) {
      out.push("}");
    }
  }

  return out.join("\n");
}
