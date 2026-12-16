import type {
  DiffFileEntry,
  ExecResult,
  GitCheckpointInfo,
  RunningServer,
  RuntimeVerifyResult,
  SandboxInstance,
  SandboxProvider,
} from "../infra/sandbox";
import {
  MultiModelRouter,
  type ChatCompletionParams,
  type ChatMessage,
  type RouterCompletionResult,
  type ToolCall,
} from "../harness/router";

export type ExecFn = (
  argv: string[],
  files: Map<string, string>,
) => Partial<ExecResult> | Promise<Partial<ExecResult>>;

const HIDDEN_RE = /^(?:node_modules|\.next|\.git|src\/generated)(?:\/|$)|^\.env(?!\.example$)/;

/**
 * In-memory sandbox with real git-like checkpoints (snapshot per commit, rollback, diff),
 * enough for the harness, the gates (with `exec` scripting tsc/next/prisma) and snapshots.
 */
export function makeGitFakeSandbox(init: {
  files?: Record<string, string>;
  exec?: ExecFn;
  runtime?: (routes: string[]) => RuntimeVerifyResult | Promise<RuntimeVerifyResult>;
}) {
  const files = new Map<string, string>(Object.entries(init.files ?? {}));
  const commits: Array<{ hash: string; message: string; files: Map<string, string> }> = [];
  const env: Record<string, string> = {};
  let commitSeq = 0;
  const calls = {
    exec: [] as string[][],
    writes: [] as string[],
    rollbacks: [] as string[],
    startServer: 0,
    stopServer: 0,
    reads: [] as string[],
  };

  const commit = (message: string): string => {
    commitSeq++;
    const hash = (commitSeq.toString(16).padStart(8, "0") + "a".repeat(32)).slice(0, 40);
    commits.push({ hash, message, files: new Map(files) });
    return hash;
  };
  commit("chk-0: base template");

  const diffBetween = (from: Map<string, string>, to: Map<string, string>): DiffFileEntry[] => {
    const out: DiffFileEntry[] = [];
    for (const [path, content] of to) {
      const prev = from.get(path);
      if (prev === undefined) {
        out.push({ path, status: "added", additions: content.split("\n").length, deletions: 0, patch: "" });
      } else if (prev !== content) {
        out.push({
          path,
          status: "modified",
          additions: content.split("\n").length,
          deletions: prev.split("\n").length,
          patch: "",
        });
      }
    }
    for (const [path, content] of from) {
      if (!to.has(path)) out.push({ path, status: "deleted", additions: 0, deletions: content.split("\n").length, patch: "" });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  };

  const findCommit = (hash?: string) => (hash ? commits.find((c) => c.hash === hash) : undefined);

  const sandbox: SandboxInstance = {
    id: `fake-git-${Math.random().toString(36).slice(2)}`,
    provider: "local",
    workDir: "/nonexistent-fake",
    lastActivityAt: Date.now(),
    touch() {},
    async execArgv(argv) {
      calls.exec.push(argv);
      const res = (await init.exec?.(argv, files)) ?? {};
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, ...res };
    },
    async readFile(p) {
      calls.reads.push(p);
      const c = files.get(p);
      if (c === undefined) throw new Error(`ENOENT: ${p}`);
      return c;
    },
    async readFiles(paths) {
      return paths.map((p) => ({ path: p, content: files.get(p) ?? null }));
    },
    async readFileBuffer(p) {
      const c = files.get(p);
      if (c === undefined) throw new Error(`ENOENT: ${p}`);
      return Buffer.from(c);
    },
    async writeFile(p, content) {
      if (/^\.\.|(^|\/)\.git\//.test(p)) throw new Error("Guardrail: unsafe path");
      calls.writes.push(p);
      files.set(p, content);
    },
    async writeFileBuffer(p, data) {
      calls.writes.push(p);
      files.set(p, data.toString("utf8"));
    },
    async deleteFile(p) {
      files.delete(p);
    },
    async writeEnvFiles(vars) {
      Object.assign(env, vars);
    },
    async listFiles(relDir = ".") {
      const dir = relDir.replace(/^\.\/?/, "").replace(/\/+$/, "");
      return Array.from(files.keys())
        .filter((p) => !HIDDEN_RE.test(p))
        .filter((p) => !dir || p === dir || p.startsWith(`${dir}/`))
        .sort();
    },
    async listDocs() {
      return [];
    },
    async grep(pattern) {
      const out: Array<{ file: string; line: number; text: string }> = [];
      for (const [file, content] of files) {
        content.split("\n").forEach((text, i) => {
          if (text.includes(pattern)) out.push({ file, line: i + 1, text });
        });
      }
      return out;
    },
    async gitCheckpoint(message) {
      return commit(message);
    },
    async gitCheckpoints(): Promise<GitCheckpointInfo[]> {
      return commits.map((c) => ({
        hash: c.hash,
        shortHash: c.hash.slice(0, 7),
        message: c.message,
        timestamp: new Date().toISOString(),
      }));
    },
    async gitDiff(fromHash, toHash) {
      const from = findCommit(fromHash) ?? commits[0]!;
      const to = findCommit(toHash) ?? commits[commits.length - 1]!;
      return { fromHash: from.hash, toHash: to.hash, files: diffBetween(from.files, to.files), rawPatch: "" };
    },
    async gitRollback(hash) {
      const c = findCommit(hash);
      if (!c) throw new Error(`unknown commit ${hash}`);
      calls.rollbacks.push(hash);
      files.clear();
      for (const [k, v] of c.files) files.set(k, v);
    },
    async startServer(): Promise<RunningServer> {
      calls.startServer++;
      return {
        port: 4321,
        previewUrl: "http://127.0.0.1:4321",
        stop: async () => {
          calls.stopServer++;
        },
      };
    },
    async verifyRuntime(routes) {
      if (init.runtime) return init.runtime(routes);
      return { passed: true, logs: "runtime ok", durationMs: 1 };
    },
    async destroy() {},
  };

  return { sandbox, files, commits, env, calls };
}

export function fakeProvider(sandbox: SandboxInstance): SandboxProvider & { boots: number } {
  const provider = {
    name: "local" as const,
    boots: 0,
    async boot() {
      provider.boots++;
      return sandbox;
    },
  };
  return provider;
}

/** Base template files the gates are happy with (no prisma schema, so Prisma steps are skipped). */
export const BASE_FILES: Record<string, string> = {
  "AGENTS.md": "# rules",
  "package.json": JSON.stringify({ dependencies: { next: "16", zod: "4" }, devDependencies: {} }),
  "src/app/layout.tsx":
    'export default function RootLayout({ children }: { children: React.ReactNode }) { return <html lang="en"><body>{children}</body></html>; }\n',
  "src/app/page.tsx": "export default function Home() { return <main>Template</main>; }\n",
  "src/app/globals.css": '@import "tailwindcss";\n',
};

export const PAGE_OK =
  'export default function Home() { return <main className="p-8"><h1>Hello</h1><p>Verified content.</p></main>; }\n';

/** tsc fails for every file containing BROKEN, with a parseable `--pretty false` line. */
export const tscByMarker: ExecFn = (argv, files) => {
  const bin = argv[0] ?? "";
  if (bin.endsWith("tsc") || argv[1] === "tsc") {
    const broken = Array.from(files.entries()).filter(([, c]) => c.includes("BROKEN"));
    if (broken.length === 0) return { exitCode: 0 };
    return {
      exitCode: 2,
      stdout: broken
        .map(([p]) => `${p}(1,10): error TS2304: Cannot find name 'BROKEN'.`)
        .join("\n"),
    };
  }
  return { exitCode: 0 };
};

export function toolCall(name: string, args: Record<string, unknown> | string, id?: string): ToolCall {
  return {
    id: id ?? `call_${name}_${Math.random().toString(36).slice(2, 8)}`,
    type: "function",
    function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
  };
}

export function reply(
  content: string | null,
  calls?: ToolCall[],
  extra?: Partial<RouterCompletionResult>,
): RouterCompletionResult {
  return {
    provider: "gemini-cli",
    model: "mock",
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    message: { role: "assistant", content, ...(calls ? { tool_calls: calls } : {}) },
    ...extra,
  };
}

export const SIMPLE_SPEC = {
  appName: "fake-app",
  summary: "Fake app",
  routes: ["/"],
  apiRoutes: ["/api/health"],
  dbTables: [],
  prismaSchema: "",
  storageBuckets: [],
  sqlMigration: "",
  envSpecs: [],
  packages: [],
  implementationPlan: ["Write page"],
};

type JsonHandler = (params: { role: string; messages: ChatMessage[] }) => unknown;
type ChatHandler = (params: ChatCompletionParams, callIndex: number) => RouterCompletionResult;

/** Router stub: `json` answers generateJSON (throw to simulate failure), `chat` answers chatCompletion. */
export class StubRouter extends MultiModelRouter {
  readonly jsonCalls: Array<{ role: string; messages: ChatMessage[] }> = [];
  readonly chatCalls: ChatCompletionParams[] = [];

  constructor(
    private readonly handlers: { json?: JsonHandler; chat?: ChatHandler },
  ) {
    super();
  }

  override async generateJSON<T>(params: { role: string; messages: ChatMessage[] }): Promise<{
    data: T;
    provider: "gemini-cli";
    model: string;
    totalTokens: number;
  }> {
    this.jsonCalls.push({ role: params.role, messages: params.messages });
    const data = this.handlers.json ? this.handlers.json(params) : SIMPLE_SPEC;
    return { data: data as T, provider: "gemini-cli", model: `mock-${params.role}`, totalTokens: 10 };
  }

  override async chatCompletion(params: ChatCompletionParams): Promise<RouterCompletionResult> {
    this.chatCalls.push({ ...params, messages: [...params.messages] });
    if (!this.handlers.chat) return reply("Done.");
    return this.handlers.chat(params, this.chatCalls.length - 1);
  }
}
