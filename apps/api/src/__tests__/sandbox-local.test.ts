import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CappedOutput,
  createSandboxProvider,
  isHiddenSandboxPath,
  LocalSandboxProvider,
  type SandboxInstance,
} from "../infra/sandbox";

const scratchBase = process.env.SANDBOX_TEST_SCRATCH ?? join(tmpdir(), "next-amber-sandbox-tests");
const root = join(scratchBase, `local-${process.pid}-${Date.now()}`);
const templateDir = join(root, "template");
const sandboxesRoot = join(root, "sandboxes");

function put(rel: string, content: string | Buffer): void {
  const abs = join(templateDir, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
}

let provider: LocalSandboxProvider;
let sandbox: SandboxInstance;

beforeAll(async () => {
  put("package.json", `{"name":"tiny","private":true}\n`);
  put("package-lock.json", `{"lockfileVersion":3}\n`);
  put("AGENTS.md", "# rules\n");
  put(".gitignore", "node_modules\n.next\n");
  put(".env.example", "FOO=\n");
  put("docs/guide.md", "# guide\n");
  put("src/app/page.tsx", "export default function Page() { return null; }\n");
  put("src/generated/prisma/index.ts", "export const generated = true;\n");
  put("tsconfig.tsbuildinfo", "{}\n");
  put("next-env.d.ts", "/// <reference types=\"next\" />\n");
  put("public/logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]));
  put("data.bin", Buffer.from([0x61, 0x00, 0x62]));
  put("node_modules/tiny-dep/index.js", "module.exports = 1;\n");

  provider = new LocalSandboxProvider({ templateDir, sandboxesRoot });
  sandbox = await provider.boot("run-sandbox-local-test", { FOO: "bar" });
}, 30_000);

afterAll(async () => {
  await sandbox?.destroy().catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

describe("LocalSandboxInstance.execArgv", () => {
  test("timeout kills the whole process group (TL4)", async () => {
    const res = await sandbox.execArgv(["sh", "-c", "sleep 6 & wait"], { timeoutMs: 1_000 });
    expect(res.timedOut).toBe(true);
    expect(res.durationMs).toBeLessThan(3_000);
  });

  test("abort kills the whole process group", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const started = Date.now();
    const res = await sandbox.execArgv(["sh", "-c", "sleep 6 & wait"], { signal: ac.signal });
    expect(res.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test("a background child holding the pipes does not hang the call", async () => {
    const started = Date.now();
    const res = await sandbox.execArgv(["sh", "-c", "sleep 6 &"]);
    expect(res.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(4_500);
  });

  test("output is capped at about 256 KB with head and tail kept (TL8)", async () => {
    const res = await sandbox.execArgv([
      "sh",
      "-c",
      "printf START; head -c 600000 /dev/zero | tr '\\0' a; printf END",
    ]);
    expect(res.exitCode).toBe(0);
    expect(res.truncated).toBe(true);
    expect(res.stdout.length).toBeLessThan(270_000);
    expect(res.stdout.startsWith("START")).toBe(true);
    expect(res.stdout.endsWith("END")).toBe(true);
    expect(res.stdout).toContain("[output truncated:");
  });

  test("small output is not marked truncated", async () => {
    const res = await sandbox.execArgv(["sh", "-c", "echo hi"]);
    expect(res.stdout).toBe("hi\n");
    expect(res.truncated).toBeUndefined();
  });

  test("host NODE_ENV is not forwarded, .env.local is (T1)", async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const nodeEnv = await sandbox.execArgv(["printenv", "NODE_ENV"]);
      expect(nodeEnv.stdout.trim()).toBe("");
      expect(nodeEnv.exitCode).not.toBe(0);
    } finally {
      process.env.NODE_ENV = prev;
    }
    const foo = await sandbox.execArgv(["printenv", "FOO"]);
    expect(foo.stdout.trim()).toBe("bar");
  });

  test("the shell form exec() is gone (TL9)", () => {
    expect((sandbox as unknown as { exec?: unknown }).exec).toBeUndefined();
  });
});

describe("CappedOutput", () => {
  test("keeps everything below the cap", () => {
    const out = new CappedOutput();
    out.push("a".repeat(1000));
    expect(out.truncated).toBe(false);
    expect(out.toString()).toBe("a".repeat(1000));
  });
});

describe("LocalSandboxInstance files", () => {
  test("protected files need allowProtected; traversal, .git and .env stay blocked (H1)", async () => {
    await expect(sandbox.writeFile("package.json", "{}\n")).rejects.toThrow(/protected/i);
    await sandbox.writeFile("package.json", `{"name":"restored"}\n`, { allowProtected: true });
    expect(await sandbox.readFile("package.json")).toContain("restored");

    await sandbox.writeFileBuffer("AGENTS.md", Buffer.from("# restored\n"), { allowProtected: true });
    expect(await sandbox.readFile("AGENTS.md")).toBe("# restored\n");

    await expect(
      sandbox.writeFile(".env.local", "X=1\n", { allowProtected: true }),
    ).rejects.toThrow();
    await expect(sandbox.writeFile("../escape.txt", "x", { allowProtected: true })).rejects.toThrow();
    await expect(sandbox.writeFile(".git/config", "x", { allowProtected: true })).rejects.toThrow();

    await sandbox.writeFile("src/lib/util.ts", "export const x = 1;\n");
    expect(await sandbox.readFile("src/lib/util.ts")).toBe("export const x = 1;\n");
  });

  test("readFiles returns null for missing, blocked and binary files, in order (EF8)", async () => {
    const paths = [
      "src/app/page.tsx",
      "does-not-exist.ts",
      ".env.local",
      "../outside.txt",
      "public/logo.png",
      "data.bin",
      ".git/config",
      "docs/guide.md",
    ];
    const res = await sandbox.readFiles(paths);
    expect(res.map((r) => r.path)).toEqual(paths);
    expect(res[0]!.content).toContain("export default function Page");
    expect(res.slice(1, 7).every((r) => r.content === null)).toBe(true);
    expect(res[7]!.content).toBe("# guide\n");
  });

  test("listFiles applies the Contract 1 hide rules (C5)", async () => {
    const files = await sandbox.listFiles();
    for (const expected of [
      ".gitignore",
      ".env.example",
      "package.json",
      "package-lock.json",
      "docs/guide.md",
      "src/app/page.tsx",
    ]) {
      expect(files).toContain(expected);
    }
    for (const hidden of [
      "src/generated/prisma/index.ts",
      "tsconfig.tsbuildinfo",
      "next-env.d.ts",
      ".env.local",
      "node_modules/tiny-dep/index.js",
    ]) {
      expect(files).not.toContain(hidden);
    }
    expect(files.some((f) => f.startsWith(".git/"))).toBe(false);

    expect(await sandbox.listFiles("src/generated")).toEqual([]);
    expect(await sandbox.listFiles("src/generated/prisma")).toEqual([]);
    expect(await sandbox.listFiles("node_modules")).toEqual([]);
    const src = await sandbox.listFiles("src");
    expect(src).toContain("src/app/page.tsx");
    expect(src.some((f) => f.startsWith("src/generated"))).toBe(false);
  });

  test("isHiddenSandboxPath", () => {
    expect(isHiddenSandboxPath("src/generated/prisma/client.ts")).toBe(true);
    expect(isHiddenSandboxPath("./tsconfig.tsbuildinfo")).toBe(true);
    expect(isHiddenSandboxPath(".env.production")).toBe(true);
    expect(isHiddenSandboxPath(".env.example")).toBe(false);
    expect(isHiddenSandboxPath("src/generatedThing.ts")).toBe(false);
    expect(isHiddenSandboxPath(".gitignore")).toBe(false);
  });

  test("grep reads files asynchronously and skips binary files", async () => {
    const matches = await sandbox.grep("export default function page");
    expect(matches.map((m) => m.file)).toContain("src/app/page.tsx");
  });
});

describe("LocalSandboxInstance git", () => {
  test("gitCheckpoint returns a new hash, and throws when git add fails (TL8)", async () => {
    await sandbox.writeFile("src/app/new.ts", "export const n = 1;\n");
    const hash = await sandbox.gitCheckpoint("chk-test");
    expect(hash).toMatch(/^[a-f0-9]{40}$/);

    const lock = join(sandbox.workDir, ".git", "index.lock");
    writeFileSync(lock, "");
    try {
      await sandbox.writeFile("src/app/other.ts", "export const o = 1;\n");
      await expect(sandbox.gitCheckpoint("chk-broken")).rejects.toThrow(/gitCheckpoint failed/);
    } finally {
      rmSync(lock, { force: true });
    }
    const after = await sandbox.gitCheckpoint("chk-after");
    expect(after).not.toBe(hash);
  });
});

describe("LocalSandboxProvider lifecycle", () => {
  test("isAlive follows the work dir (H9)", async () => {
    const extra = await provider.boot("run-sandbox-alive-test");
    expect(await provider.isAlive(extra)).toBe(true);
    expect(provider.rehydrate("run-sandbox-alive-test", extra.workDir)).not.toBeNull();
    await extra.destroy();
    expect(await provider.isAlive(extra)).toBe(false);
    expect(provider.rehydrate("run-sandbox-alive-test", extra.workDir)).toBeNull();
  }, 30_000);
});

describe("createSandboxProvider production guard (S3)", () => {
  const keys = ["SANDBOX_PROVIDER", "NODE_ENV", "ALLOW_LOCAL_SANDBOX_IN_PRODUCTION"] as const;
  function withEnv(env: Partial<Record<(typeof keys)[number], string>>, fn: () => void): void {
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) {
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    }
    try {
      fn();
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  }

  test("refuses local in production", () => {
    withEnv({ NODE_ENV: "production" }, () => {
      expect(() => createSandboxProvider()).toThrow(/ALLOW_LOCAL_SANDBOX_IN_PRODUCTION/);
    });
    withEnv({ NODE_ENV: "production", SANDBOX_PROVIDER: "local" }, () => {
      expect(() => createSandboxProvider()).toThrow(/Refusing to start/);
    });
  });

  test("allows local in production with the explicit flag, and outside production", () => {
    withEnv({ NODE_ENV: "production", ALLOW_LOCAL_SANDBOX_IN_PRODUCTION: "1" }, () => {
      expect(createSandboxProvider().name).toBe("local");
    });
    withEnv({ NODE_ENV: "development" }, () => {
      expect(createSandboxProvider().name).toBe("local");
    });
  });

  test("firecracker is allowed in production", () => {
    withEnv({ NODE_ENV: "production", SANDBOX_PROVIDER: "firecracker" }, () => {
      expect(createSandboxProvider().name).toBe("firecracker");
    });
  });
});
