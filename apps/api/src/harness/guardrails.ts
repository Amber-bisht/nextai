import { join, resolve, relative } from "node:path";

/**
 * Deterministic guardrails for agent tool calls and generated code.
 * Enforces path sandboxing, package pinning, anti-legacy Next.js checks,
 * and client-side secret leak detection.
 */

const PROTECTED_PATHS = new Set([
  "package.json",
  "package-lock.json",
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

const PROTECTED_PACKAGES = new Set([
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
]);

const NPM_NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(@[\w.-]+)?$/i;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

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

/**
 * Resolves a relative path inside `sandboxRoot`, throwing if it escapes
 * the sandbox, reads secret `.env*` files, or targets a protected file.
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

  const resolvedBase = rel.split("/").pop() ?? rel;
  if (!opts.allowEnvFiles && (ENV_FILE_RE.test(rel) || ENV_FILE_RE.test(resolvedBase))) {
    throw new Error(`Guardrail: access to secret env file "${rel}" is blocked`);
  }

  return absTarget;
}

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

export function sanitizePromptInput(prompt: string): string {
  return prompt.replace(/\0/g, "").trim();
}

export function redactConnectionSecrets(text: string): string {
  return text.replace(
    /\b(postgres(?:ql)?:\/\/[^:\s/]+):([^\s/]+)@([^\s:/]+(?::\d+)?)/gi,
    "$1:***@$3",
  );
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
 * Validates an npm package name and blocks downgrading/modifying pinned core packages.
 */
export function assertSafePackage(pkgSpec: string): string {
  const trimmed = pkgSpec.trim();
  if (!NPM_NAME_RE.test(trimmed)) {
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

function stripLeadingComments(content: string): string {
  return content.replace(/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)+/, "");
}

/**
 * Fast (<50ms) static gate run before `next build` and before pushing to GitHub.
 * Catches legacy Next.js patterns, destructive SQL, and client-side secret leaks deterministically.
 */
export function scanAntiLegacyAndSecrets(
  files: Array<{ path: string; content: string }>,
  opts: { allowDestructiveSql?: boolean } = {},
): GuardViolation[] {
  const violations: GuardViolation[] = [];

  for (const { path, content } of files) {
    const norm = path.replace(/\\/g, "/");

    if (norm === "middleware.ts" || norm === "src/middleware.ts") {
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
