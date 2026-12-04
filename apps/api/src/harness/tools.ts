import { z } from "zod";
import type { SandboxInstance } from "../infra/sandbox";
import {
  assertSafePackage,
  validateToolWritePolicy,
  type UiGuardPolicy,
} from "./guardrails";
import type { ToolDefinition } from "./router";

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
      description: "Create or overwrite a file in the sandbox.",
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
      description: "Replace an exact unique target string in an existing file. Prefer this for repairs.",
      parameters: {
        type: "object",
        required: ["path", "search", "replace"],
        properties: {
          path: { type: "string" },
          search: { type: "string", description: "Exact existing text to replace" },
          replace: { type: "string", description: "Replacement text" },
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
      description: "Run `npx tsc --noEmit` inside the sandbox to verify TypeScript types before finishing.",
      parameters: {
        type: "object",
        properties: {},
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

const ApplyPatchArgsSchema = z.object({
  path: z.string().min(1),
  search: z.string().min(1),
  replace: z.string(),
});

const DeleteFileArgsSchema = z.object({
  path: z.string().min(1),
});

const InstallPackageArgsSchema = z.object({
  packageName: z.string().min(1),
});

export async function executeCodingTool(
  sandbox: SandboxInstance,
  name: string,
  rawArgs: string,
  signal?: AbortSignal,
  uiPolicy?: UiGuardPolicy,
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
        const policyViolations = validateToolWritePolicy(parsed.path, parsed.content, uiPolicy);
        if (policyViolations.length > 0) {
          return `Error: Guardrail blocked writing ${parsed.path}:\n${policyViolations.map((v) => `- [${v.rule}] ${v.message}`).join("\n")}`;
        }
        await sandbox.writeFile(parsed.path, parsed.content);
        return `Wrote ${parsed.path} (${parsed.content.length} chars)`;
      }

      case "applyPatch": {
        const parsed = ApplyPatchArgsSchema.parse(rawParsed);
        const current = await sandbox.readFile(parsed.path);
        const firstIdx = current.indexOf(parsed.search);
        if (firstIdx === -1) {
          return `Error: search block not found in ${parsed.path}. Read the file first and match exact whitespace.`;
        }
        const secondIdx = current.indexOf(parsed.search, firstIdx + parsed.search.length);
        if (secondIdx !== -1) {
          return `Error: search block matched multiple locations in ${parsed.path}. Include more surrounding context so the match is unique.`;
        }
        const updated = current.replace(parsed.search, () => parsed.replace);
        const policyViolations = validateToolWritePolicy(parsed.path, updated, uiPolicy);
        if (policyViolations.length > 0) {
          return `Error: Guardrail blocked patching ${parsed.path}:\n${policyViolations.map((v) => `- [${v.rule}] ${v.message}`).join("\n")}`;
        }
        await sandbox.writeFile(parsed.path, updated);
        return `Patched ${parsed.path}`;
      }

      case "deleteFile": {
        const parsed = DeleteFileArgsSchema.parse(rawParsed);
        await sandbox.deleteFile(parsed.path);
        return `Deleted ${parsed.path}`;
      }

      case "runTypecheck": {
        const res = await sandbox.execArgv(["npx", "tsc", "--noEmit"], {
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
