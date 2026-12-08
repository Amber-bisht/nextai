import type { ExecResult, RunningServer, RuntimeVerifyResult, SandboxInstance } from "../infra/sandbox";

export type ExecHandler = (argv: string[], opts?: { env?: Record<string, string>; timeoutMs?: number }) => Partial<ExecResult> | Promise<Partial<ExecResult>>;

/** Minimal in-memory sandbox implementing only what the gates and the digest call. */
export function makeFakeSandbox(init: {
  files: Record<string, string>;
  exec?: ExecHandler;
  batch?: boolean;
  hidden?: (path: string) => boolean;
  startServer?: () => Promise<RunningServer>;
  verifyRuntime?: (routes: string[], apiRoutes?: string[]) => Promise<RuntimeVerifyResult & { failures?: Array<{ route: string; kind: string; detail: string }> }>;
}) {
  const files = new Map(Object.entries(init.files));
  const calls = {
    exec: [] as Array<{ argv: string[]; env?: Record<string, string> }>,
    readFile: [] as string[],
    readFiles: [] as string[][],
    writeFile: [] as string[],
  };
  const sandbox: Record<string, unknown> = {
    id: `fake-${Math.random().toString(36).slice(2)}`,
    provider: "local",
    workDir: "/nonexistent",
    lastActivityAt: Date.now(),
    touch() {},
    async listFiles() {
      return Array.from(files.keys()).filter((p) => !(init.hidden ? init.hidden(p) : p.startsWith("src/generated/") || p.startsWith("node_modules/")));
    },
    async readFile(p: string) {
      calls.readFile.push(p);
      const c = files.get(p);
      if (c === undefined) throw new Error(`ENOENT: ${p}`);
      return c;
    },
    async writeFile(p: string, content: string) {
      calls.writeFile.push(p);
      files.set(p, content);
    },
    async execArgv(argv: string[], opts?: { env?: Record<string, string>; timeoutMs?: number }) {
      calls.exec.push({ argv, env: opts?.env });
      const res = (await init.exec?.(argv, opts)) ?? {};
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, ...res } satisfies ExecResult;
    },
    async startServer() {
      if (!init.startServer) throw new Error("startServer not configured");
      return init.startServer();
    },
  };
  if (init.batch) {
    sandbox.readFiles = async (paths: string[]) => {
      calls.readFiles.push(paths);
      return paths.map((p) => ({ path: p, content: files.get(p) ?? null }));
    };
  }
  if (init.verifyRuntime) sandbox.verifyRuntime = init.verifyRuntime;
  return { sandbox: sandbox as unknown as SandboxInstance, files, calls };
}
