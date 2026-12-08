import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LocalSandboxProvider, type SandboxInstance } from "../infra/sandbox";
import {
  captureSandboxSnapshot,
  isSnapshotPathAllowed,
  loadSnapshotFiles,
  restoreSnapshotToSandbox,
} from "../infra/snapshots";

const SCRATCH = "/private/tmp/claude-501/s/302536379020/scratchpad/infra";

describe("snapshot path filter", () => {
  test("keeps .gitignore, .github and .env.example; drops .git and env files", () => {
    expect(isSnapshotPathAllowed(".gitignore")).toBe(true);
    expect(isSnapshotPathAllowed(".github/workflows/ci.yml")).toBe(true);
    expect(isSnapshotPathAllowed(".gitattributes")).toBe(true);
    expect(isSnapshotPathAllowed(".env.example")).toBe(true);
    expect(isSnapshotPathAllowed("src/app/page.tsx")).toBe(true);
    expect(isSnapshotPathAllowed(".git")).toBe(false);
    expect(isSnapshotPathAllowed(".git/config")).toBe(false);
    expect(isSnapshotPathAllowed("vendor/lib/.git/HEAD")).toBe(false);
    expect(isSnapshotPathAllowed(".env")).toBe(false);
    expect(isSnapshotPathAllowed(".env.local")).toBe(false);
    expect(isSnapshotPathAllowed("apps/x/.env.production")).toBe(false);
  });
});

interface WriteCall {
  path: string;
  kind: "text" | "buffer";
  allowProtected?: boolean;
}

function fakeSandbox(opts: {
  files: Record<string, string>;
  withBatchRead: boolean;
  protectedPaths?: string[];
}): { sandbox: SandboxInstance; writes: WriteCall[]; reads: string[]; batchReads: string[][]; deletes: string[] } {
  const writes: WriteCall[] = [];
  const reads: string[] = [];
  const batchReads: string[][] = [];
  const deletes: string[] = [];
  const files = new Map(Object.entries(opts.files));
  const protectedSet = new Set(opts.protectedPaths ?? ["AGENTS.md", "package.json"]);
  const guard = (path: string, allowProtected?: boolean) => {
    if (!allowProtected && protectedSet.has(path)) {
      throw new Error(`Guardrail: "${path}" is a protected file`);
    }
  };
  const sandbox = {
    id: "fake",
    provider: "local",
    workDir: "/fake",
    lastActivityAt: Date.now(),
    touch() {},
    async listFiles() {
      return Array.from(files.keys());
    },
    async readFile(path: string) {
      reads.push(path);
      const v = files.get(path);
      if (v === undefined) throw new Error("missing");
      return v;
    },
    async readFileBuffer(path: string) {
      reads.push(path);
      return Buffer.from(files.get(path) ?? "", "utf8");
    },
    async writeFile(path: string, content: string, o?: { allowProtected?: boolean }) {
      guard(path, o?.allowProtected);
      writes.push({ path, kind: "text", allowProtected: o?.allowProtected });
      files.set(path, content);
    },
    async writeFileBuffer(path: string, data: Buffer, o?: { allowProtected?: boolean }) {
      guard(path, o?.allowProtected);
      writes.push({ path, kind: "buffer", allowProtected: o?.allowProtected });
      files.set(path, data.toString("utf8"));
    },
    async deleteFile(path: string) {
      deletes.push(path);
      files.delete(path);
    },
    async gitCheckpoint() {
      return "abc1234";
    },
    async gitCheckpoints() {
      return [];
    },
    async gitDiff() {
      return { fromHash: "", toHash: "", files: [], rawPatch: "" };
    },
  } as unknown as SandboxInstance;
  if (opts.withBatchRead) {
    (sandbox as unknown as { readFiles: (p: string[]) => Promise<unknown> }).readFiles = async (
      paths: string[],
    ) => {
      batchReads.push(paths);
      return paths.map((p) => ({ path: p, content: files.get(p) ?? null }));
    };
  }
  return { sandbox, writes, reads, batchReads, deletes };
}

describe("snapshot capture and restore (fake sandbox, no DB)", () => {
  const prevDb = process.env.DATABASE_URL;
  beforeAll(() => {
    delete process.env.DATABASE_URL;
  });
  afterAll(() => {
    if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
  });

  test("capture uses one batch read and keeps .gitignore; restore passes allowProtected", async () => {
    const src = fakeSandbox({
      withBatchRead: true,
      files: {
        "AGENTS.md": "# rules",
        "package.json": "{}",
        ".gitignore": "node_modules\n",
        ".env.local": "SECRET=1",
        ".env.example": "SECRET=",
        ".git/config": "[core]",
        "src/app/page.tsx": "export default function P() { return null; }",
        "public/logo.png": "PNGDATA",
      },
    });
    const runId = `run-snap-fake-${Date.now()}`;
    const meta = await captureSandboxSnapshot(runId, src.sandbox, "abc1234");
    expect(src.batchReads.length).toBe(1);
    expect(src.batchReads[0]).not.toContain("public/logo.png");
    // only the binary file was read one by one
    expect(src.reads).toEqual(["public/logo.png"]);
    expect(meta.manifest).toContain(".gitignore");
    expect(meta.manifest).toContain(".env.example");
    expect(meta.manifest).not.toContain(".env.local");
    expect(meta.manifest).not.toContain(".git/config");

    const dst = fakeSandbox({
      withBatchRead: false,
      files: { "AGENTS.md": "old", "package.json": "old", "src/app/stale.tsx": "x", "README.md": "keep" },
    });
    expect(await restoreSnapshotToSandbox(runId, dst.sandbox)).toBe(true);
    expect(dst.writes.length).toBe(meta.fileCount);
    expect(dst.writes.every((w) => w.allowProtected === true)).toBe(true);
    expect(dst.writes.find((w) => w.path === "public/logo.png")?.kind).toBe("buffer");
    expect(dst.deletes).toEqual(["src/app/stale.tsx"]);
  });

  test("capture falls back to per-file readFile when readFiles is missing", async () => {
    const src = fakeSandbox({
      withBatchRead: false,
      files: { ".gitignore": "x", "src/a.ts": "a" },
    });
    const runId = `run-snap-fallback-${Date.now()}`;
    const meta = await captureSandboxSnapshot(runId, src.sandbox);
    expect(src.reads.sort()).toEqual([".gitignore", "src/a.ts"]);
    expect(meta.fileCount).toBe(2);
    const files = await loadSnapshotFiles(runId);
    expect(files?.map((f) => f.path).sort()).toEqual([".gitignore", "src/a.ts"]);
  });
});

describe("snapshot round trip through LocalSandboxProvider (tiny template)", () => {
  const root = join(SCRATCH, `snap-roundtrip-${Date.now()}`);
  const templateDir = join(root, "template");
  const sandboxesRoot = join(root, "sandboxes");
  const prevDb = process.env.DATABASE_URL;

  beforeAll(async () => {
    delete process.env.DATABASE_URL;
    await mkdir(join(templateDir, "src/app"), { recursive: true });
    await mkdir(join(templateDir, "public"), { recursive: true });
    await writeFile(join(templateDir, "AGENTS.md"), "# template rules\n");
    await writeFile(join(templateDir, "package.json"), '{ "name": "tiny" }\n');
    await writeFile(join(templateDir, ".gitignore"), "node_modules\n.env*\n!.env.example\n");
    await writeFile(join(templateDir, "src/app/page.tsx"), "export default function Page() { return null; }\n");
    await writeFile(join(templateDir, "src/app/template-only.tsx"), "export const x = 1;\n");
  });
  afterAll(async () => {
    if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  test("protected files, binaries and deletions survive capture + restore", async () => {
    const provider = new LocalSandboxProvider({ templateDir, sandboxesRoot });
    const runId = `run-snap-local-${Date.now()}`;
    const a = await provider.boot(`${runId}-a`, { SECRET_TOKEN: "do-not-snapshot" });
    let b: SandboxInstance | undefined;
    try {
      await a.writeFile("AGENTS.md", "# customised rules\n", { allowProtected: true });
      await a.writeFile("package.json", '{ "name": "tiny", "version": "2.0.0" }\n', { allowProtected: true });
      await a.writeFile("src/app/page.tsx", "export default function Page() { return <main>v2</main>; }\n");
      await a.writeFile("src/lib/new.ts", "export const added = true;\n");
      await a.deleteFile("src/app/template-only.tsx");
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10]);
      await a.writeFileBuffer("public/logo.png", png);
      await a.gitCheckpoint("chk-edit");

      const meta = await captureSandboxSnapshot(runId, a);
      expect(meta.manifest).toContain(".gitignore");
      expect(meta.manifest.some((p) => p.startsWith(".env.local"))).toBe(false);

      b = await provider.boot(`${runId}-b`);
      // Before the fix this threw: "AGENTS.md" is a protected file
      expect(await restoreSnapshotToSandbox(runId, b)).toBe(true);

      expect(await b.readFile("AGENTS.md")).toBe("# customised rules\n");
      expect(await b.readFile("package.json")).toContain("2.0.0");
      expect(await b.readFile("src/app/page.tsx")).toContain("v2");
      expect(await b.readFile("src/lib/new.ts")).toContain("added");
      expect(await b.readFile(".gitignore")).toContain("node_modules");
      expect(Buffer.compare(await b.readFileBuffer("public/logo.png"), png)).toBe(0);
      const listed = await b.listFiles();
      expect(listed).not.toContain("src/app/template-only.tsx");
      const env = await b.execArgv(["test", "-f", ".env.local"]);
      expect(env.exitCode).not.toBe(0);
      const checkpoints = await b.gitCheckpoints();
      expect(checkpoints.some((c) => c.message.includes("chk-rehydrate"))).toBe(true);
    } finally {
      await a.destroy().catch(() => {});
      await b?.destroy().catch(() => {});
    }
  }, 60_000);
});
