import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGuestApp,
  isHiddenWorkspacePath,
  parseEnvFile,
  readGuestToken,
  runArgv,
  safePath,
} from "../../../sandbox-vps/guest/guest-agent";

const TOKEN = "a".repeat(64);
let workspace = "";
let app: ReturnType<typeof createGuestApp>;

function call(path: string, body?: unknown, token: string | null = TOKEN): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return Promise.resolve(
    app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

beforeAll(() => {
  workspace = mkdtempSync(join(tmpdir(), "vps-guest-"));
  mkdirSync(join(workspace, "src/app"), { recursive: true });
  mkdirSync(join(workspace, "src/generated/prisma"), { recursive: true });
  mkdirSync(join(workspace, "docs"), { recursive: true });
  writeFileSync(join(workspace, "src/app/page.tsx"), "export default function Page() { return null; }\n");
  writeFileSync(join(workspace, "src/generated/prisma/index.ts"), "// generated\n");
  writeFileSync(join(workspace, "tsconfig.tsbuildinfo"), "{}");
  writeFileSync(join(workspace, "next-env.d.ts"), "// next\n");
  writeFileSync(join(workspace, "package.json"), "{}\n");
  writeFileSync(join(workspace, ".gitignore"), "node_modules\n");
  writeFileSync(join(workspace, ".env.local"), "EXISTING_KEY=keep-me\nQUOTED=\"a b\"\n");
  writeFileSync(join(workspace, ".env.example"), "EXISTING_KEY=\n");
  writeFileSync(join(workspace, "docs/guide.md"), "# guide\n");
  writeFileSync(join(workspace, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  app = createGuestApp({ workspace, token: TOKEN });
});

afterAll(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe("guest agent auth (S2)", () => {
  test("/health needs no token", async () => {
    const res = await call("/health", undefined, null);
    expect(res.status).toBe(200);
  });

  test("other routes reject missing and wrong tokens", async () => {
    expect((await call("/files/list", {}, null)).status).toBe(401);
    expect((await call("/files/list", {}, "b".repeat(64))).status).toBe(401);
    expect((await call("/files/list", {}, "short")).status).toBe(401);
    expect((await call("/files/list", {})).status).toBe(200);
  });

  test("fails closed when no token is configured", async () => {
    const open = createGuestApp({ workspace, token: "" });
    const health = await open.request("/health");
    expect(health.status).toBe(200);
    const res = await open.request("/exec", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " },
      body: JSON.stringify({ argv: ["true"] }),
    });
    expect(res.status).toBe(503);
  });

  test("token is read from the kernel command line, env as fallback", () => {
    const dir = mkdtempSync(join(tmpdir(), "vps-cmdline-"));
    try {
      const cmdline = join(dir, "cmdline");
      writeFileSync(cmdline, `console=ttyS0 reboot=k na_token=${"c".repeat(64)} ip=172.22.1.2::172.22.1.1\n`);
      expect(readGuestToken(cmdline, { GUEST_AGENT_TOKEN: "env-token" })).toBe("c".repeat(64));
      expect(readGuestToken(join(dir, "missing"), { GUEST_AGENT_TOKEN: "env-token" })).toBe("env-token");
      expect(readGuestToken(join(dir, "missing"), {})).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("guest safePath (TL1)", () => {
  const root = "/workspace";
  test.each([
    "src/../.git/config",
    ".git/config",
    "src/.GIT/HEAD",
    ".GIT",
    "src/../.env",
    "src/../.env.local",
    ".ENV.LOCAL",
    "src//../.env.production",
    "../etc/passwd",
    "src/../../etc/passwd",
    "/etc/passwd",
    "",
    ".",
    "a\0b",
  ])("rejects %p", (p) => {
    expect(() => safePath(root, p)).toThrow();
  });

  test.each(["src/app/page.tsx", "./src/../package.json", ".env.example", "..foo/bar.ts", ".gitignore"])(
    "accepts %p",
    (p) => {
      expect(safePath(root, p).startsWith(`${root}/`)).toBe(true);
    },
  );

  test("env files allowed only when asked", () => {
    expect(safePath(root, ".env.local", true)).toBe(`${root}/.env.local`);
  });

  test("blocked reads return 400 JSON", async () => {
    const res = await call("/files/read", { path: "src/../.git/config" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/\.git/);
  });
});

describe("guest exec (TL4, TL8, TL9)", () => {
  test("rejects the shell form cmd with 400", async () => {
    const res = await call("/exec", { cmd: "echo hi" });
    expect(res.status).toBe(400);
    const res2 = await call("/exec", { argv: [] });
    expect(res2.status).toBe(400);
  });

  test("runs argv in the workspace", async () => {
    const res = await call("/exec", { argv: ["pwd"] });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { exitCode: number; stdout: string; truncated: boolean };
    expect(out.exitCode).toBe(0);
    expect(out.stdout.trim().endsWith(workspace.split("/").pop()!)).toBe(true);
    expect(out.truncated).toBe(false);
  });

  test("timeout kills the whole process group", async () => {
    const start = Date.now();
    const out = await runArgv(["sh", "-c", "sleep 6 & wait"], { cwd: workspace, timeoutMs: 1000 });
    const elapsed = Date.now() - start;
    expect(out.timedOut).toBe(true);
    expect(elapsed).toBeLessThan(4000);
  });

  test("background children do not keep the call open after the command exits", async () => {
    const start = Date.now();
    const out = await runArgv(["sh", "-c", "sleep 6 & echo done"], { cwd: workspace, timeoutMs: 10_000 });
    expect(out.stdout.trim()).toBe("done");
    expect(Date.now() - start).toBeLessThan(4000);
  });

  test("output is capped with head and tail kept", async () => {
    const out = await runArgv(["sh", "-c", "echo FIRST; head -c 1000000 /dev/zero | tr '\\0' x; echo; echo LAST"], {
      cwd: workspace,
      timeoutMs: 20_000,
    });
    expect(out.truncated).toBe(true);
    expect(out.stdout.length).toBeLessThan(300 * 1024);
    expect(out.stdout.startsWith("FIRST")).toBe(true);
    expect(out.stdout.trim().endsWith("LAST")).toBe(true);
  });

  test("agent token and host NODE_ENV are not passed to commands", async () => {
    const prevToken = process.env.GUEST_AGENT_TOKEN;
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.GUEST_AGENT_TOKEN = "secret-token";
    process.env.NODE_ENV = "production";
    try {
      const out = await runArgv(["sh", "-c", 'echo "[$GUEST_AGENT_TOKEN][$NODE_ENV]"'], { cwd: workspace });
      expect(out.stdout.trim()).toBe("[][]");
    } finally {
      if (prevToken === undefined) delete process.env.GUEST_AGENT_TOKEN;
      else process.env.GUEST_AGENT_TOKEN = prevToken;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
  });
});

describe("guest files (C5, EF8)", () => {
  test("/files/list hides generated and env files, keeps .gitignore and docs", async () => {
    const res = await call("/files/list", {});
    const { files } = (await res.json()) as { files: string[] };
    expect(files).toContain("src/app/page.tsx");
    expect(files).toContain(".gitignore");
    expect(files).toContain(".env.example");
    expect(files).toContain("docs/guide.md");
    expect(files).toContain("package.json");
    expect(files).not.toContain(".env.local");
    expect(files).not.toContain("tsconfig.tsbuildinfo");
    expect(files).not.toContain("next-env.d.ts");
    expect(files.some((f) => f.startsWith("src/generated/"))).toBe(false);
  });

  test("hide rules", () => {
    expect(isHiddenWorkspacePath("node_modules/x/index.js")).toBe(true);
    expect(isHiddenWorkspacePath(".env.production")).toBe(true);
    expect(isHiddenWorkspacePath(".env.example")).toBe(false);
    expect(isHiddenWorkspacePath("src/generated/prisma/client.ts")).toBe(true);
    expect(isHiddenWorkspacePath("package-lock.json")).toBe(false);
  });

  test("/files/read-many keeps order and returns null for missing, blocked and binary", async () => {
    const res = await call("/files/read-many", {
      paths: ["package.json", "missing.ts", ".env.local", "src/../.git/config", "logo.png", "src/app/page.tsx"],
    });
    expect(res.status).toBe(200);
    const { files } = (await res.json()) as { files: Array<{ path: string; content: string | null }> };
    expect(files.map((f) => f.path)).toEqual([
      "package.json",
      "missing.ts",
      ".env.local",
      "src/../.git/config",
      "logo.png",
      "src/app/page.tsx",
    ]);
    expect(files.map((f) => f.content === null)).toEqual([false, true, true, true, true, false]);
    expect(files[0]!.content).toBe("{}\n");
  });

  test("/files/read-many rejects more than 500 paths", async () => {
    const res = await call("/files/read-many", { paths: Array.from({ length: 501 }, (_, i) => `f${i}.ts`) });
    expect(res.status).toBe(400);
  });

  test("/snapshot honours the hide rules", async () => {
    const res = await call("/snapshot");
    const { files } = (await res.json()) as { files: Array<{ path: string }> };
    const paths = files.map((f) => f.path);
    expect(paths).toContain(".gitignore");
    expect(paths).not.toContain(".env.local");
    expect(paths).not.toContain("tsconfig.tsbuildinfo");
  });
});

describe("guest /env (E3)", () => {
  test("merges into .env.local by default", async () => {
    const res = await call("/env", { envVars: { NEW_KEY: "value with space", EXISTING_KEY: "keep-me" } });
    expect(res.status).toBe(200);
    const parsed = parseEnvFile(readFileSync(join(workspace, ".env.local"), "utf8"));
    expect(parsed.get("EXISTING_KEY")).toBe("keep-me");
    expect(parsed.get("QUOTED")).toBe("a b");
    expect(parsed.get("NEW_KEY")).toBe("value with space");
    const example = readFileSync(join(workspace, ".env.example"), "utf8");
    expect(example).toContain("NEW_KEY=");
    expect(example).toContain("EXISTING_KEY=");
  });

  test("replace: true replaces the file", async () => {
    await call("/env", { envVars: { ONLY: "1" }, replace: true });
    expect(readFileSync(join(workspace, ".env.local"), "utf8")).toBe("ONLY=1\n");
  });

  test("rejects invalid keys", async () => {
    const res = await call("/env", { envVars: { "BAD KEY": "x" } });
    expect(res.status).toBe(400);
  });

  test("round-trips quotes, hashes and newlines", async () => {
    const tricky = { A: 'say "hi"', B: "x#y", C: "line1\nline2", D: "plain" };
    await call("/env", { envVars: tricky, replace: true });
    const parsed = parseEnvFile(readFileSync(join(workspace, ".env.local"), "utf8"));
    expect(Object.fromEntries(parsed)).toEqual(tricky);
  });
});

describe("guest git endpoints (TL8)", () => {
  test("checkpoint returns an error instead of a stale hash when git fails", async () => {
    const noRepo = mkdtempSync(join(tmpdir(), "vps-norepo-"));
    try {
      const g = createGuestApp({ workspace: noRepo, token: TOKEN });
      const res = await g.request("/git/checkpoint", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ message: "chk" }),
      });
      expect(res.status).toBe(500);
      expect(((await res.json()) as { error: string }).error).toMatch(/git add failed/);
    } finally {
      rmSync(noRepo, { recursive: true, force: true });
    }
  });

  test("checkpoint returns a 40-char hash on success", async () => {
    const repo = mkdtempSync(join(tmpdir(), "vps-repo-"));
    try {
      await runArgv(["git", "init", "-q"], { cwd: repo });
      await runArgv(["git", "config", "user.email", "t@example.com"], { cwd: repo });
      await runArgv(["git", "config", "user.name", "t"], { cwd: repo });
      writeFileSync(join(repo, "a.txt"), "a\n");
      const g = createGuestApp({ workspace: repo, token: TOKEN });
      const res = await g.request("/git/checkpoint", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ message: "chk" }),
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { hash: string }).hash).toMatch(/^[a-f0-9]{40}$/);
      expect(existsSync(join(repo, ".git"))).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
