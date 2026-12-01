import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { SandboxInstance } from "../infra/sandbox";
import { assertSafePackage } from "./guardrails";
import type { ToolDefinition } from "./router";

/**
 * Phase-scoped Agent-Computer Interface (ACI) tools.
 * Deliberately excludes raw bash access: the LLM only operates through
 * schema-validated, sandbox-guarded file, doc, and package primitives.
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
      name: "readFile",
      description:
        "Read a file inside the sandbox (including AGENTS.md, docs/*, or node_modules/next/dist/docs/*). Secret .env files are blocked.",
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
      description: "Replace an exact target string in an existing file. Prefer this for repairs.",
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

function walkDocPaths(rootDir: string, currentDir: string, out: string[]): void {
  if (!existsSync(currentDir)) return;
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkDocPaths(rootDir, full, out);
    } else if (/\.(md|mdx)$/i.test(entry.name)) {
      out.push(full.slice(rootDir.length + 1).replace(/\\/g, "/"));
    }
  }
}

export async function executeCodingTool(
  sandbox: SandboxInstance,
  name: string,
  rawArgs: string,
): Promise<string> {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(rawArgs || "{}") as Record<string, unknown>;
  } catch {
    return `Error: invalid JSON arguments for ${name}`;
  }

  try {
    switch (name) {
      case "listFiles": {
        const files = await sandbox.listFiles(
          typeof args.relDir === "string" ? args.relDir : ".",
        );
        return files.join("\n");
      }

      case "listDocs": {
        const allDocs: string[] = [];
        walkDocPaths(sandbox.workDir, join(sandbox.workDir, "docs"), allDocs);
        walkDocPaths(sandbox.workDir, join(sandbox.workDir, "node_modules/next/dist/docs"), allDocs);
        const filter = typeof args.filter === "string" ? args.filter.trim().toLowerCase() : "";
        const filtered = filter
          ? allDocs.filter((p) => p.toLowerCase().includes(filter))
          : allDocs;
        return filtered.sort().slice(0, 120).join("\n") || "No matching docs found.";
      }

      case "readFile": {
        const path = String(args.path ?? "");
        const content = await sandbox.readFile(path);
        const lines = content.split("\n");
        const start = typeof args.startLine === "number" ? Math.max(1, args.startLine) : 1;
        const end =
          typeof args.endLine === "number" ? Math.min(lines.length, args.endLine) : lines.length;
        return lines.slice(start - 1, end).join("\n");
      }

      case "writeFile": {
        const path = String(args.path ?? "");
        const content = String(args.content ?? "");
        await sandbox.writeFile(path, content);
        return `Wrote ${path} (${content.length} chars)`;
      }

      case "applyPatch": {
        const path = String(args.path ?? "");
        const search = String(args.search ?? "");
        const replace = String(args.replace ?? "");
        if (!search) {
          return "Error: search string cannot be empty.";
        }
        const current = await sandbox.readFile(path);
        const firstIdx = current.indexOf(search);
        if (firstIdx === -1) {
          return `Error: search block not found in ${path}. Read the file first and match exact whitespace.`;
        }
        const secondIdx = current.indexOf(search, firstIdx + search.length);
        if (secondIdx !== -1) {
          return `Error: search block matched multiple locations in ${path}. Include more surrounding context so the match is unique.`;
        }
        const updated = current.replace(search, () => replace);
        await sandbox.writeFile(path, updated);
        return `Patched ${path}`;
      }

      case "installPackage": {
        const pkg = assertSafePackage(String(args.packageName ?? ""));
        const res = await sandbox.exec(`npm install --ignore-scripts ${pkg}`, { timeoutMs: 60_000 });
        if (res.exitCode !== 0) {
          return `npm install ${pkg} failed:\n${res.stderr.slice(0, 1000)}`;
        }
        return `Installed ${pkg}`;
      }

      default:
        return `Error: unknown tool "${name}"`;
    }
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}
