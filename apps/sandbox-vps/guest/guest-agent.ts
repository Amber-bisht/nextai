import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Lightweight agent running INSIDE each Firecracker microVM at :9090.
 * Executes bounded workspace operations inside /workspace.
 * Self-contained on purpose: the rootfs only ships this file (plus hono).
 *
 * Auth (Contract 2): every route except GET /health needs `Authorization: Bearer <token>`.
 * The token comes from the kernel command line (`na_token=<hex>`, set per VM by the host)
 * or, for local testing, GUEST_AGENT_TOKEN. Without a token every other route is refused.
 */
const BINARY_EXT_RE = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|eot|pdf|zip|mp4|mp3)$/i;
const ENV_FILE_RE = /^\.env(?:\.(?!example$)[\w.-]+)?$/i;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_HASH_RE = /^[a-f0-9]{4,40}$/i;
const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const OUTPUT_HEAD_BYTES = 128 * 1024;
const OUTPUT_TAIL_BYTES = 128 * 1024;
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
const MAX_EXEC_TIMEOUT_MS = 15 * 60_000;
const MAX_READ_MANY = 500;
/** Env vars of the agent itself that must never reach workspace commands. */
const STRIPPED_CHILD_ENV = ["GUEST_AGENT_TOKEN", "na_token", "NODE_ENV"];

export class GuestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export function readGuestToken(
  cmdlinePath = "/proc/cmdline",
  env: Record<string, string | undefined> = process.env,
): string {
  try {
    const cmdline = readFileSync(cmdlinePath, "utf8");
    const m = /(?:^|\s)na_token=([a-f0-9]{32,128})(?:\s|$)/i.exec(cmdline);
    if (m) return m[1]!;
  } catch {
    // Not on Linux or not readable: fall back to env.
  }
  return env.GUEST_AGENT_TOKEN?.trim() ?? "";
}

function tokenMatches(header: string | undefined, token: string): boolean {
  if (!token || !header?.startsWith("Bearer ")) return false;
  const a = Buffer.from(header.slice(7), "utf8");
  const b = Buffer.from(token, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * TL1: resolve first, then check traversal, `.git` and `.env*` on the resolved
 * relative path, case-insensitively.
 */
export function safePath(root: string, relPath: unknown, allowEnv = false): string {
  if (typeof relPath !== "string" || !relPath || relPath.includes("\0")) {
    throw new GuestError(`Invalid path: ${String(relPath)}`);
  }
  const norm = relPath.replace(/\\/g, "/");
  if (norm.startsWith("/") || /^[a-zA-Z]:/.test(norm)) {
    throw new GuestError(`Invalid path: ${relPath}`);
  }
  const absRoot = resolve(root);
  const abs = resolve(absRoot, norm);
  const rel = relative(absRoot, abs).replace(/\\/g, "/");
  if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    throw new GuestError(`Path traversal blocked: ${relPath}`);
  }
  const segments = rel.split("/");
  if (segments.some((s) => s.toLowerCase() === ".git")) {
    throw new GuestError("Cannot access .git");
  }
  const base = segments[segments.length - 1]!;
  if (!allowEnv && ENV_FILE_RE.test(base)) {
    throw new GuestError(`Blocked env file: ${rel}`);
  }
  return abs;
}

/** Contract 1 hide rules for listings and snapshots. */
export function isHiddenWorkspacePath(rel: string): boolean {
  const segments = rel.split("/");
  const lower = segments.map((s) => s.toLowerCase());
  if (lower.some((s) => s === "node_modules" || s === ".next" || s === ".git")) return true;
  const base = segments[segments.length - 1]!;
  if (ENV_FILE_RE.test(base)) return true;
  if (rel.startsWith("src/generated/")) return true;
  if (base.endsWith(".tsbuildinfo") || rel === "next-env.d.ts") return true;
  return false;
}

function walkFiles(root: string, dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = full.slice(root.length + 1).replace(/\\/g, "/");
    if (isHiddenWorkspacePath(entry.isDirectory() ? `${rel}/` : rel)) continue;
    if (entry.isDirectory()) walkFiles(root, full, out);
    else if (entry.isFile()) out.push(rel);
  }
}

function walkDocs(root: string, dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkDocs(root, full, out);
    else if (/\.(md|mdx)$/i.test(entry.name)) out.push(full.slice(root.length + 1).replace(/\\/g, "/"));
  }
}

/** Keeps the first and last N bytes of a stream; drops the middle. */
class CappedOutput {
  private readonly head: Uint8Array[] = [];
  private headBytes = 0;
  private tail: Uint8Array[] = [];
  private tailBytes = 0;
  truncated = false;

  push(chunk: Uint8Array): void {
    if (this.headBytes < OUTPUT_HEAD_BYTES) {
      const take = Math.min(chunk.length, OUTPUT_HEAD_BYTES - this.headBytes);
      this.head.push(chunk.subarray(0, take));
      this.headBytes += take;
      chunk = chunk.subarray(take);
      if (chunk.length === 0) return;
    }
    this.tail.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > OUTPUT_TAIL_BYTES && this.tail.length > 0) {
      this.truncated = true;
      const first = this.tail[0]!;
      const excess = this.tailBytes - OUTPUT_TAIL_BYTES;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailBytes -= first.length;
      } else {
        this.tail[0] = first.subarray(excess);
        this.tailBytes -= excess;
      }
    }
  }

  text(): string {
    const dec = (parts: Uint8Array[]) => Buffer.concat(parts).toString("utf8");
    if (!this.truncated) return dec([...this.head, ...this.tail]);
    return `${dec(this.head)}\n...[output truncated]...\n${dec(this.tail)}`;
  }
}

async function drainInto(stream: ReadableStream<Uint8Array> | null | undefined, out: CappedOutput): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) out.push(value);
    }
  } catch {
    // Stream closed after kill
  } finally {
    reader.releaseLock();
  }
}

export interface ExecOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
}

function childEnv(extra?: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !STRIPPED_CHILD_ENV.includes(k)) base[k] = v;
  }
  return { ...base, ...(extra ?? {}) };
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone
    }
  }
}

/**
 * TL4: runs argv in its own process group (setsid) and kills the whole group on
 * timeout or abort. TL8: stdout/stderr capped at ~256 KB each (head + tail).
 */
export async function runArgv(
  argv: string[],
  opts: { cwd: string; timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal },
): Promise<ExecOutcome> {
  const start = Date.now();
  const timeoutMs = Math.max(1, Math.min(opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, MAX_EXEC_TIMEOUT_MS));
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      cwd: opts.cwd,
      env: childEnv(opts.env),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (err) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - start,
      timedOut: false,
      truncated: false,
    };
  }

  const stdout = new CappedOutput();
  const stderr = new CappedOutput();
  let timedOut = false;
  let killed = false;
  let releaseGrace: (() => void) | null = null;
  const grace = new Promise<void>((r) => {
    releaseGrace = r;
  });
  const kill = () => {
    if (killed) return;
    killed = true;
    killGroup(proc.pid);
    // A process that escaped the group may still hold the pipes; stop waiting after 2 s.
    setTimeout(() => releaseGrace?.(), 2_000);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutMs);
  const onAbort = () => kill();
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  const exitCode = await proc.exited;
  // The command is done; leftover background members of its group would hold the pipes open.
  kill();
  await Promise.race([
    Promise.all([
      drainInto(proc.stdout as ReadableStream<Uint8Array>, stdout),
      drainInto(proc.stderr as ReadableStream<Uint8Array>, stderr),
    ]),
    grace,
  ]);
  clearTimeout(timer);
  opts.signal?.removeEventListener("abort", onAbort);

  return {
    exitCode: timedOut ? (exitCode === 0 ? 124 : exitCode) : exitCode,
    stdout: stdout.text(),
    stderr: stderr.text(),
    durationMs: Date.now() - start,
    timedOut,
    truncated: stdout.truncated || stderr.truncated,
  };
}

/** Parses `.env.local` written by this agent (or by hand). Quoted values use JSON quoting. */
export function parseEnvFile(content: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    if (!ENV_KEY_RE.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      try {
        value = JSON.parse(value) as string;
      } catch {
        value = value.slice(1, -1);
      }
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    }
    out.set(key, value);
  }
  return out;
}

export function serializeEnvValue(v: string): string {
  return /[\s#"'\\]/.test(v) ? JSON.stringify(v) : v;
}

export interface GuestAppOptions {
  workspace?: string;
  /** Bearer token; defaults to /proc/cmdline `na_token=` then env GUEST_AGENT_TOKEN. */
  token?: string;
}

export function createGuestApp(opts: GuestAppOptions = {}): Hono {
  const WORKSPACE = resolve(opts.workspace ?? process.env.GUEST_WORKSPACE ?? "/workspace");
  const token = opts.token ?? readGuestToken();
  let previewProc: ReturnType<typeof Bun.spawn> | null = null;

  const git = (args: string[], timeoutMs = 60_000) => runArgv(["git", ...args], { cwd: WORKSPACE, timeoutMs });
  const gitOrThrow = async (args: string[], timeoutMs?: number) => {
    const res = await git(args, timeoutMs);
    if (res.exitCode !== 0 || res.timedOut) {
      const why = (res.stderr || res.stdout).trim().slice(0, 1000);
      throw new GuestError(`git ${args[0]} failed (exit ${res.exitCode}): ${why}`, 500);
    }
    return res;
  };
  const readJson = async <T>(c: { req: { json: () => Promise<unknown> } }): Promise<T> => {
    try {
      return (await c.req.json()) as T;
    } catch {
      throw new GuestError("Request body must be JSON");
    }
  };

  const app = new Hono();

  app.onError((err, c) => {
    const status = err instanceof GuestError ? err.status : 500;
    return c.json({ error: err.message }, status as 400);
  });

  app.get("/health", (c) => c.json({ ok: true }));

  app.use("*", async (c, next) => {
    if (c.req.path === "/health") return next();
    if (!token) {
      return c.json({ error: "Guest agent has no token configured; refusing request." }, 503);
    }
    if (!tokenMatches(c.req.header("Authorization"), token)) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    await next();
  });

  app.post("/exec", async (c) => {
    const body = await readJson<{
      argv?: unknown;
      cmd?: unknown;
      timeoutMs?: number;
      env?: Record<string, string>;
    }>(c);
    if (body.cmd !== undefined) {
      throw new GuestError("The shell form `cmd` is not supported; send `argv` (string[]).");
    }
    if (
      !Array.isArray(body.argv) ||
      body.argv.length === 0 ||
      !body.argv.every((a) => typeof a === "string")
    ) {
      throw new GuestError("`argv` must be a non-empty array of strings.");
    }
    if (body.env !== undefined) {
      if (typeof body.env !== "object" || body.env === null) throw new GuestError("`env` must be an object.");
      for (const [k, v] of Object.entries(body.env)) {
        if (!ENV_KEY_RE.test(k) || typeof v !== "string") throw new GuestError(`Invalid env entry: ${k}`);
      }
    }
    const out = await runArgv(body.argv as string[], {
      cwd: WORKSPACE,
      timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
      env: body.env,
      signal: c.req.raw.signal,
    });
    return c.json(out);
  });

  app.post("/files/read", async (c) => {
    const { path, base64 } = await readJson<{ path: string; base64?: boolean }>(c);
    const abs = safePath(WORKSPACE, path);
    if (!existsSync(abs)) throw new GuestError(`File not found: ${path}`, 404);
    if (base64) {
      return c.json({ base64: readFileSync(abs).toString("base64") });
    }
    return c.json({ content: readFileSync(abs, "utf8") });
  });

  app.post("/files/read-many", async (c) => {
    const { paths } = await readJson<{ paths?: unknown }>(c);
    if (!Array.isArray(paths)) throw new GuestError("`paths` must be an array of strings.");
    if (paths.length > MAX_READ_MANY) throw new GuestError(`At most ${MAX_READ_MANY} paths per request.`);
    const files = paths.map((p) => {
      const path = typeof p === "string" ? p : String(p);
      try {
        const abs = safePath(WORKSPACE, p);
        if (BINARY_EXT_RE.test(path)) return { path, content: null };
        const buf = readFileSync(abs);
        if (buf.includes(0)) return { path, content: null };
        return { path, content: buf.toString("utf8") };
      } catch {
        return { path, content: null };
      }
    });
    return c.json({ files });
  });

  app.post("/files/write", async (c) => {
    const { path, content, base64 } = await readJson<{
      path: string;
      content?: string;
      base64?: string;
    }>(c);
    const abs = safePath(WORKSPACE, path);
    mkdirSync(dirname(abs), { recursive: true });
    if (base64) writeFileSync(abs, Buffer.from(base64, "base64"));
    else writeFileSync(abs, content ?? "", "utf8");
    return c.json({ ok: true });
  });

  app.post("/files/delete", async (c) => {
    const { path } = await readJson<{ path: string }>(c);
    const abs = safePath(WORKSPACE, path);
    rmSync(abs, { force: true });
    return c.json({ ok: true });
  });

  app.post("/files/list", async (c) => {
    const { relDir } = await readJson<{ relDir?: string }>(c);
    const base = !relDir || relDir === "." ? WORKSPACE : safePath(WORKSPACE, relDir);
    const out: string[] = [];
    walkFiles(WORKSPACE, base, out);
    return c.json({ files: out.sort() });
  });

  app.post("/files/grep", async (c) => {
    const { pattern, relDir } = await readJson<{ pattern: string; relDir?: string }>(c);
    if (typeof pattern !== "string" || !pattern) throw new GuestError("`pattern` is required.");
    const base = !relDir || relDir === "." ? WORKSPACE : safePath(WORKSPACE, relDir);
    const files: string[] = [];
    walkFiles(WORKSPACE, base, files);
    const matches: Array<{ file: string; line: number; text: string }> = [];
    const lower = pattern.toLowerCase();
    for (const f of files.sort()) {
      if (BINARY_EXT_RE.test(f)) continue;
      const lines = readFileSync(join(WORKSPACE, f), "utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.toLowerCase().includes(lower)) {
          matches.push({ file: f, line: i + 1, text: lines[i]!.slice(0, 200) });
          if (matches.length >= 60) return c.json({ matches });
        }
      }
    }
    return c.json({ matches });
  });

  app.post("/docs/list", async (c) => {
    const { filter } = await readJson<{ filter?: string }>(c);
    const docs: string[] = [];
    walkDocs(WORKSPACE, join(WORKSPACE, "docs"), docs);
    walkDocs(WORKSPACE, join(WORKSPACE, "node_modules/next/dist/docs"), docs);
    const q = (filter ?? "").trim().toLowerCase();
    const filtered = q ? docs.filter((d) => d.toLowerCase().includes(q)) : docs;
    return c.json({ docs: filtered.sort().slice(0, 120) });
  });

  // E3: merges into the existing .env.local unless `replace: true`.
  app.post("/env", async (c) => {
    const { envVars, replace } = await readJson<{ envVars?: Record<string, unknown>; replace?: boolean }>(c);
    if (!envVars || typeof envVars !== "object") throw new GuestError("`envVars` must be an object.");
    for (const [k, v] of Object.entries(envVars)) {
      if (!ENV_KEY_RE.test(k) || typeof v !== "string") throw new GuestError(`Invalid env entry: ${k}`);
    }
    const envPath = join(WORKSPACE, ".env.local");
    const merged =
      replace === true || !existsSync(envPath) ? new Map<string, string>() : parseEnvFile(readFileSync(envPath, "utf8"));
    for (const [k, v] of Object.entries(envVars as Record<string, string>)) merged.set(k, v);

    const localContent = Array.from(merged, ([k, v]) => `${k}=${serializeEnvValue(v)}`).join("\n");
    writeFileSync(envPath, localContent ? `${localContent}\n` : "", { encoding: "utf8", mode: 0o600 });
    const exampleContent = Array.from(merged.keys(), (k) => `${k}=`).join("\n");
    writeFileSync(join(WORKSPACE, ".env.example"), exampleContent ? `${exampleContent}\n` : "", "utf8");
    return c.json({ ok: true });
  });

  app.post("/git/checkpoint", async (c) => {
    const { message } = await readJson<{ message: string }>(c);
    if (typeof message !== "string" || !message.trim()) throw new GuestError("`message` is required.");
    await gitOrThrow(["add", "-A"]);
    await gitOrThrow(["commit", "--allow-empty", "-m", message]);
    const rev = await gitOrThrow(["rev-parse", "HEAD"]);
    return c.json({ hash: rev.stdout.trim() });
  });

  app.get("/git/checkpoints", async (c) => {
    const res = await git(["log", "--format=%H%x09%h%x09%s%x09%aI", "-n", "40"]);
    const checkpoints: Array<{ hash: string; shortHash: string; message: string; timestamp: string }> = [];
    // A repo with no commits yet is not an error: it has no checkpoints.
    if (res.exitCode === 0) {
      for (const line of res.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [hash, shortHash, message, timestamp] = line.split("\t");
        if (hash && shortHash) {
          checkpoints.push({
            hash,
            shortHash,
            message: message ?? "",
            timestamp: timestamp ?? new Date().toISOString(),
          });
        }
      }
    }
    return c.json({ checkpoints: checkpoints.reverse() });
  });

  app.post("/git/diff", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { fromHash?: string; toHash?: string };
    const head = (await gitOrThrow(["rev-parse", "HEAD"])).stdout.trim();
    const toHash = body.toHash && SAFE_HASH_RE.test(body.toHash) ? body.toHash : head;
    let fromHash = body.fromHash && SAFE_HASH_RE.test(body.fromHash) ? body.fromHash : "";
    if (!fromHash) {
      const log = (await gitOrThrow(["log", "--format=%H", "-n", "20"])).stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      fromHash = log.length >= 2 ? log[log.length - 1]! : EMPTY_TREE_HASH;
    }

    const args = [
      fromHash,
      toHash,
      "--",
      ".",
      ":(exclude).env",
      ":(exclude).env.local",
      ":(exclude)node_modules",
      ":(exclude).next",
    ];
    const nameStatus = (await gitOrThrow(["diff", "--name-status", ...args])).stdout;
    const rawPatch = (await gitOrThrow(["diff", "--unified=3", ...args])).stdout.slice(0, 120_000);

    const statusMap = new Map<string, "added" | "modified" | "deleted">();
    for (const line of nameStatus.split(/\r?\n/)) {
      const parts = line.trim().split(/\t+/);
      const code = parts[0]?.[0]?.toUpperCase();
      const path = parts[parts.length - 1];
      if (!path) continue;
      statusMap.set(path, code === "A" ? "added" : code === "D" ? "deleted" : "modified");
    }

    const files: Array<{
      path: string;
      status: "added" | "modified" | "deleted";
      additions: number;
      deletions: number;
      patch: string;
    }> = [];
    for (const chunk of rawPatch.split(/^diff --git /m).filter(Boolean)) {
      const patch = `diff --git ${chunk}`;
      const header = chunk.split("\n", 1)[0] ?? "";
      const match = /^a\/(.+?)\s+b\/(.+)$/.exec(header.trim());
      const path = match?.[2] ?? match?.[1];
      if (!path || ENV_FILE_RE.test(path.split("/").pop() ?? "")) continue;
      let additions = 0;
      let deletions = 0;
      for (const line of chunk.split(/\r?\n/)) {
        if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
        else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
      }
      files.push({
        path,
        status: statusMap.get(path) ?? "modified",
        additions,
        deletions,
        patch: patch.slice(0, 24_000),
      });
    }
    return c.json({ fromHash, toHash, files, rawPatch });
  });

  app.post("/git/rollback", async (c) => {
    const { commitHash } = await readJson<{ commitHash: string }>(c);
    if (typeof commitHash !== "string" || !SAFE_HASH_RE.test(commitHash)) {
      throw new GuestError("Invalid commitHash");
    }
    await gitOrThrow(["reset", "--hard", commitHash]);
    await gitOrThrow(["clean", "-fd", "--exclude=.env", "--exclude=.env.local", "--exclude=node_modules"]);
    return c.json({ ok: true });
  });

  app.post("/server/start", async (c) => {
    const { port } = (await c.req.json().catch(() => ({}))) as { port?: number };
    if (previewProc && previewProc.exitCode === null) {
      return c.json({ ok: true });
    }
    previewProc = null;
    const targetPortNum = Number(port ?? 3000);
    if (!Number.isInteger(targetPortNum) || targetPortNum < 1024 || targetPortNum > 65535) {
      throw new GuestError("Invalid port");
    }
    const targetPort = String(targetPortNum);
    const previewLogPath = "/tmp/next-preview.log";
    const logFd = openSync(previewLogPath, "w");
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(["./node_modules/.bin/next", "start", "-p", targetPort, "-H", "0.0.0.0"], {
        cwd: WORKSPACE,
        env: childEnv(),
        stdin: "ignore",
        stdout: logFd,
        stderr: logFd,
        detached: true,
      });
    } finally {
      closeSync(logFd);
    }
    previewProc = proc;

    const readTail = () => {
      try {
        return readFileSync(previewLogPath, "utf8").trim().slice(-800);
      } catch {
        return "";
      }
    };

    for (let i = 0; i < 60; i++) {
      if (proc.exitCode !== null) {
        previewProc = null;
        const tail = readTail();
        return c.json(
          {
            error: `Next.js server exited prematurely (code ${proc.exitCode}).${tail ? `\n${tail}` : ""}`,
          },
          500,
        );
      }
      const res = await fetch(`http://127.0.0.1:${targetPort}/api/health`).catch(() => null);
      if (res?.ok) return c.json({ ok: true });
      await Bun.sleep(300);
    }
    killGroup(proc.pid);
    previewProc = null;
    const tail = readTail();
    return c.json(
      {
        error: `Next.js server failed to respond on :${targetPort}/api/health.${tail ? `\n${tail}` : ""}`,
      },
      500,
    );
  });

  app.post("/server/stop", async (c) => {
    if (previewProc) {
      const proc = previewProc;
      previewProc = null;
      try {
        process.kill(-proc.pid, "SIGTERM");
      } catch {
        // Already exited
      }
      await Bun.sleep(200);
      if (proc.exitCode === null) killGroup(proc.pid);
    }
    return c.json({ ok: true });
  });

  app.get("/snapshot", async (c) => {
    const filesList: string[] = [];
    walkFiles(WORKSPACE, WORKSPACE, filesList);
    const files = filesList.map((path) => {
      const abs = join(WORKSPACE, path);
      if (BINARY_EXT_RE.test(path)) {
        return { path, encoding: "base64", content: readFileSync(abs).toString("base64") };
      }
      return { path, encoding: "utf-8", content: readFileSync(abs, "utf8") };
    });
    const rev = await git(["rev-parse", "HEAD"]);
    return c.json({ commitHash: rev.exitCode === 0 ? rev.stdout.trim() : "", files });
  });

  return app;
}

if (import.meta.main) {
  if (process.env.ENSURE_VM_DNS === "1") {
    try {
      const resolvPath = "/etc/resolv.conf";
      const current = existsSync(resolvPath) ? readFileSync(resolvPath, "utf8") : "";
      if (!/\bnameserver\b/.test(current)) {
        writeFileSync(resolvPath, "nameserver 1.1.1.1\nnameserver 8.8.8.8\n", "utf8");
      }
    } catch {
      // Best-effort DNS init inside Firecracker guest rootfs
    }
  }
  const token = readGuestToken();
  if (!token) {
    console.error("[guest-agent] No na_token on the kernel command line and no GUEST_AGENT_TOKEN: refusing all requests except /health.");
  }
  const app = createGuestApp({ token });
  Bun.serve({
    port: Number(process.env.GUEST_AGENT_PORT ?? 9090),
    hostname: "0.0.0.0",
    // Builds and installs run for minutes; the exec timeout bounds them, not the socket.
    idleTimeout: 0,
    fetch: app.fetch,
  });
}
