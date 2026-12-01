import { cpSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createServer } from "node:net";
import { assertSafePath, sanitizeEnvVars } from "../harness/guardrails";

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export interface RunningServer {
  port: number;
  previewUrl: string;
  stop: () => Promise<void>;
}

export interface SandboxInstance {
  id: string;
  provider: "local" | "vercel";
  workDir: string;
  exec(
    cmd: string,
    opts?: { timeoutMs?: number; env?: Record<string, string> },
  ): Promise<ExecResult>;
  readFile(relPath: string): Promise<string>;
  readFileBuffer(relPath: string): Promise<Buffer>;
  writeFile(relPath: string, content: string): Promise<void>;
  writeFileBuffer(relPath: string, data: Buffer): Promise<void>;
  writeEnvFiles(envVars: Record<string, string>): Promise<void>;
  listFiles(relDir?: string): Promise<string[]>;
  gitCheckpoint(message: string): Promise<string>;
  gitRollback(commitHash: string): Promise<void>;
  startServer(port?: number): Promise<RunningServer>;
  destroy(): Promise<void>;
}

export interface SandboxProvider {
  readonly name: "local" | "vercel";
  boot(runId: string, envVars?: Record<string, string>): Promise<SandboxInstance>;
  rehydrate?(runId: string, workDir: string): SandboxInstance | null;
}

const SAFE_HOST_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "TERM",
  "CI",
  "NODE_ENV",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "BUN_INSTALL",
] as const;

function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function formatEnvValue(value: string): string {
  if (/[\s#"']/.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

function buildSafeSandboxEnv(
  workDir: string,
  extraEnv?: Record<string, string>,
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const key of SAFE_HOST_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) safe[key] = val;
  }

  const envLocalPath = join(workDir, ".env.local");
  if (existsSync(envLocalPath)) {
    Object.assign(safe, parseEnvFile(readFileSync(envLocalPath, "utf8")));
  }

  if (extraEnv) {
    Object.assign(safe, extraEnv);
  }
  return safe;
}

async function getFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => res(port));
      } else {
        srv.close(() => rej(new Error("Could not allocate free port")));
      }
    });
  });
}

function walkFiles(root: string, base: string, out: string[]): void {
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".next" ||
      entry.name === ".git" ||
      (entry.name.startsWith(".env") && entry.name !== ".env.example")
    ) {
      continue;
    }
    const full = join(base, entry.name);
    if (entry.isDirectory()) {
      walkFiles(root, full, out);
    } else {
      out.push(full.slice(root.length + 1).replace(/\\/g, "/"));
    }
  }
}

/**
 * $0 Local Sandbox Provider for development and benchmark evals.
 * Clones the pre-warmed template (symlinking node_modules for <200ms boot)
 * and initializes git for deterministic checkpoints & rollbacks.
 */
export class LocalSandboxProvider implements SandboxProvider {
  readonly name = "local" as const;
  private readonly templateDir: string;
  private readonly sandboxesRoot: string;

  constructor(opts?: { templateDir?: string; sandboxesRoot?: string }) {
    const repoRoot = resolve(import.meta.dir, "../../../../");
    this.templateDir = opts?.templateDir ?? join(repoRoot, "templates/nextjs-supabase-base");
    this.sandboxesRoot = opts?.sandboxesRoot ?? join(repoRoot, ".sandboxes");
  }

  async boot(runId: string, envVars: Record<string, string> = {}): Promise<SandboxInstance> {
    if (!existsSync(this.templateDir)) {
      throw new Error(`Template directory not found: ${this.templateDir}`);
    }

    mkdirSync(this.sandboxesRoot, { recursive: true });
    const workDir = join(this.sandboxesRoot, `${runId}-${Date.now()}`);
    mkdirSync(workDir, { recursive: true });

    cpSync(this.templateDir, workDir, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (src) => {
        const name = src.split("/").pop();
        return name !== ".next" && name !== ".git";
      },
    });

    const instance = new LocalSandboxInstance(runId, workDir);
    if (Object.keys(envVars).length > 0) {
      await instance.writeEnvFiles(envVars);
    }

    await instance.exec('git init && git config user.email "harness@next-amber.local" && git config user.name "next-amber"');
    await instance.gitCheckpoint("chk-0: base template");
    return instance;
  }

  rehydrate(runId: string, workDir: string): SandboxInstance | null {
    if (!workDir || !existsSync(workDir)) return null;
    return new LocalSandboxInstance(runId, workDir);
  }
}

class LocalSandboxInstance implements SandboxInstance {
  readonly provider = "local" as const;

  constructor(
    readonly id: string,
    readonly workDir: string,
  ) {}

  async exec(
    cmd: string,
    opts?: { timeoutMs?: number; env?: Record<string, string> },
  ): Promise<ExecResult> {
    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const start = Date.now();

    const proc = Bun.spawn(["zsh", "-lc", cmd], {
      cwd: this.workDir,
      env: buildSafeSandboxEnv(this.workDir, opts?.env),
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeoutMs);

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);

    return {
      exitCode,
      stdout,
      stderr,
      durationMs: Date.now() - start,
      timedOut,
    };
  }

  async readFile(relPath: string): Promise<string> {
    const abs = assertSafePath(this.workDir, relPath, { allowProtected: true, allowEnvFiles: false });
    return readFileSync(abs, "utf8");
  }

  async readFileBuffer(relPath: string): Promise<Buffer> {
    const abs = assertSafePath(this.workDir, relPath, { allowProtected: true, allowEnvFiles: false });
    return readFileSync(abs);
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    const abs = assertSafePath(this.workDir, relPath, { allowEnvFiles: false });
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }

  async writeFileBuffer(relPath: string, data: Buffer): Promise<void> {
    const abs = assertSafePath(this.workDir, relPath, { allowEnvFiles: false });
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, data);
  }

  async writeEnvFiles(envVars: Record<string, string>): Promise<void> {
    const clean = sanitizeEnvVars(envVars);
    const localPath = join(this.workDir, ".env.local");
    const existing = existsSync(localPath) ? parseEnvFile(readFileSync(localPath, "utf8")) : {};
    const merged = { ...existing, ...clean };

    if (Object.keys(merged).length > 0) {
      const envContent = Object.entries(merged)
        .map(([k, v]) => `${k}=${formatEnvValue(v)}`)
        .join("\n");
      writeFileSync(localPath, `${envContent}\n`, "utf8");
    }

    // Keep .env.example updated with key names only (no secret values) for GitHub/Vercel deploy
    const examplePath = join(this.workDir, ".env.example");
    const exampleExisting = existsSync(examplePath)
      ? parseEnvFile(readFileSync(examplePath, "utf8"))
      : {};
    const allExampleKeys = Array.from(
      new Set([...Object.keys(exampleExisting), ...Object.keys(merged)]),
    );
    if (allExampleKeys.length > 0) {
      writeFileSync(
        examplePath,
        `${allExampleKeys.map((k) => `${k}=`).join("\n")}\n`,
        "utf8",
      );
    }
  }

  async listFiles(relDir = "."): Promise<string[]> {
    const abs =
      relDir === "." ? this.workDir : assertSafePath(this.workDir, relDir, { allowProtected: true });
    const out: string[] = [];
    walkFiles(this.workDir, abs, out);
    return out.sort();
  }

  async gitCheckpoint(message: string): Promise<string> {
    await this.exec("git add -A");
    await this.exec(`git commit --allow-empty -m ${JSON.stringify(message)}`);
    const res = await this.exec("git rev-parse HEAD");
    return res.stdout.trim();
  }

  async gitRollback(commitHash: string): Promise<void> {
    const res = await this.exec(`git reset --hard ${JSON.stringify(commitHash)} && git clean -fd`);
    if (res.exitCode !== 0) {
      throw new Error(`gitRollback failed: ${res.stderr}`);
    }
  }

  async startServer(requestedPort?: number): Promise<RunningServer> {
    const port = requestedPort ?? (await getFreePort());
    const proc = Bun.spawn(["npx", "next", "start", "-p", String(port)], {
      cwd: this.workDir,
      env: buildSafeSandboxEnv(this.workDir, { PORT: String(port) }),
      stdout: "pipe",
      stderr: "pipe",
    });

    const previewUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 20_000;
    let ready = false;

    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${previewUrl}/api/health`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // Server still starting
      }
      await Bun.sleep(300);
    }

    if (!ready) {
      proc.kill("SIGKILL");
      const errOut = await new Response(proc.stderr).text();
      throw new Error(`Sandbox server failed to start on port ${port}: ${errOut}`);
    }

    return {
      port,
      previewUrl,
      stop: async () => {
        proc.kill("SIGTERM");
        await Bun.sleep(200);
        try {
          proc.kill("SIGKILL");
        } catch {
          // Already exited
        }
      },
    };
  }

  async destroy(): Promise<void> {
    rmSync(this.workDir, { recursive: true, force: true });
  }
}

/**
 * Placeholder adapter for Vercel Sandbox API (@vercel/sandbox) for production live previews.
 */
export class VercelSandboxProvider implements SandboxProvider {
  readonly name = "vercel" as const;

  async boot(_runId: string): Promise<SandboxInstance> {
    if (!process.env.VERCEL_SANDBOX_TOKEN) {
      throw new Error("VERCEL_SANDBOX_TOKEN is required when SANDBOX_PROVIDER=vercel");
    }
    throw new Error(
      "VercelSandboxProvider: install @vercel/sandbox and wire Sandbox.create() when deploying to prod.",
    );
  }
}

export function createSandboxProvider(): SandboxProvider {
  const mode = process.env.SANDBOX_PROVIDER ?? "local";
  return mode === "vercel" ? new VercelSandboxProvider() : new LocalSandboxProvider();
}
