import { Hono } from "hono";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/**
 * Lightweight agent running INSIDE each Firecracker microVM at :9090.
 * Executes bounded workspace operations inside /workspace.
 */
const WORKSPACE = process.env.GUEST_WORKSPACE ?? "/workspace";
const BINARY_EXT_RE = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|eot|pdf|zip|mp4|mp3)$/i;
const ENV_FILE_RE = /^\.env(?:\.(?!example$)[\w.-]+)?$/i;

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

let previewProc: ReturnType<typeof Bun.spawn> | null = null;

function safePath(relPath: string, allowEnv = false): string {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\0")) {
    throw new Error(`Invalid path: ${relPath}`);
  }
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (norm === ".git" || norm.startsWith(".git/")) {
    throw new Error("Cannot access .git");
  }
  const base = norm.split("/").pop() ?? norm;
  if (!allowEnv && (ENV_FILE_RE.test(norm) || ENV_FILE_RE.test(base))) {
    throw new Error(`Blocked env file: ${norm}`);
  }
  const root = resolve(WORKSPACE);
  const abs = resolve(root, norm);
  const rel = relative(root, abs).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..")) {
    throw new Error(`Path traversal blocked: ${relPath}`);
  }
  return abs;
}

function walkFiles(root: string, dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".next" ||
      entry.name === ".git" ||
      (entry.name.startsWith(".env") && entry.name !== ".env.example")
    ) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(root, full, out);
    else out.push(full.slice(root.length + 1).replace(/\\/g, "/"));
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

const app = new Hono();

app.get("/health", (c) => c.json({ ok: true }));

app.post("/exec", async (c) => {
  const body = (await c.req.json()) as {
    argv?: string[];
    cmd?: string;
    timeoutMs?: number;
    env?: Record<string, string>;
  };
  const timeoutMs = body.timeoutMs ?? 60_000;
  const cmdArgv = body.argv?.length ? body.argv : ["/bin/sh", "-c", body.cmd ?? "true"];
  const start = Date.now();
  const proc = Bun.spawn(cmdArgv, {
    cwd: WORKSPACE,
    ...(body.env ? { env: { ...process.env, ...body.env } } : {}),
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
  return c.json({ exitCode, stdout, stderr, durationMs: Date.now() - start, timedOut });
});

app.post("/files/read", async (c) => {
  const { path, base64 } = (await c.req.json()) as { path: string; base64?: boolean };
  const abs = safePath(path);
  if (base64) {
    return c.json({ base64: readFileSync(abs).toString("base64") });
  }
  return c.json({ content: readFileSync(abs, "utf8") });
});

app.post("/files/write", async (c) => {
  const { path, content, base64 } = (await c.req.json()) as {
    path: string;
    content?: string;
    base64?: string;
  };
  const abs = safePath(path);
  mkdirSync(dirname(abs), { recursive: true });
  if (base64) writeFileSync(abs, Buffer.from(base64, "base64"));
  else writeFileSync(abs, content ?? "", "utf8");
  return c.json({ ok: true });
});

app.post("/files/delete", async (c) => {
  const { path } = (await c.req.json()) as { path: string };
  const abs = safePath(path);
  rmSync(abs, { force: true });
  return c.json({ ok: true });
});

app.post("/files/list", async (c) => {
  const { relDir } = (await c.req.json()) as { relDir?: string };
  const base = !relDir || relDir === "." ? WORKSPACE : safePath(relDir);
  const out: string[] = [];
  walkFiles(WORKSPACE, base, out);
  return c.json({ files: out.sort() });
});

app.post("/files/grep", async (c) => {
  const { pattern, relDir } = (await c.req.json()) as { pattern: string; relDir?: string };
  const base = !relDir || relDir === "." ? WORKSPACE : safePath(relDir);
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
  const { filter } = (await c.req.json()) as { filter?: string };
  const docs: string[] = [];
  walkDocs(WORKSPACE, join(WORKSPACE, "docs"), docs);
  walkDocs(WORKSPACE, join(WORKSPACE, "node_modules/next/dist/docs"), docs);
  const q = (filter ?? "").trim().toLowerCase();
  const filtered = q ? docs.filter((d) => d.toLowerCase().includes(q)) : docs;
  return c.json({ docs: filtered.sort().slice(0, 120) });
});

app.post("/env", async (c) => {
  const { envVars } = (await c.req.json()) as { envVars: Record<string, string> };
  const localContent = Object.entries(envVars)
    .map(([k, v]) => `${k}=${/[\s#"']/.test(v) ? JSON.stringify(v) : v}`)
    .join("\n");
  writeFileSync(join(WORKSPACE, ".env.local"), localContent ? `${localContent}\n` : "", "utf8");
  const exampleContent = Object.keys(envVars).map((k) => `${k}=`).join("\n");
  writeFileSync(join(WORKSPACE, ".env.example"), exampleContent ? `${exampleContent}\n` : "", "utf8");
  return c.json({ ok: true });
});

const SAFE_HASH_RE = /^[a-f0-9]{4,40}$/i;
const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

app.post("/git/checkpoint", async (c) => {
  const { message } = (await c.req.json()) as { message: string };
  Bun.spawnSync(["git", "add", "-A"], { cwd: WORKSPACE });
  Bun.spawnSync(["git", "commit", "--allow-empty", "-m", message], { cwd: WORKSPACE });
  const rev = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: WORKSPACE });
  return c.json({ hash: rev.stdout.toString().trim() });
});

app.get("/git/checkpoints", (c) => {
  const res = Bun.spawnSync(["git", "log", "--format=%H%x09%h%x09%s%x09%aI", "-n", "40"], {
    cwd: WORKSPACE,
  });
  const checkpoints: Array<{ hash: string; shortHash: string; message: string; timestamp: string }> = [];
  if (res.exitCode === 0) {
    for (const line of res.stdout.toString().split(/\r?\n/)) {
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
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: WORKSPACE }).stdout.toString().trim();
  const toHash = body.toHash && SAFE_HASH_RE.test(body.toHash) ? body.toHash : head || "HEAD";
  let fromHash = body.fromHash && SAFE_GIT_HASH(body.fromHash) ? body.fromHash : "";
  if (!fromHash) {
    const log = Bun.spawnSync(["git", "log", "--format=%H", "-n", "20"], { cwd: WORKSPACE })
      .stdout.toString()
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
  const nameStatus = Bun.spawnSync(["git", "diff", "--name-status", ...args], { cwd: WORKSPACE })
    .stdout.toString();
  const rawPatch = Bun.spawnSync(["git", "diff", "--unified=3", ...args], { cwd: WORKSPACE })
    .stdout.toString()
    .slice(0, 120_000);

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
    if (!path || (path.startsWith(".env") && path !== ".env.example")) continue;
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

function SAFE_GIT_HASH(v: string): boolean {
  return SAFE_HASH_RE.test(v);
}

app.post("/git/rollback", async (c) => {
  const { commitHash } = (await c.req.json()) as { commitHash: string };
  if (!SAFE_HASH_RE.test(commitHash)) {
    return c.json({ error: "Invalid commitHash" }, 400);
  }
  Bun.spawnSync(["git", "reset", "--hard", commitHash], { cwd: WORKSPACE });
  Bun.spawnSync(
    ["git", "clean", "-fd", "--exclude=.env", "--exclude=.env.local", "--exclude=node_modules"],
    { cwd: WORKSPACE },
  );
  return c.json({ ok: true });
});

function drainGuestPipe(stream: ReadableStream<Uint8Array> | null): void {
  if (!stream) return;
  const reader = stream.getReader();
  void (async () => {
    try {
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {
      // Closed on exit
    }
  })();
}

app.post("/server/start", async (c) => {
  const { port } = (await c.req.json()) as { port?: number };
  if (previewProc && previewProc.exitCode === null) {
    return c.json({ ok: true });
  }
  previewProc = null;
  const targetPort = String(port ?? 3000);
  const proc = Bun.spawn(["./node_modules/.bin/next", "start", "-p", targetPort, "-H", "0.0.0.0"], {
    cwd: WORKSPACE,
    stdout: "pipe",
    stderr: "pipe",
  });
  previewProc = proc;
  drainGuestPipe(proc.stdout);
  drainGuestPipe(proc.stderr);

  for (let i = 0; i < 60; i++) {
    if (proc.exitCode !== null) {
      previewProc = null;
      return c.json({ error: `Next.js server exited prematurely (code ${proc.exitCode}).` }, 500);
    }
    const res = await fetch(`http://127.0.0.1:${targetPort}/api/health`).catch(() => null);
    if (res?.ok) return c.json({ ok: true });
    await Bun.sleep(300);
  }
  proc.kill("SIGKILL");
  previewProc = null;
  return c.json({ error: "Next.js server inside Firecracker VM failed to start." }, 500);
});

app.post("/server/stop", async (c) => {
  if (previewProc) {
    const proc = previewProc;
    previewProc = null;
    try {
      proc.kill("SIGTERM");
      await Bun.sleep(200);
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
      }
    } catch {
      // Already exited
    }
  }
  return c.json({ ok: true });
});

app.get("/snapshot", (c) => {
  const filesList: string[] = [];
  walkFiles(WORKSPACE, WORKSPACE, filesList);
  const files = filesList.map((path) => {
    const abs = join(WORKSPACE, path);
    if (BINARY_EXT_RE.test(path)) {
      return { path, encoding: "base64", content: readFileSync(abs).toString("base64") };
    }
    return { path, encoding: "utf-8", content: readFileSync(abs, "utf8") };
  });
  const rev = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: WORKSPACE });
  return c.json({ commitHash: rev.stdout.toString().trim(), files });
});

export default {
  port: Number(process.env.GUEST_AGENT_PORT ?? 9090),
  hostname: "0.0.0.0",
  fetch: app.fetch,
};
