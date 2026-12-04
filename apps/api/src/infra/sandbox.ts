import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { assertSafePath, sanitizeEnvVars } from "../harness/guardrails";

export const MAX_FIRECRACKER_RAM_MIB = 2048;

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

export interface GrepMatch {
  file: string;
  line: number;
  text: string;
}

export interface RuntimeVerifyResult {
  passed: boolean;
  logs: string;
  durationMs: number;
  checkedRoutes?: string[];
}

export interface DiffFileEntry {
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
  patch: string;
}

export interface GitDiffResult {
  fromHash: string;
  toHash: string;
  files: DiffFileEntry[];
  rawPatch: string;
}

export interface GitCheckpointInfo {
  hash: string;
  shortHash: string;
  message: string;
  timestamp: string;
}

export interface SandboxInstance {
  id: string;
  provider: "local" | "firecracker";
  workDir: string;
  lastActivityAt: number;
  touch(): void;
  exec(
    cmd: string,
    opts?: { timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal },
  ): Promise<ExecResult>;
  execArgv(
    argv: string[],
    opts?: { timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal },
  ): Promise<ExecResult>;
  readFile(relPath: string): Promise<string>;
  readFileBuffer(relPath: string): Promise<Buffer>;
  writeFile(relPath: string, content: string): Promise<void>;
  writeFileBuffer(relPath: string, data: Buffer): Promise<void>;
  deleteFile(relPath: string): Promise<void>;
  writeEnvFiles(envVars: Record<string, string>): Promise<void>;
  listFiles(relDir?: string): Promise<string[]>;
  listDocs(filter?: string): Promise<string[]>;
  grep(pattern: string, relDir?: string): Promise<GrepMatch[]>;
  gitCheckpoint(message: string): Promise<string>;
  gitCheckpoints(): Promise<GitCheckpointInfo[]>;
  gitDiff(fromHash?: string, toHash?: string): Promise<GitDiffResult>;
  gitRollback(commitHash: string): Promise<void>;
  startServer(port?: number): Promise<RunningServer>;
  verifyRuntime?(routes: string[], apiRoutes?: string[]): Promise<RuntimeVerifyResult>;
  destroy(): Promise<void>;
}

export interface SandboxProvider {
  readonly name: "local" | "firecracker";
  boot(runId: string, envVars?: Record<string, string>): Promise<SandboxInstance>;
  rehydrate?(runId: string, workDir: string): SandboxInstance | null;
}

const SAFE_HOST_ENV_KEYS = [
  "PATH",
  "USER",
  "LOGNAME",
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

const BINARY_EXT_RE = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|eot|pdf|zip|mp4|mp3)$/i;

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
  if (!existsSync(base)) return;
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

function copyTemplateFast(templateDir: string, workDir: string): void {
  cpSync(templateDir, workDir, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => {
      const name = src.split("/").pop();
      return name !== ".next" && name !== ".git" && name !== "node_modules";
    },
  });

  const srcModules = join(templateDir, "node_modules");
  const dstModules = join(workDir, "node_modules");
  if (!existsSync(srcModules)) return;

  // Use APFS/Btrfs copy-on-write clone when supported so 749 MB node_modules clones in <200ms
  // without sharing writable state across sandboxes.
  if (process.platform === "darwin") {
    const res = Bun.spawnSync(["cp", "-Rc", srcModules, dstModules]);
    if (res.exitCode === 0) return;
  } else if (process.platform === "linux") {
    const res = Bun.spawnSync(["cp", "-a", "--reflink=auto", srcModules, dstModules]);
    if (res.exitCode === 0) return;
  }

  cpSync(srcModules, dstModules, { recursive: true, verbatimSymlinks: true });
}

const SAFE_GIT_HASH_RE = /^[a-f0-9]{4,40}$/i;
const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export function parseUnifiedGitDiff(params: {
  fromHash: string;
  toHash: string;
  nameStatusStdout: string;
  rawPatch: string;
}): GitDiffResult {
  const statusMap = new Map<string, "added" | "modified" | "deleted">();
  for (const line of params.nameStatusStdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\t+/);
    const code = parts[0]?.[0]?.toUpperCase();
    const path = parts[parts.length - 1];
    if (!path) continue;
    if (code === "A") statusMap.set(path, "added");
    else if (code === "D") statusMap.set(path, "deleted");
    else statusMap.set(path, "modified");
  }

  const cappedRaw = params.rawPatch.slice(0, 120_000);
  const chunks = cappedRaw.split(/^diff --git /m).filter(Boolean);
  const files: DiffFileEntry[] = [];

  for (const rawChunk of chunks) {
    const patch = `diff --git ${rawChunk}`;
    const firstLineEnd = rawChunk.indexOf("\n");
    const header = firstLineEnd === -1 ? rawChunk : rawChunk.slice(0, firstLineEnd);
    const match = /^a\/(.+?)\s+b\/(.+)$/.exec(header.trim());
    const path = match?.[2] ?? match?.[1];
    if (!path || (path.startsWith(".env") && path !== ".env.example")) continue;

    let additions = 0;
    let deletions = 0;
    for (const line of rawChunk.split(/\r?\n/)) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
    }

    const status =
      statusMap.get(path) ??
      (rawChunk.includes("new file mode")
        ? "added"
        : rawChunk.includes("deleted file mode")
          ? "deleted"
          : "modified");

    files.push({
      path,
      status,
      additions,
      deletions,
      patch: patch.slice(0, 24_000),
    });
  }

  return {
    fromHash: params.fromHash,
    toHash: params.toHash,
    files,
    rawPatch: cappedRaw,
  };
}

/**
 * $0 Local Sandbox Provider for development and benchmark evals.
 * Uses CoW clones when supported and avoids login-shell profile loading.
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

    copyTemplateFast(this.templateDir, workDir);

    const instance = new LocalSandboxInstance(runId, workDir);
    if (Object.keys(envVars).length > 0) {
      await instance.writeEnvFiles(envVars);
    }

    await instance.execArgv(["git", "init"]);
    await instance.execArgv(["git", "config", "user.email", "harness@next-amber.local"]);
    await instance.execArgv(["git", "config", "user.name", "next-amber"]);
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
  lastActivityAt = Date.now();

  constructor(
    readonly id: string,
    readonly workDir: string,
  ) {}

  touch(): void {
    this.lastActivityAt = Date.now();
  }

  async exec(
    cmd: string,
    opts?: { timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal },
  ): Promise<ExecResult> {
    return this.execArgv(["/bin/sh", "-c", cmd], opts);
  }

  async execArgv(
    argv: string[],
    opts?: { timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal },
  ): Promise<ExecResult> {
    this.touch();
    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const start = Date.now();

    const proc = Bun.spawn(argv, {
      cwd: this.workDir,
      env: buildSafeSandboxEnv(this.workDir, opts?.env),
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    const onAbort = () => {
      timedOut = true;
      proc.kill("SIGKILL");
    };
    if (opts?.signal?.aborted) {
      onAbort();
    } else {
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
    }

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
    opts?.signal?.removeEventListener("abort", onAbort);

    return {
      exitCode,
      stdout,
      stderr,
      durationMs: Date.now() - start,
      timedOut,
    };
  }

  async readFile(relPath: string): Promise<string> {
    this.touch();
    const abs = assertSafePath(this.workDir, relPath, {
      allowProtected: true,
      allowEnvFiles: false,
    });
    return readFileSync(abs, "utf8");
  }

  async readFileBuffer(relPath: string): Promise<Buffer> {
    this.touch();
    const abs = assertSafePath(this.workDir, relPath, {
      allowProtected: true,
      allowEnvFiles: false,
    });
    return readFileSync(abs);
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    this.touch();
    const abs = assertSafePath(this.workDir, relPath, { allowEnvFiles: false });
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }

  async writeFileBuffer(relPath: string, data: Buffer): Promise<void> {
    this.touch();
    const abs = assertSafePath(this.workDir, relPath, { allowEnvFiles: false });
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, data);
  }

  async deleteFile(relPath: string): Promise<void> {
    this.touch();
    const abs = assertSafePath(this.workDir, relPath, { allowEnvFiles: false });
    rmSync(abs, { force: true });
  }

  async writeEnvFiles(envVars: Record<string, string>): Promise<void> {
    this.touch();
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
    this.touch();
    const abs =
      relDir === "." ? this.workDir : assertSafePath(this.workDir, relDir, { allowProtected: true });
    const out: string[] = [];
    walkFiles(this.workDir, abs, out);
    return out.sort();
  }

  async listDocs(filter?: string): Promise<string[]> {
    this.touch();
    const allDocs: string[] = [];
    walkDocPaths(this.workDir, join(this.workDir, "docs"), allDocs);
    walkDocPaths(this.workDir, join(this.workDir, "node_modules/next/dist/docs"), allDocs);
    const q = (filter ?? "").trim().toLowerCase();
    const filtered = q ? allDocs.filter((p) => p.toLowerCase().includes(q)) : allDocs;
    return filtered.sort().slice(0, 120);
  }

  async grep(pattern: string, relDir = "."): Promise<GrepMatch[]> {
    this.touch();
    const files = await this.listFiles(relDir);
    const lower = pattern.toLowerCase();
    const matches: GrepMatch[] = [];
    for (const f of files) {
      if (BINARY_EXT_RE.test(f)) continue;
      const abs = assertSafePath(this.workDir, f, { allowProtected: true });
      const lines = readFileSync(abs, "utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.toLowerCase().includes(lower)) {
          matches.push({ file: f, line: i + 1, text: lines[i]!.slice(0, 200) });
          if (matches.length >= 60) return matches;
        }
      }
    }
    return matches;
  }

  async gitCheckpoint(message: string): Promise<string> {
    this.touch();
    await this.execArgv(["git", "add", "-A"]);
    await this.execArgv(["git", "commit", "--allow-empty", "-m", message]);
    const res = await this.execArgv(["git", "rev-parse", "HEAD"]);
    return res.stdout.trim();
  }

  async gitCheckpoints(): Promise<GitCheckpointInfo[]> {
    this.touch();
    const res = await this.execArgv([
      "git",
      "log",
      "--format=%H%x09%h%x09%s%x09%aI",
      "-n",
      "40",
    ]);
    if (res.exitCode !== 0) return [];
    const items: GitCheckpointInfo[] = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [hash, shortHash, message, timestamp] = line.split("\t");
      if (hash && shortHash) {
        items.push({
          hash,
          shortHash,
          message: message ?? "",
          timestamp: timestamp ?? new Date().toISOString(),
        });
      }
    }
    return items.reverse();
  }

  async gitDiff(fromHash?: string, toHash?: string): Promise<GitDiffResult> {
    this.touch();
    const headRes = await this.execArgv(["git", "rev-parse", "HEAD"]);
    const resolvedTo =
      toHash && SAFE_GIT_HASH_RE.test(toHash) ? toHash : headRes.stdout.trim() || "HEAD";

    let resolvedFrom = fromHash && SAFE_GIT_HASH_RE.test(fromHash) ? fromHash : "";
    if (!resolvedFrom) {
      const logRes = await this.execArgv(["git", "log", "--format=%H", "-n", "20"]);
      const hashes = logRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      // Compare oldest checkpoint vs target if multiple commits exist, else parent/empty tree
      resolvedFrom =
        hashes.length >= 2 ? hashes[hashes.length - 1]! : EMPTY_TREE_HASH;
    }

    const diffArgs = [
      resolvedFrom,
      resolvedTo,
      "--",
      ".",
      ":(exclude).env",
      ":(exclude).env.local",
      ":(exclude)node_modules",
      ":(exclude).next",
    ];
    const [statusRes, patchRes] = await Promise.all([
      this.execArgv(["git", "diff", "--name-status", ...diffArgs]),
      this.execArgv(["git", "diff", "--unified=3", ...diffArgs]),
    ]);

    return parseUnifiedGitDiff({
      fromHash: resolvedFrom,
      toHash: resolvedTo,
      nameStatusStdout: statusRes.stdout,
      rawPatch: patchRes.stdout,
    });
  }

  async gitRollback(commitHash: string): Promise<void> {
    this.touch();
    if (!SAFE_GIT_HASH_RE.test(commitHash)) {
      throw new Error(`Invalid git commit hash: ${commitHash}`);
    }
    const res1 = await this.execArgv(["git", "reset", "--hard", commitHash]);
    if (res1.exitCode !== 0) {
      throw new Error(`gitRollback reset failed: ${res1.stderr}`);
    }
    const res2 = await this.execArgv([
      "git",
      "clean",
      "-fd",
      "--exclude=.env",
      "--exclude=.env.local",
      "--exclude=node_modules",
    ]);
    if (res2.exitCode !== 0) {
      throw new Error(`gitRollback clean failed: ${res2.stderr}`);
    }
  }

  async startServer(requestedPort?: number): Promise<RunningServer> {
    this.touch();
    const port = requestedPort ?? (await getFreePort());
    const nextBin = join(this.workDir, "node_modules/.bin/next");
    const spawnCmd = existsSync(nextBin)
      ? [nextBin, "start", "-p", String(port), "-H", "127.0.0.1"]
      : ["npx", "next", "start", "-p", String(port), "-H", "127.0.0.1"];

    const proc = Bun.spawn(spawnCmd, {
      cwd: this.workDir,
      env: buildSafeSandboxEnv(this.workDir, { PORT: String(port) }),
      stdout: "pipe",
      stderr: "pipe",
    });

    // Continuously drain stdout/stderr so Next.js preview logs never stall on a full OS pipe buffer
    let stderrTail = "";
    const drainPipe = async (stream: ReadableStream<Uint8Array> | null, captureTail: boolean) => {
      if (!stream) return;
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (captureTail && value) {
            stderrTail = (stderrTail + decoder.decode(value, { stream: true })).slice(-4000);
          }
        }
      } catch {
        // Stream closed on process exit
      }
    };
    const stdoutDrain = drainPipe(proc.stdout, false);
    const stderrDrain = drainPipe(proc.stderr, true);

    const previewUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 20_000;
    let ready = false;

    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        break;
      }
      try {
        const res = await fetch(`${previewUrl}/api/health`, {
          signal: AbortSignal.timeout(1_500),
        });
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
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        proc.kill("SIGKILL");
      }
      await Promise.race([Promise.allSettled([stdoutDrain, stderrDrain]), Bun.sleep(1_000)]);
      throw new Error(
        `Sandbox server failed to start on port ${port}: ${stderrTail.trim() || `exited with code ${proc.exitCode ?? "unknown"}`}`,
      );
    }

    return {
      port,
      previewUrl,
      stop: async () => {
        try {
          process.kill(-proc.pid, "SIGTERM");
        } catch {
          proc.kill("SIGTERM");
        }
        await Bun.sleep(200);
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch {
          try {
            proc.kill("SIGKILL");
          } catch {
            // Already exited
          }
        }
      },
    };
  }

  async destroy(): Promise<void> {
    rmSync(this.workDir, { recursive: true, force: true });
  }
}

/**
 * Remote KVM VPS Firecracker provider:
 * - Hard-capped at 2048 MiB (2 GB) RAM per microVM
 * - Runs Gate 2 via the single pooled Playwright instance on the same VPS
 * - Works with VpsIdleReaper + WorkspaceSnapshot so idle VMs preserve/push code before destroy
 */
export class FirecrackerSandboxProvider implements SandboxProvider {
  readonly name = "firecracker" as const;

  constructor(
    private readonly vpsUrl = process.env.FIRECRACKER_VPS_URL ?? "",
    private readonly vpsSecret = process.env.SANDBOX_VPS_SECRET ?? "",
    private readonly maxMemoryMib = Math.min(
      MAX_FIRECRACKER_RAM_MIB,
      Number(process.env.SANDBOX_MAX_RAM_MIB ?? MAX_FIRECRACKER_RAM_MIB),
    ),
  ) {}

  private async rpc<T>(
    path: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this.vpsUrl || !this.vpsSecret) {
      throw new Error(
        "FIRECRACKER_VPS_URL and SANDBOX_VPS_SECRET are required when SANDBOX_PROVIDER=firecracker",
      );
    }
    const timeoutSignal = AbortSignal.timeout(130_000);
    const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    const res = await fetch(`${this.vpsUrl.replace(/\/$/, "")}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.vpsSecret}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: combinedSignal,
    });
    const json = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) {
      throw new Error(json.error ?? `Firecracker VPS RPC ${path} failed (${res.status})`);
    }
    return json;
  }

  async boot(runId: string, envVars: Record<string, string> = {}): Promise<SandboxInstance> {
    const clean = sanitizeEnvVars(envVars);
    const booted = await this.rpc<{ vmId: string; previewUrl: string }>("/vms", "POST", {
      runId,
      memoryMib: this.maxMemoryMib,
      envVars: clean,
    });
    return new FirecrackerSandboxInstance(booted.vmId, booted.previewUrl, this.rpc.bind(this));
  }

  rehydrate(runId: string, workDir: string): SandboxInstance | null {
    if (!workDir.startsWith("fc:")) return null;
    const vmId = workDir.slice(3);
    const previewDomain = process.env.FIRECRACKER_PREVIEW_DOMAIN ?? "preview.localhost";
    return new FirecrackerSandboxInstance(
      vmId,
      `https://${runId}.${previewDomain}`,
      this.rpc.bind(this),
    );
  }
}

class FirecrackerSandboxInstance implements SandboxInstance {
  readonly provider = "firecracker" as const;
  readonly workDir: string;
  lastActivityAt = Date.now();

  constructor(
    readonly id: string,
    private readonly defaultPreviewUrl: string,
    private readonly rpc: <T>(
      path: string,
      method: "GET" | "POST" | "DELETE",
      body?: unknown,
      signal?: AbortSignal,
    ) => Promise<T>,
  ) {
    this.workDir = `fc:${id}`;
  }

  touch(): void {
    this.lastActivityAt = Date.now();
  }

  exec(
    cmd: string,
    opts?: { timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal },
  ): Promise<ExecResult> {
    this.touch();
    return this.rpc<ExecResult>(
      `/vms/${this.id}/exec`,
      "POST",
      {
        cmd,
        timeoutMs: opts?.timeoutMs,
        ...(opts?.env ? { env: sanitizeEnvVars(opts.env) } : {}),
      },
      opts?.signal,
    );
  }

  execArgv(
    argv: string[],
    opts?: { timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal },
  ): Promise<ExecResult> {
    this.touch();
    return this.rpc<ExecResult>(
      `/vms/${this.id}/exec`,
      "POST",
      {
        argv,
        timeoutMs: opts?.timeoutMs,
        ...(opts?.env ? { env: sanitizeEnvVars(opts.env) } : {}),
      },
      opts?.signal,
    );
  }

  async readFile(relPath: string): Promise<string> {
    this.touch();
    assertSafePath("/workspace", relPath, { allowProtected: true, allowEnvFiles: false });
    const res = await this.rpc<{ content: string }>(`/vms/${this.id}/files/read`, "POST", {
      path: relPath,
    });
    return res.content;
  }

  async readFileBuffer(relPath: string): Promise<Buffer> {
    this.touch();
    assertSafePath("/workspace", relPath, { allowProtected: true, allowEnvFiles: false });
    const res = await this.rpc<{ base64: string }>(`/vms/${this.id}/files/read`, "POST", {
      path: relPath,
      base64: true,
    });
    return Buffer.from(res.base64, "base64");
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    this.touch();
    assertSafePath("/workspace", relPath, { allowEnvFiles: false });
    await this.rpc(`/vms/${this.id}/files/write`, "POST", { path: relPath, content });
  }

  async writeFileBuffer(relPath: string, data: Buffer): Promise<void> {
    this.touch();
    assertSafePath("/workspace", relPath, { allowEnvFiles: false });
    await this.rpc(`/vms/${this.id}/files/write`, "POST", {
      path: relPath,
      base64: data.toString("base64"),
    });
  }

  async deleteFile(relPath: string): Promise<void> {
    this.touch();
    assertSafePath("/workspace", relPath, { allowEnvFiles: false });
    await this.rpc(`/vms/${this.id}/files/delete`, "POST", { path: relPath });
  }

  async writeEnvFiles(envVars: Record<string, string>): Promise<void> {
    this.touch();
    const clean = sanitizeEnvVars(envVars);
    await this.rpc(`/vms/${this.id}/env`, "POST", { envVars: clean });
  }

  async listFiles(relDir = "."): Promise<string[]> {
    this.touch();
    const res = await this.rpc<{ files: string[] }>(`/vms/${this.id}/files/list`, "POST", {
      relDir,
    });
    return res.files;
  }

  async listDocs(filter?: string): Promise<string[]> {
    this.touch();
    const res = await this.rpc<{ docs: string[] }>(`/vms/${this.id}/docs/list`, "POST", {
      filter,
    });
    return res.docs;
  }

  async grep(pattern: string, relDir = "."): Promise<GrepMatch[]> {
    this.touch();
    const res = await this.rpc<{ matches: GrepMatch[] }>(`/vms/${this.id}/files/grep`, "POST", {
      pattern,
      relDir,
    });
    return res.matches;
  }

  async gitCheckpoint(message: string): Promise<string> {
    this.touch();
    const res = await this.rpc<{ hash: string }>(`/vms/${this.id}/git/checkpoint`, "POST", {
      message,
    });
    return res.hash;
  }

  async gitCheckpoints(): Promise<GitCheckpointInfo[]> {
    this.touch();
    const res = await this.rpc<{ checkpoints: GitCheckpointInfo[] }>(
      `/vms/${this.id}/git/checkpoints`,
      "GET",
    );
    return res.checkpoints;
  }

  async gitDiff(fromHash?: string, toHash?: string): Promise<GitDiffResult> {
    this.touch();
    return this.rpc<GitDiffResult>(`/vms/${this.id}/git/diff`, "POST", {
      fromHash,
      toHash,
    });
  }

  async gitRollback(commitHash: string): Promise<void> {
    this.touch();
    if (!SAFE_GIT_HASH_RE.test(commitHash)) {
      throw new Error(`Invalid git commit hash: ${commitHash}`);
    }
    await this.rpc(`/vms/${this.id}/git/rollback`, "POST", { commitHash });
  }

  async startServer(): Promise<RunningServer> {
    this.touch();
    const res = await this.rpc<{ port: number; previewUrl?: string }>(
      `/vms/${this.id}/server/start`,
      "POST",
      {},
    );
    return {
      port: res.port,
      previewUrl: res.previewUrl ?? this.defaultPreviewUrl,
      stop: async () => {
        await this.rpc(`/vms/${this.id}/server/stop`, "POST", {}).catch(() => {});
      },
    };
  }

  async verifyRuntime(routes: string[], apiRoutes?: string[]): Promise<RuntimeVerifyResult> {
    this.touch();
    return this.rpc<RuntimeVerifyResult>(`/vms/${this.id}/verify-runtime`, "POST", {
      routes,
      apiRoutes,
    });
  }

  async destroy(): Promise<void> {
    await this.rpc(`/vms/${this.id}`, "DELETE");
  }
}

export function createSandboxProvider(): SandboxProvider {
  const mode = process.env.SANDBOX_PROVIDER ?? "local";
  if (mode === "firecracker") {
    return new FirecrackerSandboxProvider();
  }
  return new LocalSandboxProvider();
}
