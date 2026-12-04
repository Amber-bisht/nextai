import { existsSync, realpathSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { basename, dirname, relative, resolve } from "node:path";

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

/**
 * Resolves a relative path inside `sandboxRoot`, blocking traversal, symlinks escaping
 * `sandboxRoot`, secret `.env*` files, and protected template files.
 */
export function assertSafePath(
  sandboxRoot: string,
  relPath: string,
  opts: { allowProtected?: boolean; allowEnvFiles?: boolean } = {},
): string {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\0")) {
    throw new Error(`Guardrail: invalid relative path "${relPath}"`);
  }

  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized === ".git" || normalized.startsWith(".git/")) {
    throw new Error(`Guardrail: cannot access .git directory ("${relPath}")`);
  }

  const baseName = normalized.split("/").pop() ?? normalized;
  if (!opts.allowEnvFiles && (ENV_FILE_RE.test(normalized) || ENV_FILE_RE.test(baseName))) {
    throw new Error(`Guardrail: access to secret env file "${normalized}" is blocked`);
  }

  if (!opts.allowProtected && PROTECTED_PATHS.has(normalized)) {
    throw new Error(`Guardrail: "${normalized}" is a protected file`);
  }

  const absRoot = resolve(sandboxRoot);
  const absTarget = resolve(absRoot, normalized);
  const rel = relative(absRoot, absTarget).replace(/\\/g, "/");

  if (!rel || rel.startsWith("..") || rel.includes("/../")) {
    throw new Error(`Guardrail: path traversal blocked ("${relPath}")`);
  }

  // Symlink escape guard on host filesystem when sandboxRoot exists locally
  if (existsSync(absRoot)) {
    const realRoot = realpathSync(absRoot);
    const existing = findNearestExistingAncestor(absTarget);
    if (existing) {
      const realExisting = realpathSync(existing);
      const realRel = relative(realRoot, realExisting).replace(/\\/g, "/");
      if (realRel.startsWith("..") || realRel.includes("/../")) {
        throw new Error(`Guardrail: symlink traversal blocked ("${relPath}")`);
      }
    }
  }

  const resolvedBase = rel.split("/").pop() ?? rel;
  if (!opts.allowEnvFiles && (ENV_FILE_RE.test(rel) || ENV_FILE_RE.test(resolvedBase))) {
    throw new Error(`Guardrail: access to secret env file "${rel}" is blocked`);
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
export function sanitizeEnvVars(raw?: Record<string, string>): Record<string, string> {
  if (!raw) return {};
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(
        `Guardrail: invalid env var key "${k}". Use uppercase letters, digits, and underscores (e.g. AWS_S3_BUCKET).`,
      );
    }
    const val = String(v ?? "").replace(/[\r\n\0]/g, "");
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

function isPrivateOrReservedIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const parts = ip.split(".").map(Number);
    const [a, b] = parts;
    if (a === undefined || b === undefined) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast/reserved
    return false;
  }
  if (kind === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::1" || lower === "::" || lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) {
      return true;
    }
    if (lower.startsWith("::ffff:")) {
      return isPrivateOrReservedIp(lower.slice(7));
    }
    return false;
  }
  return true;
}

/**
 * SSRF guard for user-provided custom DATABASE_URL / DIRECT_URL strings.
 */
export async function assertSafeExternalPostgresUrl(rawUrl: string): Promise<string> {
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
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Guardrail: private or local database hosts are blocked (SSRF protection).");
  }

  if (isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error("Guardrail: private/loopback/metadata IP addresses are blocked.");
    }
    return parsed.toString();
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

  return parsed.toString();
}

const DESTRUCTIVE_INTENT_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "delete/wipe database", re: /\b(delete|drop|wipe|erase|destroy|purge|clear|reset)\s+(all\s+)?(the\s+)?(db|database|databases|tables?|schemas?|supabase|records|rows|all\s+data)\b/i },
  { label: "truncate/drop SQL", re: /\b(drop\s+(database|schema|table)|truncate\s+table)\b/i },
  { label: "delete production/repo", re: /\b(delete|destroy|wipe)\s+(the\s+)?(prod|production|github\s+repo|repository|all\s+users)\b/i },
  { label: "shell wipe", re: /\brm\s+-rf\b/i },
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

const DESTRUCTIVE_SQL_RE = /\b(DROP\s+(?:DATABASE|SCHEMA|TABLE)\b|TRUNCATE\s+(?:TABLE\s+)?[A-Za-z0-9_."]+|DELETE\s+FROM\s+[A-Za-z0-9_."]+\s*(?:;|$))/i;
const PROCESS_ENV_RE = /\bprocess\.env\.([A-Z0-9_]+)\b/g;
const EMOJI_RE = /\p{Extended_Pictographic}|[\u2600-\u27BF]\uFE0F/u;
const TAILWIND_PURPLE_RE =
  /\b(?:bg|text|from|via|to|border|ring|shadow|fill|stroke)-(?:purple|violet|indigo|fuchsia)-(?:50|[1-9]00|950)\b/;
const HEX_COLOR_RE = /#([0-9a-fA-F]{6})\b/g;
const TAILWIND_GRADIENT_RE =
  /\b(?:bg-gradient-to-(?:r|l|t|b|tr|tl|br|bl)|bg-linear-to-|bg-radial-|bg-conic-)\b/;
const CSS_GRADIENT_RE = /\blinear-gradient\s*\(/i;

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
}): Required<UiGuardPolicy> {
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
  if (norm.startsWith("src/generated/") || norm.includes("/src/generated/")) {
    return [];
  }
  const isSourceUiFile =
    (norm.startsWith("src/") || norm.startsWith("pages/")) &&
    /\.(ts|tsx|js|jsx|css)$/.test(norm);
  if (!isSourceUiFile) {
    return [];
  }

  const out: GuardViolation[] = [];
  if (!policy.allowEmojis && EMOJI_RE.test(content)) {
    out.push({
      file: norm,
      rule: "no-emoji-in-code",
      message:
        "Do not write Unicode emojis in generated code or UI. Import crisp icons from pre-installed `lucide-react` (or use clean inline SVG / plain text) instead.",
    });
  }

  if (!policy.allowPurple) {
    let hasPurple = TAILWIND_PURPLE_RE.test(content);
    if (!hasPurple) {
      for (const m of content.matchAll(HEX_COLOR_RE)) {
        if (m[1] && isPurpleHexColor(m[1])) {
          hasPurple = true;
          break;
        }
      }
    }
    if (hasPurple) {
      out.push({
        file: norm,
        rule: "no-unrequested-purple",
        message:
          "Do not default to purple/violet/indigo/fuchsia colors when no purple palette was requested. Use theme CSS tokens (var(--app-bg), var(--app-surface), var(--app-primary), var(--app-accent)) or neutral slate/zinc classes.",
      });
    }
  }

  if (
    !policy.allowGradients &&
    (TAILWIND_GRADIENT_RE.test(content) || CSS_GRADIENT_RE.test(content))
  ) {
    out.push({
      file: norm,
      rule: "no-unrequested-gradient",
      message:
        "Do not add unrequested CSS/Tailwind gradients. Use clean solid surfaces (bg-[var(--app-surface)], bg-[var(--app-bg)]) with subtle 1px borders (border-[var(--app-border)]) instead.",
    });
  }

  return out;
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

    if (!opts.allowDestructiveSql && DESTRUCTIVE_SQL_RE.test(content)) {
      violations.push({
        file: norm,
        rule: "no-destructive-sql",
        message: "Destructive SQL (DROP/TRUNCATE/unguarded DELETE) is blocked unless explicitly confirmed by the user.",
      });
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
