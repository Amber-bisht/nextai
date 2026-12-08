import { afterEach, describe, expect, test } from "bun:test";
import { FirecrackerSandboxProvider, type SandboxInstance } from "../infra/sandbox";

type Handler = (path: string, method: string, body: unknown) => Response | Promise<Response>;

const originalFetch = globalThis.fetch;
let calls: Array<{ path: string; method: string; body: unknown; auth: string | null }> = [];

function stubFetch(handler: Handler): void {
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const headers = new Headers(init?.headers);
    calls.push({ path: url.pathname, method, body, auth: headers.get("authorization") });
    return handler(url.pathname, method, body);
  }) as typeof fetch;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function makeInstance(): { provider: FirecrackerSandboxProvider; vm: SandboxInstance } {
  const provider = new FirecrackerSandboxProvider("http://vps.test", "s3cret", 2048);
  const vm = provider.rehydrate("run-abc", "fc:vm-1");
  if (!vm) throw new Error("rehydrate returned null");
  return { provider, vm };
}

const FILES: Record<string, string> = {
  "src/app/page.tsx": "export default function Page() { return null; }\n",
  "package.json": "{}\n",
  "weird.dat": "a\u0000b",
};

describe("FirecrackerSandboxInstance.readFiles (EF8)", () => {
  test("uses read-many and keeps input order; blocked paths never leave the API", async () => {
    stubFetch((path, _method, body) => {
      if (path === "/vms/vm-1/files/read-many") {
        const paths = (body as { paths: string[] }).paths;
        return json({ files: paths.map((p) => ({ path: p, content: FILES[p] ?? null })) });
      }
      return json({ error: "unexpected" }, 500);
    });
    const { vm } = makeInstance();
    const res = await vm.readFiles([
      "package.json",
      ".env.local",
      "missing.ts",
      "../etc/passwd",
      "public/logo.png",
      "src/app/page.tsx",
    ]);
    expect(res.map((r) => r.content)).toEqual([
      "{}\n",
      null,
      null,
      null,
      null,
      FILES["src/app/page.tsx"]!,
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.auth).toBe("Bearer s3cret");
    expect((calls[0]!.body as { paths: string[] }).paths).toEqual([
      "package.json",
      "missing.ts",
      "src/app/page.tsx",
    ]);
  });

  test("falls back to per-file reads when the agent has no read-many route (404/405)", async () => {
    for (const status of [404, 405]) {
      stubFetch((path, _method, body) => {
        if (path === "/vms/vm-1/files/read-many") return new Response("Not Found", { status });
        if (path === "/vms/vm-1/files/read") {
          const p = (body as { path: string }).path;
          const content = FILES[p];
          return content === undefined ? json({ error: "ENOENT" }, 500) : json({ content });
        }
        return json({ error: "unexpected" }, 500);
      });
      const { vm } = makeInstance();
      const res = await vm.readFiles(["src/app/page.tsx", "missing.ts", "weird.dat", ".env"]);
      expect(res.map((r) => r.content)).toEqual([FILES["src/app/page.tsx"]!, null, null, null]);
      expect(calls.filter((c) => c.path.endsWith("/read-many"))).toHaveLength(1);

      // The unsupported route is remembered for this instance.
      await vm.readFiles(["package.json"]);
      expect(calls.filter((c) => c.path.endsWith("/read-many"))).toHaveLength(1);
    }
  });

  test("a missing VM is an error, not a list of nulls", async () => {
    stubFetch(() => json({ error: "VM not found" }, 404));
    const { vm } = makeInstance();
    await expect(vm.readFiles(["package.json"])).rejects.toThrow(/VM not found/);
  });
});

describe("FirecrackerSandboxProvider.isAlive (H9)", () => {
  test("200 is alive; 404 and network errors are not", async () => {
    const { provider, vm } = makeInstance();

    stubFetch((path, method) =>
      path === "/vms/vm-1" && method === "GET"
        ? json({ vmId: "vm-1", runId: "run-abc", alive: true })
        : json({ error: "unexpected" }, 500),
    );
    expect(await provider.isAlive(vm)).toBe(true);

    stubFetch(() => json({ error: "VM not found" }, 404));
    expect(await provider.isAlive(vm)).toBe(false);

    stubFetch(() => {
      throw new Error("connect ECONNREFUSED");
    });
    expect(await provider.isAlive(vm)).toBe(false);
  });
});

describe("FirecrackerSandboxInstance writes (H1) and exec (TL9)", () => {
  test("protected files need allowProtected; .env and traversal never reach the VPS", async () => {
    stubFetch(() => json({ ok: true }));
    const { vm } = makeInstance();

    await expect(vm.writeFile("package.json", "{}")).rejects.toThrow(/protected/i);
    expect(calls).toHaveLength(0);

    await vm.writeFile("package.json", "{}", { allowProtected: true });
    await vm.writeFileBuffer("AGENTS.md", Buffer.from("# a"), { allowProtected: true });
    expect(calls.map((c) => c.path)).toEqual(["/vms/vm-1/files/write", "/vms/vm-1/files/write"]);

    await expect(vm.writeFile(".env.local", "X=1", { allowProtected: true })).rejects.toThrow();
    await expect(vm.writeFile("../x.ts", "x", { allowProtected: true })).rejects.toThrow();
    expect(calls).toHaveLength(2);
  });

  test("execArgv sends argv only and passes truncated through", async () => {
    stubFetch(() =>
      json({ exitCode: 0, stdout: "x", stderr: "", durationMs: 1, timedOut: false, truncated: true }),
    );
    const { vm } = makeInstance();
    const res = await vm.execArgv(["npm", "run", "build"], { timeoutMs: 1_000 });
    expect(res.truncated).toBe(true);
    expect(calls[0]!.body).toEqual({ argv: ["npm", "run", "build"], timeoutMs: 1_000 });
    expect((vm as unknown as { exec?: unknown }).exec).toBeUndefined();
  });

  test("writeEnvFiles asks the agent to merge (E3)", async () => {
    stubFetch(() => json({ ok: true }));
    const { vm } = makeInstance();
    await vm.writeEnvFiles({ FOO: "bar" });
    expect(calls[0]!.path).toBe("/vms/vm-1/env");
    expect(calls[0]!.body).toEqual({ envVars: { FOO: "bar" }, replace: false });
  });

  test("listFiles filters generated files an older agent still returns (C5)", async () => {
    stubFetch(() =>
      json({ files: ["src/app/page.tsx", "src/generated/prisma/index.ts", "tsconfig.tsbuildinfo"] }),
    );
    const { vm } = makeInstance();
    expect(await vm.listFiles()).toEqual(["src/app/page.tsx"]);
  });

  test("gitCheckpoint throws when the agent returns no hash", async () => {
    stubFetch(() => json({ hash: "" }));
    const { vm } = makeInstance();
    await expect(vm.gitCheckpoint("chk")).rejects.toThrow(/gitCheckpoint failed/);
  });
});
