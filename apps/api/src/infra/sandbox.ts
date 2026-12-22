import { existsSync } from "node:fs";
import { access, cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, join, relative, resolve } from "node:path";
import { assertSafePath, sanitizeEnvVars } from "../harness/guardrails";
import { logStructured } from "./observability";

export const MAX_FIRECRACKER_RAM_MIB = 2048;

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** Output was capped (head + tail kept with a marker in between). */
  truncated?: boolean;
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

export interface RuntimeVerifyScreenshot {
  route: string;
  viewport: "desktop" | "mobile";
  dataBase64: string;
  mimeType: "image/png";
}

export interface RuntimeVerifyResult {
  passed: boolean;
  logs: string;
  durationMs: number;
  checkedRoutes?: string[];
  failures?: Array<{ route: string; kind: string; detail: string }>;
  screenshots?: RuntimeVerifyScreenshot[];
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

export interface ExecOptions {
  timeoutMs?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface WriteFileOptions {
  /** Skips only the protected-template-file check. Harness-internal callers only. */
  allowProtected?: boolean;
}

export interface SandboxInstance {
  id: string;
  provider: "local" | "firecracker" | "fargate";
  workDir: string;
  lastActivityAt: number;
  touch(): void;
  execArgv(argv: string[], opts?: ExecOptions): Promise<ExecResult>;
  readFile(relPath: string): Promise<string>;
  /** Batch text read in input order; `content: null` for missing, blocked or binary files. */
  readFiles(relPaths: string[]): Promise<Array<{ path: string; content: string | null }>>;
  readFileBuffer(relPath: string): Promise<Buffer>;
  writeFile(relPath: string, content: string, opts?: WriteFileOptions): Promise<void>;
  writeFileBuffer(relPath: string, data: Buffer, opts?: WriteFileOptions): Promise<void>;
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
  readonly name: "local" | "firecracker" | "fargate";
  boot(runId: string, envVars?: Record<string, string>): Promise<SandboxInstance>;
  rehydrate?(runId: string, workDir: string): SandboxInstance | null;
  /** local: the work dir exists; firecracker: GET /vms/:id answers 200; fargate: DescribeTasks is RUNNING. */
  isAlive?(instance: SandboxInstance): Promise<boolean>;
}

// NODE_ENV is deliberately absent: sandbox commands must never inherit the API's NODE_ENV
// (npm would skip devDependencies under production; next sets its own).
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
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "BUN_INSTALL",
] as const;

const BINARY_EXT_RE = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|eot|pdf|zip|mp4|mp3)$/i;

const OUTPUT_HEAD_CHARS = 128 * 1024;
const OUTPUT_TAIL_CHARS = 128 * 1024;
// After the main process exits, how long leftover group members may keep the pipes open.
const STRAGGLER_GRACE_MS = 2_000;
const READ_FILES_CONCURRENCY = 16;
const READ_MANY_MAX_PATHS = 500;

/** Collects stream text, keeping the first and last ~128 KB once the cap is exceeded. */
export class CappedOutput {
  private head = "";
  private tail = "";
  private dropped = 0;

  push(text: string): void {
    if (!text) return;
    if (this.head.length < OUTPUT_HEAD_CHARS) {
      const room = OUTPUT_HEAD_CHARS - this.head.length;
      this.head += text.slice(0, room);
      text = text.slice(room);
      if (!text) return;
    }
    this.tail += text;
    if (this.tail.length > OUTPUT_TAIL_CHARS * 2) this.trimTail();
  }

  private trimTail(): void {
    if (this.tail.length <= OUTPUT_TAIL_CHARS) return;
    const cut = this.tail.length - OUTPUT_TAIL_CHARS;
    this.dropped += cut;
    this.tail = this.tail.slice(cut);
  }

  get truncated(): boolean {
    this.trimTail();
    return this.dropped > 0;
  }

  toString(): string {
    this.trimTail();
    if (this.dropped === 0) return this.head + this.tail;
    return `${this.head}\n...[output truncated: ${this.dropped} characters omitted]...\n${this.tail}`;
  }
}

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

export function formatEnvValue(value: string): string {
  if (/[\s#"']/.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

export function serializeEnvFile(envVars: Record<string, string>): string {
  const clean = sanitizeEnvVars(envVars);
  const entries = Object.entries(clean);
  if (entries.length === 0) return "";
  return `${entries.map(([k, v]) => `${k}=${formatEnvValue(v)}`).join("\n")}\n`;
}

function isErrnoCode(err: unknown, ...codes: string[]): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    codes.includes(String((err as { code?: unknown }).code))
  );
}

async function readTextIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if (isErrnoCode(err, "ENOENT", "ENOTDIR")) return null;
    throw err;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function buildSafeSandboxEnv(
  workDir: string,
  extraEnv?: Record<string, string>,
): Promise<Record<string, string>> {
  const safe: Record<string, string> = {};
  for (const key of SAFE_HOST_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) safe[key] = val;
  }

  const envLocal = await readTextIfExists(join(workDir, ".env.local"));
  if (envLocal !== null) {
    Object.assign(safe, parseEnvFile(envLocal));
  }

  if (extraEnv) {
    Object.assign(safe, extraEnv);
  }
  return safe;
}

function killProcessGroup(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited
    }
  }
}

async function drainInto(
  stream: ReadableStream<Uint8Array> | null | undefined,
  sink: CappedOutput,
  readers: Array<ReadableStreamDefaultReader<Uint8Array>>,
): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  readers.push(reader);
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) sink.push(decoder.decode(value, { stream: true }));
    }
    sink.push(decoder.decode());
  } catch {
    // Stream cancelled or closed on process exit
  }
}

/** Resolves true when `promise` settles within `ms`, false otherwise; never leaves a timer behind. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((res) => {
    timer = setTimeout(() => res(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true, () => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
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

function isHiddenEntryName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === "node_modules" ||
    lower === ".next" ||
    lower === ".git" ||
    (lower.startsWith(".env") && lower !== ".env.example") ||
    lower.endsWith(".tsbuildinfo") ||
    lower === "next-env.d.ts"
  );
}

/**
 * Contract 1 hide rules for `listFiles`: node_modules, .next, .git, .env* (except .env.example),
 * src/generated/**, *.tsbuildinfo and next-env.d.ts.
 */
export function isHiddenSandboxPath(relPath: string): boolean {
  const norm = relPath
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  if (!norm || norm === ".") return false;
  const lower = norm.toLowerCase();
  if (lower === "src/generated" || lower.startsWith("src/generated/")) return true;
  return lower.split("/").some((segment) => isHiddenEntryName(segment));
}

async function walkFiles(root: string, base: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch (err) {
    if (isErrnoCode(err, "ENOENT", "ENOTDIR")) return;
    throw err;
  }
  for (const entry of entries) {
    if (isHiddenEntryName(entry.name)) continue;
    const full = join(base, entry.name);
    const rel = relative(root, full).replace(/\\/g, "/");
    if (isHiddenSandboxPath(rel)) continue;
    if (entry.isDirectory()) {
      await walkFiles(root, full, out);
    } else {
      out.push(rel);
    }
  }
}

async function walkDocPaths(rootDir: string, currentDir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await walkDocPaths(rootDir, full, out);
    } else if (/\.(md|mdx)$/i.test(entry.name)) {
      out.push(relative(rootDir, full).replace(/\\/g, "/"));
    }
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}

function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8_000).includes(0);
}

async function runQuiet(argv: string[]): Promise<boolean> {
  try {
    const proc = Bun.spawn(argv, { stdout: "ignore", stderr: "ignore" });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

let reflinkWarningLogged = false;

function warnNoReflinkOnce(templateDir: string): void {
  if (reflinkWarningLogged) return;
  reflinkWarningLogged = true;
  logStructured("warn", "sandbox.template_copy.no_reflink", {
    templateDir,
    platform: process.platform,
    message:
      "Copy-on-write clone (reflink) is unavailable; every local sandbox boot is a full copy of the template node_modules. Put .sandboxes and the template on APFS, Btrfs or XFS (reflink=1) to avoid it.",
  });
}

/** Test hook: lets a test observe the one-time reflink warning again. */
export function resetReflinkWarningForTests(): void {
  reflinkWarningLogged = false;
}

async function copyTemplate(templateDir: string, workDir: string): Promise<void> {
  await cp(templateDir, workDir, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => {
      const name = basename(src);
      return name !== ".next" && name !== ".git" && name !== "node_modules";
    },
  });

  const srcModules = join(templateDir, "node_modules");
  const dstModules = join(workDir, "node_modules");
  if (!(await pathExists(srcModules))) return;

  // Copy-on-write clone (APFS clonefile / Btrfs, XFS reflink) keeps a ~750 MB node_modules
  // copy under a second without sharing writable state across sandboxes.
  if (process.platform === "darwin") {
    if (await runQuiet(["cp", "-Rc", srcModules, dstModules])) return;
  } else if (process.platform === "linux") {
    if (await runQuiet(["cp", "-a", "--reflink=always", srcModules, dstModules])) return;
  }
  await rm(dstModules, { recursive: true, force: true });
  warnNoReflinkOnce(templateDir);

  if (await runQuiet(["cp", "-a", srcModules, dstModules])) return;
  await rm(dstModules, { recursive: true, force: true });
  await cp(srcModules, dstModules, { recursive: true, verbatimSymlinks: true });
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
 * Runs model-written code on the API host: refused in production (see createSandboxProvider).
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
    if (!(await pathExists(this.templateDir))) {
      throw new Error(`Template directory not found: ${this.templateDir}`);
    }

    await mkdir(this.sandboxesRoot, { recursive: true });
    const workDir = join(this.sandboxesRoot, `${runId}-${Date.now()}`);
    await mkdir(workDir, { recursive: true });

    try {
      await copyTemplate(this.templateDir, workDir);

      const instance = new LocalSandboxInstance(runId, workDir);
      if (Object.keys(envVars).length > 0) {
        await instance.writeEnvFiles(envVars);
      }

      for (const argv of [
        ["git", "init"],
        ["git", "config", "user.email", "harness@nextai.local"],
        ["git", "config", "user.name", "nextai"],
      ]) {
        const res = await instance.execArgv(argv);
        if (res.exitCode !== 0) {
          throw new Error(`${argv.join(" ")} failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
        }
      }
      await instance.gitCheckpoint("chk-0: base template");
      return instance;
    } catch (err) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  rehydrate(runId: string, workDir: string): SandboxInstance | null {
    if (!workDir || workDir.startsWith("fc:") || !existsSync(workDir)) return null;
    return new LocalSandboxInstance(runId, workDir);
  }

  async isAlive(instance: SandboxInstance): Promise<boolean> {
    if (instance.provider !== "local") return false;
    try {
      return (await stat(instance.workDir)).isDirectory();
    } catch {
      return false;
    }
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

  async execArgv(argv: string[], opts?: ExecOptions): Promise<ExecResult> {
    this.touch();
    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const start = Date.now();
    const env = await buildSafeSandboxEnv(this.workDir, opts?.env);

    // detached: the command leads its own process group, so a timeout or abort can kill
    // everything it started (npm -> node -> next build workers), not only the direct child.
    const proc = Bun.spawn(argv, {
      cwd: this.workDir,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });

    let timedOut = false;
    const killAll = () => {
      timedOut = true;
      killProcessGroup(proc.pid);
    };
    if (opts?.signal?.aborted) {
      killAll();
    } else {
      opts?.signal?.addEventListener("abort", killAll, { once: true });
    }
    const timer = setTimeout(killAll, timeoutMs);

    const stdout = new CappedOutput();
    const stderr = new CappedOutput();
    const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
    const drains = Promise.all([
      drainInto(proc.stdout, stdout, readers),
      drainInto(proc.stderr, stderr, readers),
    ]);

    const exitCode = await proc.exited;
    clearTimeout(timer);
    opts?.signal?.removeEventListener("abort", killAll);

    // A background child that outlives the main process would hold the pipes open forever.
    const drained = await settlesWithin(drains, STRAGGLER_GRACE_MS);
    if (!drained) {
      killProcessGroup(proc.pid);
      await settlesWithin(drains, 500);
      for (const reader of readers) reader.cancel().catch(() => {});
    }

    const truncated = stdout.truncated || stderr.truncated;
    return {
      exitCode,
      stdout: stdout.toString(),
      stderr: stderr.toString(),
      durationMs: Date.now() - start,
      timedOut,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  async readFile(relPath: string): Promise<string> {
    this.touch();
    const abs = assertSafePath(this.workDir, relPath, {
      allowProtected: true,
      allowEnvFiles: false,
    });
    return readFile(abs, "utf8");
  }

  async readFiles(relPaths: string[]): Promise<Array<{ path: string; content: string | null }>> {
    this.touch();
    return mapWithConcurrency(relPaths, READ_FILES_CONCURRENCY, async (path) => {
      try {
        if (typeof path !== "string" || BINARY_EXT_RE.test(path)) return { path, content: null };
        const abs = assertSafePath(this.workDir, path, {
          allowProtected: true,
          allowEnvFiles: false,
        });
        const buf = await readFile(abs);
        return { path, content: looksBinary(buf) ? null : buf.toString("utf8") };
      } catch {
        return { path, content: null };
      }
    });
  }

  async readFileBuffer(relPath: string): Promise<Buffer> {
    this.touch();
    const abs = assertSafePath(this.workDir, relPath, {
      allowProtected: true,
      allowEnvFiles: false,
    });
    return readFile(abs);
  }

  async writeFile(relPath: string, content: string, opts?: WriteFileOptions): Promise<void> {
    this.touch();
    const abs = assertSafePath(this.workDir, relPath, {
      allowProtected: opts?.allowProtected === true,
      allowEnvFiles: false,
    });
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }

  async writeFileBuffer(relPath: string, data: Buffer, opts?: WriteFileOptions): Promise<void> {
    this.touch();
    const abs = assertSafePath(this.workDir, relPath, {
      allowProtected: opts?.allowProtected === true,
      allowEnvFiles: false,
    });
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, data);
  }

  async deleteFile(relPath: string): Promise<void> {
    this.touch();
    const abs = assertSafePath(this.workDir, relPath, { allowEnvFiles: false });
    await rm(abs, { force: true });
  }

  async writeEnvFiles(envVars: Record<string, string>): Promise<void> {
    this.touch();
    const clean = sanitizeEnvVars(envVars);
    const localPath = join(this.workDir, ".env.local");
    const existingText = await readTextIfExists(localPath);
    const existing = existingText !== null ? parseEnvFile(existingText) : {};
    const merged = { ...existing, ...clean };

    if (Object.keys(merged).length > 0) {
      await writeFile(localPath, serializeEnvFile(merged), "utf8");
    }

    const examplePath = join(this.workDir, ".env.example");
    const exampleText = await readTextIfExists(examplePath);
    const exampleExisting = exampleText !== null ? parseEnvFile(exampleText) : {};
    const allExampleKeys = Array.from(
      new Set([...Object.keys(exampleExisting), ...Object.keys(merged)]),
    );
    if (allExampleKeys.length > 0) {
      await writeFile(examplePath, `${allExampleKeys.map((k) => `${k}=`).join("\n")}\n`, "utf8");
    }
  }

  async listFiles(relDir = "."): Promise<string[]> {
    this.touch();
    const out: string[] = [];
    const normalized = relDir.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
    if (!normalized || normalized === ".") {
      await walkFiles(this.workDir, this.workDir, out);
      return out.sort();
    }

    const abs = assertSafePath(this.workDir, normalized, { allowProtected: true });
    const rel = relative(this.workDir, abs).replace(/\\/g, "/");
    if (isHiddenSandboxPath(rel)) return [];
    let info;
    try {
      info = await stat(abs);
    } catch {
      return [];
    }
    if (!info.isDirectory()) return [rel];
    await walkFiles(this.workDir, abs, out);
    return out.sort();
  }

  async listDocs(filter?: string): Promise<string[]> {
    this.touch();
    const allDocs: string[] = [];
    await walkDocPaths(this.workDir, join(this.workDir, "docs"), allDocs);
    await walkDocPaths(this.workDir, join(this.workDir, "node_modules/next/dist/docs"), allDocs);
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
      let buf: Buffer;
      try {
        buf = await readFile(assertSafePath(this.workDir, f, { allowProtected: true }));
      } catch {
        continue;
      }
      if (looksBinary(buf)) continue;
      const lines = buf.toString("utf8").split("\n");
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
    const steps: string[][] = [
      ["git", "add", "-A"],
      ["git", "commit", "--allow-empty", "--no-verify", "-m", message],
    ];
    for (const argv of steps) {
      const res = await this.execArgv(argv);
      if (res.exitCode !== 0 || res.timedOut) {
        const detail = (res.stderr.trim() || res.stdout.trim()).slice(-2_000);
        throw new Error(
          `gitCheckpoint failed: \`${argv.slice(0, 2).join(" ")}\` exited ${res.exitCode}${res.timedOut ? " (timed out)" : ""}: ${detail}`,
        );
      }
    }
    const head = await this.execArgv(["git", "rev-parse", "HEAD"]);
    const hash = head.stdout.trim();
    if (head.exitCode !== 0 || !/^[a-f0-9]{40}$/i.test(hash)) {
      throw new Error(
        `gitCheckpoint failed: \`git rev-parse HEAD\` exited ${head.exitCode}: ${head.stderr.trim().slice(-2_000)}`,
      );
    }
    return hash;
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
    const spawnCmd = (await pathExists(nextBin))
      ? [nextBin, "start", "-p", String(port), "-H", "127.0.0.1"]
      : ["npx", "next", "start", "-p", String(port), "-H", "127.0.0.1"];

    const proc = Bun.spawn(spawnCmd, {
      cwd: this.workDir,
      env: await buildSafeSandboxEnv(this.workDir, { PORT: String(port) }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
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
      killProcessGroup(proc.pid, "SIGKILL");
      await Promise.race([Promise.allSettled([stdoutDrain, stderrDrain]), Bun.sleep(1_000)]);
      throw new Error(
        `Sandbox server failed to start on port ${port}: ${stderrTail.trim() || `exited with code ${proc.exitCode ?? "unknown"}`}`,
      );
    }

    return {
      port,
      previewUrl,
      stop: async () => {
        killProcessGroup(proc.pid, "SIGTERM");
        await Promise.race([proc.exited, Bun.sleep(1_000)]);
        // Next's worker processes may outlive the leader: always sweep the whole group.
        killProcessGroup(proc.pid, "SIGKILL");
      },
    };
  }

  async destroy(): Promise<void> {
    await rm(this.workDir, { recursive: true, force: true });
  }
}

/** Error from the VPS agent, carrying the HTTP status. */
export class SandboxRpcError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "SandboxRpcError";
  }
}

export type RpcFn = <T>(
  path: string,
  method: "GET" | "POST" | "DELETE",
  body?: unknown,
  signal?: AbortSignal,
  timeoutMs?: number,
) => Promise<T>;

export const DEFAULT_RPC_TIMEOUT_MS = 130_000;

function isVmNotFound(err: unknown): boolean {
  return err instanceof SandboxRpcError && err.status === 404 && /vm not found/i.test(err.message);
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

  private async request(
    path: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<{ status: number; ok: boolean; json: Record<string, unknown> }> {
    if (!this.vpsUrl || !this.vpsSecret) {
      throw new Error(
        "FIRECRACKER_VPS_URL and SANDBOX_VPS_SECRET are required when SANDBOX_PROVIDER=firecracker",
      );
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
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
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, ok: res.ok, json: json ?? {} };
  }

  private async rpc<T>(
    path: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<T> {
    const res = await this.request(path, method, body, signal, timeoutMs);
    if (!res.ok) {
      const error = typeof res.json.error === "string" ? res.json.error : "";
      throw new SandboxRpcError(
        error || `Firecracker VPS RPC ${path} failed (${res.status})`,
        res.status,
      );
    }
    return res.json as T;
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

  /** Builds a handle without contacting the VPS; callers must confirm it with `isAlive`. */
  rehydrate(runId: string, workDir: string): SandboxInstance | null {
    if (!workDir.startsWith("fc:")) return null;
    const vmId = workDir.slice(3);
    if (!vmId) return null;
    const previewDomain = process.env.FIRECRACKER_PREVIEW_DOMAIN ?? "preview.localhost";
    return new FirecrackerSandboxInstance(
      vmId,
      `https://${runId}.${previewDomain}`,
      this.rpc.bind(this),
    );
  }

  async isAlive(instance: SandboxInstance): Promise<boolean> {
    if (instance.provider !== "firecracker") return false;
    try {
      const res = await this.request(
        `/vms/${encodeURIComponent(instance.id)}`,
        "GET",
        undefined,
        undefined,
        10_000,
      );
      return res.status === 200 && res.json.alive !== false;
    } catch {
      return false;
    }
  }
}

export class RemoteSandboxInstance implements SandboxInstance {
  readonly provider: "firecracker" | "fargate";
  readonly workDir: string;
  lastActivityAt = Date.now();
  private readManyUnsupported = false;
  private readonly routePrefix: string;
  private readonly destroyFn?: () => Promise<void>;

  constructor(
    readonly id: string,
    private readonly defaultPreviewUrl: string,
    private readonly rpc: RpcFn,
    opts?: {
      provider?: "firecracker" | "fargate";
      workDir?: string;
      routePrefix?: string;
      destroyFn?: () => Promise<void>;
    },
  ) {
    this.provider = opts?.provider ?? "firecracker";
    this.workDir = opts?.workDir ?? `fc:${id}`;
    this.routePrefix = opts?.routePrefix ?? `/vms/${id}`;
    this.destroyFn = opts?.destroyFn;
  }

  private p(subPath: string): string {
    return `${this.routePrefix}${subPath}`;
  }

  touch(): void {
    this.lastActivityAt = Date.now();
  }

  execArgv(argv: string[], opts?: ExecOptions): Promise<ExecResult> {
    this.touch();
    const commandTimeout = opts?.timeoutMs ?? 60_000;
    return this.rpc<ExecResult>(
      this.p("/exec"),
      "POST",
      {
        argv,
        timeoutMs: opts?.timeoutMs,
        ...(opts?.env ? { env: sanitizeEnvVars(opts.env) } : {}),
      },
      opts?.signal,
      // The HTTP call must outlive the command's own timeout inside the VM/container.
      Math.max(DEFAULT_RPC_TIMEOUT_MS, commandTimeout + 15_000),
    );
  }

  async readFile(relPath: string): Promise<string> {
    this.touch();
    assertSafePath("/workspace", relPath, { allowProtected: true, allowEnvFiles: false });
    const res = await this.rpc<{ content: string }>(this.p("/files/read"), "POST", {
      path: relPath,
    });
    return res.content;
  }

  async readFiles(relPaths: string[]): Promise<Array<{ path: string; content: string | null }>> {
    this.touch();
    const results = relPaths.map((path) => ({ path, content: null as string | null }));
    const allowed: number[] = [];
    relPaths.forEach((path, i) => {
      if (typeof path !== "string" || BINARY_EXT_RE.test(path)) return;
      try {
        assertSafePath("/workspace", path, { allowProtected: true, allowEnvFiles: false });
        allowed.push(i);
      } catch {
        // Blocked path stays null
      }
    });

    for (let offset = 0; offset < allowed.length; offset += READ_MANY_MAX_PATHS) {
      const chunk = allowed.slice(offset, offset + READ_MANY_MAX_PATHS);
      if (!this.readManyUnsupported) {
        try {
          const res = await this.rpc<{ files?: Array<{ path: string; content: string | null }> }>(
            this.p("/files/read-many"),
            "POST",
            { paths: chunk.map((i) => relPaths[i]) },
          );
          const byPath = new Map((res.files ?? []).map((f) => [f.path, f.content]));
          for (const i of chunk) {
            const content = byPath.get(relPaths[i]!);
            results[i]!.content =
              typeof content === "string" && !content.includes("\u0000") ? content : null;
          }
          continue;
        } catch (err) {
          const olderAgent =
            err instanceof SandboxRpcError &&
            (err.status === 404 || err.status === 405) &&
            !isVmNotFound(err);
          if (!olderAgent) throw err;
          this.readManyUnsupported = true;
        }
      }

      await mapWithConcurrency(chunk, 8, async (i) => {
        try {
          const content = await this.readFile(relPaths[i]!);
          results[i]!.content = content.includes("\u0000") ? null : content;
        } catch (err) {
          if (isVmNotFound(err)) throw err;
          results[i]!.content = null;
        }
      });
    }
    return results;
  }

  async readFileBuffer(relPath: string): Promise<Buffer> {
    this.touch();
    assertSafePath("/workspace", relPath, { allowProtected: true, allowEnvFiles: false });
    const res = await this.rpc<{ base64: string }>(this.p("/files/read"), "POST", {
      path: relPath,
      base64: true,
    });
    return Buffer.from(res.base64, "base64");
  }

  async writeFile(relPath: string, content: string, opts?: WriteFileOptions): Promise<void> {
    this.touch();
    assertSafePath("/workspace", relPath, {
      allowProtected: opts?.allowProtected === true,
      allowEnvFiles: false,
    });
    await this.rpc(this.p("/files/write"), "POST", { path: relPath, content });
  }

  async writeFileBuffer(relPath: string, data: Buffer, opts?: WriteFileOptions): Promise<void> {
    this.touch();
    assertSafePath("/workspace", relPath, {
      allowProtected: opts?.allowProtected === true,
      allowEnvFiles: false,
    });
    await this.rpc(this.p("/files/write"), "POST", {
      path: relPath,
      base64: data.toString("base64"),
    });
  }

  async deleteFile(relPath: string): Promise<void> {
    this.touch();
    assertSafePath("/workspace", relPath, { allowEnvFiles: false });
    await this.rpc(this.p("/files/delete"), "POST", { path: relPath });
  }

  async writeEnvFiles(envVars: Record<string, string>): Promise<void> {
    this.touch();
    const clean = sanitizeEnvVars(envVars);
    // Merge into the sandbox's .env.local (Contract 2); never wipe keys written earlier.
    await this.rpc(this.p("/env"), "POST", { envVars: clean, replace: false });
  }

  async listFiles(relDir = "."): Promise<string[]> {
    this.touch();
    const res = await this.rpc<{ files: string[] }>(this.p("/files/list"), "POST", {
      relDir,
    });
    // Older agents do not apply every hide rule yet.
    return res.files.filter((f) => !isHiddenSandboxPath(f));
  }

  async listDocs(filter?: string): Promise<string[]> {
    this.touch();
    const res = await this.rpc<{ docs: string[] }>(this.p("/docs/list"), "POST", {
      filter,
    });
    return res.docs;
  }

  async grep(pattern: string, relDir = "."): Promise<GrepMatch[]> {
    this.touch();
    const res = await this.rpc<{ matches: GrepMatch[] }>(this.p("/files/grep"), "POST", {
      pattern,
      relDir,
    });
    return res.matches;
  }

  async gitCheckpoint(message: string): Promise<string> {
    this.touch();
    const res = await this.rpc<{ hash: string }>(this.p("/git/checkpoint"), "POST", {
      message,
    });
    if (!res.hash || !/^[a-f0-9]{40}$/i.test(res.hash)) {
      throw new Error(`gitCheckpoint failed: sandbox agent returned no commit hash`);
    }
    return res.hash;
  }

  async gitCheckpoints(): Promise<GitCheckpointInfo[]> {
    this.touch();
    const res = await this.rpc<{ checkpoints: GitCheckpointInfo[] }>(
      this.p("/git/checkpoints"),
      "GET",
    );
    return res.checkpoints;
  }

  async gitDiff(fromHash?: string, toHash?: string): Promise<GitDiffResult> {
    this.touch();
    return this.rpc<GitDiffResult>(this.p("/git/diff"), "POST", {
      fromHash,
      toHash,
    });
  }

  async gitRollback(commitHash: string): Promise<void> {
    this.touch();
    if (!SAFE_GIT_HASH_RE.test(commitHash)) {
      throw new Error(`Invalid git commit hash: ${commitHash}`);
    }
    await this.rpc(this.p("/git/rollback"), "POST", { commitHash });
  }

  async startServer(): Promise<RunningServer> {
    this.touch();
    const res = await this.rpc<{ port?: number; previewUrl?: string }>(
      this.p("/server/start"),
      "POST",
      {},
    );
    return {
      port: res.port ?? 3000,
      previewUrl: res.previewUrl ?? this.defaultPreviewUrl,
      stop: async () => {
        await this.rpc(this.p("/server/stop"), "POST", {}).catch(() => {});
      },
    };
  }

  async verifyRuntime(routes: string[], apiRoutes?: string[]): Promise<RuntimeVerifyResult> {
    this.touch();
    return this.rpc<RuntimeVerifyResult>(this.p("/verify-runtime"), "POST", {
      routes,
      apiRoutes,
    });
  }

  async destroy(): Promise<void> {
    if (this.destroyFn) {
      await this.destroyFn();
      return;
    }
    await this.rpc(this.p(""), "DELETE");
  }
}

const FirecrackerSandboxInstance = RemoteSandboxInstance;

/**
 * Resolves the configured provider. The local provider runs model-written code on the API
 * host as the API user, so it is refused when NODE_ENV=production unless explicitly allowed.
 */
export function createSandboxProvider(): SandboxProvider {
  const mode = (process.env.SANDBOX_PROVIDER ?? "local").trim().toLowerCase();
  if (mode === "firecracker") {
    return new FirecrackerSandboxProvider();
  }
  if (mode === "fargate") {
    const { FargateSandboxProvider } = require("./fargate-sandbox") as typeof import("./fargate-sandbox");
    return new FargateSandboxProvider();
  }
  if (
    process.env.NODE_ENV === "production" &&
    process.env.ALLOW_LOCAL_SANDBOX_IN_PRODUCTION !== "1"
  ) {
    throw new Error(
      `Refusing to start: SANDBOX_PROVIDER resolves to "local" while NODE_ENV=production. ` +
        "The local sandbox runs generated code on the API host. Set SANDBOX_PROVIDER=firecracker or fargate, " +
        "or set ALLOW_LOCAL_SANDBOX_IN_PRODUCTION=1 to accept that risk.",
    );
  }
  return new LocalSandboxProvider();
}
