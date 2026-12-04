import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PROTECTED_PACKAGES, type EnvVarSpec, type UiGuardPolicy } from "./guardrails";
import { resolvePaletteTokens, type DesignPreferences } from "./preflight";
import type { AppSpec, ConversationTurn } from "./state-machine";

export interface TemplateContext {
  agentsMd: string;
  dependencies: Record<string, string>;
}

export function loadTemplateContext(): TemplateContext {
  const templateDir = resolve(import.meta.dir, "../../../../templates/nextjs-supabase-base");
  let agentsMd = "";
  let dependencies: Record<string, string> = {};
  try {
    const agentsPath = join(templateDir, "AGENTS.md");
    if (existsSync(agentsPath)) {
      agentsMd = readFileSync(agentsPath, "utf8");
    }
    const pkgPath = join(templateDir, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        dependencies?: Record<string, string>;
      };
      dependencies = pkg.dependencies ?? {};
    }
  } catch {
    // Fallback to sandbox reads later
  }
  return { agentsMd, dependencies };
}

export function buildDesignCssBlock(design?: DesignPreferences): string {
  const tokens = resolvePaletteTokens(design);
  return `@import "tailwindcss";

:root {
  --app-bg: ${tokens.background};
  --app-surface: ${tokens.surface};
  --app-fg: ${tokens.foreground};
  --app-muted: ${tokens.muted};
  --app-primary: ${tokens.primary};
  --app-accent: ${tokens.accent};
  --app-border: ${tokens.border};
}

@theme inline {
  --color-background: var(--app-bg);
  --color-surface: var(--app-surface);
  --color-foreground: var(--app-fg);
  --color-muted: var(--app-muted);
  --color-primary: var(--app-primary);
  --color-accent: var(--app-accent);
  --color-border: var(--app-border);
}

body {
  background-color: var(--app-bg);
  color: var(--app-fg);
}
`;
}

export function buildDesignPromptSummary(
  design?: DesignPreferences,
  uiPolicy?: UiGuardPolicy,
): string {
  const tokens = resolvePaletteTokens(design);
  const rules = [
    `Theme Mode: ${tokens.themeMode}`,
    `Palette Preset: ${tokens.preset} | Style Mood: ${tokens.styleMood} | Font Style: ${tokens.fontStyle}`,
    `CSS Tokens already wired in src/app/globals.css: --app-bg=${tokens.background}, --app-surface=${tokens.surface}, --app-fg=${tokens.foreground}, --app-muted=${tokens.muted}, --app-primary=${tokens.primary}, --app-accent=${tokens.accent}, --app-border=${tokens.border}`,
    `Use these CSS variables (or Tailwind classes bg-[var(--app-bg)], bg-[var(--app-surface)], text-[var(--app-fg)], text-[var(--app-muted)], bg-[var(--app-primary)], text-[var(--app-accent)], border-[var(--app-border)]) consistently across pages.`,
    `Icon & Emoji Guardrail: NEVER emit Unicode emojis anywhere in JSX, headings, buttons, placeholders, or comments. Always use icons from pre-installed \`lucide-react\`.`,
  ];
  if (!uiPolicy?.allowPurple) {
    rules.push(
      `Color Guardrail: No purple/violet palette was requested — strictly stay inside the CSS tokens above and clean neutral slate/zinc colors. NEVER use \`purple-*\`, \`violet-*\`, \`indigo-*\`, \`fuchsia-*\` classes or purple hex values.`,
    );
  }
  if (!uiPolicy?.allowGradients) {
    rules.push(
      `Surface Guardrail: Build crisp solid surfaces with 1px \`border-[var(--app-border)]\` borders; avoid unrequested CSS/Tailwind hero gradients (\`bg-gradient-to-*\`, \`linear-gradient\`).`,
    );
  }
  return rules.join("\n");
}

export function buildEnvManifestPrompt(envKeys: string[], envSpecs?: EnvVarSpec[]): string {
  const configuredSet = new Set(envKeys);
  const unconfigured = (envSpecs ?? []).filter((s) => !configuredSet.has(s.name));

  const sections: string[] = [];
  if (envKeys.length === 0) {
    sections.push(
      "Configured environment variable keys: NONE (Skip-DB mode unless DB keys are added — build self-contained/local-state or graceful fallback routes without requiring DATABASE_URL or Supabase Auth).",
    );
  } else {
    sections.push(
      [
        `Configured environment variable keys (values are already stored securely in .env.local — NEVER read .env.local and NEVER hardcode secret values):`,
        ...envKeys.map((k) => `- ${k}`),
        `Use ONLY these exact env var names via process.env.<KEY>. Keep non-NEXT_PUBLIC_* keys strictly on the server (Route Handlers / Server Components / Server Actions).`,
      ].join("\n"),
    );
  }

  if (unconfigured.length > 0) {
    sections.push(
      [
        `Declared plan env vars currently UNCONFIGURED (user left blank/deferred — NEVER crash when missing):`,
        ...unconfigured.map(
          (s) =>
            `- ${s.name} (${s.valueType}${s.required ? ", required" : ", optional"})${s.description ? `: ${s.description}` : ""}`,
        ),
        `For unconfigured optional env vars, ALWAYS check \`process.env.<KEY>\` at runtime and render a clean demo/fallback mode or disabled/setup-required state without throwing unhandled errors or hardcoding dummy keys.`,
      ].join("\n"),
    );
  }

  return sections.join("\n\n");
}

export function buildPlannerArchitectureContract(
  hasDatabase: boolean,
  agentsMd: string,
  deps: Record<string, string>,
): string {
  const protectedList = Array.from(PROTECTED_PACKAGES).join(", ");
  const dbRules = hasDatabase
    ? `- Frontend ('use client'): ONLY Supabase Auth, Storage uploads, and fetch('/api/*'). NEVER call supabase.from() or Prisma on the client.
- Backend (/api/* Route Handlers, Server Components, Server Actions): Verify auth with supabase.auth.getUser() (if auth enabled), then query Postgres via Prisma 7 (getPrisma()).
- prismaSchema: complete valid Prisma 7 schema starting with generator client { provider = "prisma-client" output = "../src/generated/prisma" } and datasource db { provider = "postgresql" } WITHOUT url = env(...) when dbTables > 0, else "".`
    : `- Skip-DB mode: NO DATABASE_URL or Supabase project is attached. Set dbTables: [], prismaSchema: "", storageBuckets: [], sqlMigration: "" and avoid requiring Prisma or Supabase Auth credentials at runtime.`;

  return `You are a Next.js 16 App Router + TypeScript + Tailwind v4 architect.
Architecture contract:
${dbRules}
- Output strict JSON with keys:
  - appName (kebab-case)
  - summary (1-2 sentences)
  - implementationPlan (3-6 concise build steps describing pages, APIs, auth/storage, and schema)
  - routes (array starting with '/')
  - apiRoutes (array including '/api/health')
  - dbTables (array of model/table names)
  - prismaSchema (Prisma 7 schema string or "")
  - storageBuckets (array of Supabase Storage bucket names if app needs uploads, else [])
  - sqlMigration (optional extra Postgres DDL/extensions if needed, else "")
  - envSpecs (array of typed non-DB environment variables required or optionally used by the app so the UI can dynamically ask the user for Name : Value inputs after planning, else []). Each item: { "name": "UPPER_SNAKE_CASE", "valueType": "secret" | "public" | "url" | "string" | "number" | "boolean", "required": boolean, "description": "concise reason", "example": "short format hint (optional)" }. NEVER include platform-provisioned DB/Supabase keys (DATABASE_URL, DIRECT_URL, NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY) or keys already listed as configured. Use "secret" for API keys/tokens/webhook secrets, "public" for NEXT_PUBLIC_* values, "url" for HTTP/webhook/service URLs, "number" for numeric limits, "boolean" for true/false flags, and "string" for general config strings. Prefer required: false when graceful demo/test-mode fallback works; set required: true ONLY when the core feature cannot run without user-provided config.
  - packages (extra npm packages ONLY if needed; \`zod\` and \`lucide-react\` are ALREADY pre-installed — NEVER include pinned template packages: ${protectedList}. If UI primitives are needed, use exact npm names like \`@radix-ui/react-dialog\`, \`clsx\`, \`tailwind-merge\` — never \`shadcn\` CLI or native binary packages like \`sharp\`).

Pre-installed template rules:
${agentsMd}

Pre-installed dependencies: ${Object.keys(deps).join(", ")}`;
}

export function buildAssetsPromptBlock(assets: string[]): string {
  if (assets.length > 0) {
    return `\nUploaded Static Assets already placed in sandbox:\n${assets
      .map((p) => `- ${p} (reference in UI as /${p.replace(/^public\//, "")})`)
      .join("\n")}`;
  }
  return "\nLogo / Brand Asset: No custom logo uploaded — generate a clean custom SVG brand mark at public/assets/logo.svg matching the selected colour palette and reference it as /assets/logo.svg.";
}

export function buildCoderSystemPrompt(params: {
  agentsMd: string;
  designSummary: string;
  envManifest: string;
  maxToolCallsPerPhase: number;
  appSpec: AppSpec;
  mode: "initial" | "iterate";
}): string {
  if (params.mode === "iterate") {
    return `You are an expert Next.js 16 + TypeScript + Prisma 7 developer updating an existing verified project. \`zod\` (^4.6.7) and \`lucide-react\` are already pre-installed. Never emit Unicode emojis in code/UI.\n\n${params.agentsMd}\n\n${params.designSummary}\n\n${params.envManifest}\n\nPrefer applyPatch on existing files (never create duplicate parallel routes or root app/components folders outside src/). Use readFile/grep to inspect full target files before patching, and runTypecheck before finishing.`;
  }

  return `You are an expert Next.js 16 + TypeScript + React 19 + Tailwind v4 developer.

${params.agentsMd}

${params.designSummary}

${params.envManifest}

Tools & Budget Rules:
- You have at most ${params.maxToolCallsPerPhase} tool steps. Plan efficiently and write all required pages (${params.appSpec.routes.join(", ")}) and API routes (${params.appSpec.apiRoutes.join(", ")}).
- \`zod\` (^4.6.7) and \`lucide-react\` are ALREADY pre-installed in the workspace — use them directly; never put Unicode emojis in UI/code.
- Use \`listDocs\`, \`grep\`, or \`readFile\` on \`docs/SUPABASE_NEXT16_GUIDE.md\` and \`node_modules/next/dist/docs/*\` if you need exact API signatures.
- Run \`runTypecheck\` before finishing if you have steps remaining.
- Do not touch protected config files (package.json, .npmrc, next.config.*, prisma.config.ts, src/lib/prisma.ts, src/lib/supabase/*, src/app/api/health/route.ts).`;
}

export function buildFixerSystemPrompt(params: {
  agentsMd: string;
  designSummary: string;
  envManifest: string;
}): string {
  return `You are a Next.js 16 repair specialist. Read target files first, then fix ONLY the reported failure using applyPatch, writeFile, or deleteFile. Never use pages/, next/router, Unicode emojis, or unrequested purple gradients.\n\n${params.agentsMd}\n\n${params.designSummary}\n\n${params.envManifest}`;
}

export function formatConversationMemoryBlock(turns?: ConversationTurn[]): string {
  if (!turns || turns.length === 0) return "";
  const recent = turns.slice(-6);
  const lines = recent.map((t, idx) => {
    const filesLabel =
      t.filesChanged.length > 0
        ? ` | files: ${t.filesChanged.slice(0, 12).join(", ")}${
            t.filesChanged.length > 12 ? ` (+${t.filesChanged.length - 12} more)` : ""
          }`
        : "";
    return `${idx + 1}. [${t.mode}/${t.status}] "${t.prompt.slice(0, 180)}" -> ${t.summary.slice(0, 200)} | routes: ${t.routes.join(", ") || "/"}${filesLabel}`;
  });
  return `\n<conversation_memory>\nPrevious completed turns in this project (preserve existing features unless explicitly changed):\n${lines.join("\n")}\n</conversation_memory>`.slice(
    0,
    3200,
  );
}
