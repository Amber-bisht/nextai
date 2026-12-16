import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PRISMA_MARKER_PATH, prismaClientDir, verifySandbox } from "../harness/verifier";
import { makeFakeSandbox } from "./gates-fakes";

const SCHEMA = `generator client {
  provider = "prisma-client"
  output   = "../src/generated/prisma"
}

datasource db {
  provider = "postgresql"
}

model Product {
  id   String @id
  name String
}
`;

const PAGE = `export default function Page() {\n  return <main className="p-4">Hello</main>;\n}\n`;

function baseFiles(extra: Record<string, string> = {}): Record<string, string> {
  return { "src/app/page.tsx": PAGE, ...extra };
}

const bigHtml = (body: string) =>
  `<!DOCTYPE html><html><head><script src="/_next/static/chunks/main.js"></script></head><body>${body}${" ".repeat(10)}${"x".repeat(300)}</body></html>`;

let server: ReturnType<typeof Bun.serve>;
let stops = 0;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/api/health") return Response.json({ ok: true });
      if (path === "/") return new Response(bigHtml("home"), { headers: { "content-type": "text/html" } });
      if (path === "/empty") return new Response("<html></html>");
      if (path === "/redirect") return new Response(null, { status: 307, headers: { location: "/" } });
      if (path === "/dead") return new Response(bigHtml("dead").replace("main.js", "missing.js"));
      if (path === "/_next/static/chunks/main.js") return new Response("//js");
      if (path === "/api/products") return Response.json([]);
      if (path === "/api/broken") return new Response("boom", { status: 500 });
      return new Response("not found", { status: 404 });
    },
  });
});

afterAll(() => {
  server.stop(true);
});

const startServer = async () => ({
  port: server.port!,
  previewUrl: `http://127.0.0.1:${server.port}`,
  stop: async () => {
    stops++;
  },
});

describe("Gate 1 tooling (EF1)", () => {
  test("runs tools from node_modules/.bin, type-checks once, builds with the skip flag", async () => {
    const { sandbox, calls } = makeFakeSandbox({ files: baseFiles(), startServer });
    const res = await verifySandbox(sandbox, ["/"]);
    expect(res.passed).toBe(true);
    const argvs = calls.exec.map((c) => c.argv.join(" "));
    expect(argvs).toEqual([
      "./node_modules/.bin/tsc --noEmit --incremental --tsBuildInfoFile node_modules/.cache/nextai/tsconfig.tsbuildinfo --pretty false",
      "./node_modules/.bin/next build",
    ]);
    expect(calls.exec[1]!.env).toEqual({ NEXTAI_SKIP_BUILD_TYPECHECK: "1" });
  });

  test("falls back to npx when the binary is missing", async () => {
    const { sandbox, calls } = makeFakeSandbox({
      files: baseFiles(),
      startServer,
      exec: (argv) => {
        if (argv[0] === "./node_modules/.bin/tsc") throw new Error("ENOENT: no such file or directory, posix_spawn");
        return {};
      },
    });
    const res = await verifySandbox(sandbox, ["/"], { skipRuntime: true });
    expect(res.passed).toBe(true);
    expect(calls.exec.map((c) => c.argv[0])).toEqual(["./node_modules/.bin/tsc", "npx", "./node_modules/.bin/next"]);
  });

  test("prisma validate/generate run once, then are skipped while the schema hash is unchanged and the client exists", async () => {
    const { sandbox, calls, files } = makeFakeSandbox({
      files: baseFiles({ "prisma/schema.prisma": SCHEMA }),
      exec: (argv) => {
        if (argv.join(" ").endsWith("prisma generate")) {
          files.set("src/generated/prisma/client.ts", "export {}");
        }
        return {};
      },
    });

    const first = await verifySandbox(sandbox, ["/"], { skipRuntime: true });
    expect(first.passed).toBe(true);
    expect(calls.exec.map((c) => c.argv.slice(1).join(" "))).toEqual([
      "validate",
      "generate",
      "--noEmit --incremental --tsBuildInfoFile node_modules/.cache/nextai/tsconfig.tsbuildinfo --pretty false",
      "build",
    ]);
    expect(files.get(PRISMA_MARKER_PATH)).toMatch(/^[0-9a-f]{64}$/);

    calls.exec.length = 0;
    const second = await verifySandbox(sandbox, ["/"], { skipRuntime: true });
    expect(second.passed).toBe(true);
    expect(calls.exec.map((c) => c.argv.slice(1).join(" "))).toEqual([
      "--noEmit --incremental --tsBuildInfoFile node_modules/.cache/nextai/tsconfig.tsbuildinfo --pretty false",
      "build",
    ]);

    // Schema change -> regenerate
    calls.exec.length = 0;
    files.set("prisma/schema.prisma", `${SCHEMA}\nmodel Order {\n  id String @id\n}\n`);
    await verifySandbox(sandbox, ["/"], { skipRuntime: true });
    expect(calls.exec.map((c) => c.argv.slice(1).join(" "))).toContain("generate");

    // Generated client missing -> regenerate even though the marker matches
    calls.exec.length = 0;
    files.delete("src/generated/prisma/client.ts");
    await verifySandbox(sandbox, ["/"], { skipRuntime: true });
    expect(calls.exec.map((c) => c.argv.slice(1).join(" "))).toContain("generate");
  });

  test("marker is not written when generate fails", async () => {
    const { sandbox, files } = makeFakeSandbox({
      files: baseFiles({ "prisma/schema.prisma": SCHEMA }),
      exec: (argv) => (argv.join(" ").endsWith("prisma generate") ? { exitCode: 1, stderr: "gen broke" } : {}),
    });
    const res = await verifySandbox(sandbox, ["/"], { skipRuntime: true });
    expect(res.passed).toBe(false);
    expect(res.failedGate).toBe("GATE_1_STATIC");
    expect(res.logs).toContain("prisma generate failed:");
    expect(res.failures?.[0]?.kind).toBe("prisma");
    expect(files.has(PRISMA_MARKER_PATH)).toBe(false);
  });

  test("prismaClientDir resolves the generator output path", () => {
    expect(prismaClientDir(SCHEMA)).toBe("src/generated/prisma");
    expect(prismaClientDir(`generator client {\n  provider = "prisma-client-js"\n}`)).toBe("node_modules/.prisma/client");
  });

  test("tsc errors are parsed into failures and the build is not run", async () => {
    const tscOut = [
      "src/app/page.tsx(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/lib/a.ts(10,1): error TS2304: Cannot find name 'foo'.",
    ].join("\n");
    const { sandbox, calls } = makeFakeSandbox({
      files: baseFiles(),
      exec: (argv) => (argv.includes("--noEmit") ? { exitCode: 2, stdout: tscOut } : {}),
    });
    const res = await verifySandbox(sandbox, ["/"]);
    expect(res.passed).toBe(false);
    expect(res.failedGate).toBe("GATE_1_STATIC");
    expect(res.infraError).toBeUndefined();
    expect(res.logs).toContain("tsc --noEmit failed:");
    expect(res.failures).toEqual([
      { gate: "GATE_1_STATIC", kind: "tsc", file: "src/app/page.tsx", line: 3, message: "TS2322: Type 'string' is not assignable to type 'number'." },
      { gate: "GATE_1_STATIC", kind: "tsc", file: "src/lib/a.ts", line: 10, message: "TS2304: Cannot find name 'foo'." },
    ]);
    expect(calls.exec).toHaveLength(1);
  });

  test("build failure is reported as next build failed", async () => {
    const { sandbox } = makeFakeSandbox({
      files: baseFiles(),
      exec: (argv) => (argv.includes("build") ? { exitCode: 1, stderr: "Failed to compile." } : {}),
    });
    const res = await verifySandbox(sandbox, ["/"]);
    expect(res.failedGate).toBe("GATE_1_STATIC");
    expect(res.logs).toContain("next build failed:");
    expect(res.failures?.[0]?.kind).toBe("build");
  });
});

describe("infra errors (H7)", () => {
  test("a timed-out build is an infra error, not a code error", async () => {
    const { sandbox } = makeFakeSandbox({
      files: baseFiles(),
      exec: (argv) => (argv.includes("build") ? { exitCode: 137, timedOut: true } : {}),
    });
    const res = await verifySandbox(sandbox, ["/"]);
    expect(res.passed).toBe(false);
    expect(res.failedGate).toBe("GATE_1_STATIC");
    expect(res.infraError).toBe(true);
    expect(res.timedOut).toBe(true);
    expect(res.failures?.[0]?.kind).toBe("timeout");
  });

  test("a sandbox transport error during exec is an infra error", async () => {
    const { sandbox } = makeFakeSandbox({
      files: baseFiles(),
      exec: () => {
        throw new Error("fetch failed: ECONNRESET");
      },
    });
    const res = await verifySandbox(sandbox, ["/"]);
    expect(res.infraError).toBe(true);
    expect(res.timedOut).toBeUndefined();
    expect(res.failedGate).toBe("GATE_1_STATIC");
  });

  test("listFiles failing is an infra error in Gate 0.5", async () => {
    const { sandbox } = makeFakeSandbox({ files: baseFiles() });
    (sandbox as unknown as { listFiles: () => Promise<string[]> }).listFiles = async () => {
      throw new Error("socket hang up");
    };
    const res = await verifySandbox(sandbox, ["/"]);
    expect(res.infraError).toBe(true);
    expect(res.failedGate).toBe("GATE_0_GUARD");
  });

  test("verifyRuntime throwing is an infra error in Gate 2", async () => {
    const { sandbox } = makeFakeSandbox({
      files: baseFiles(),
      verifyRuntime: async () => {
        throw new Error("VPS agent 502");
      },
    });
    const res = await verifySandbox(sandbox, ["/"]);
    expect(res.infraError).toBe(true);
    expect(res.failedGate).toBe("GATE_2_RUNTIME");
  });
});

describe("Gate 0.5 and batch reads", () => {
  test("returns every violation as a failure and reads files in one batch when available", async () => {
    const { sandbox, calls } = makeFakeSandbox({
      batch: true,
      files: baseFiles({
        "app/pricing/page.tsx": PAGE,
        "app/about/page.tsx": PAGE,
      }),
    });
    const res = await verifySandbox(sandbox, ["/"]);
    expect(res.failedGate).toBe("GATE_0_GUARD");
    expect(res.failures!.length).toBe(res.violations!.length);
    expect(res.failures!.length).toBeGreaterThanOrEqual(2);
    expect(res.logs).toContain("[no-root-app-dir]");
    expect(calls.readFiles).toHaveLength(1);
    expect(calls.readFile).toHaveLength(0);
  });
});

describe("Gate 2 (EF2)", () => {
  test("local gate checks every route and API route and collects all failures", async () => {
    stops = 0;
    const { sandbox } = makeFakeSandbox({
      files: baseFiles({
        "src/app/missing/page.tsx": PAGE,
        "src/app/empty/page.tsx": PAGE,
        "src/app/dead/page.tsx": PAGE,
        "src/app/redirect/page.tsx": PAGE,
        "src/app/items/[id]/page.tsx": PAGE,
        "src/app/api/products/route.ts": "export async function GET() { return Response.json([]); }\n",
        "src/app/api/broken/route.ts": "export async function GET() { return Response.json({}); }\n",
        "src/app/api/gone/route.ts": "export async function GET() { return Response.json({}); }\n",
      }),
      startServer,
    });
    const res = await verifySandbox(sandbox, ["/", "/missing", "/empty", "/dead", "/redirect", "/items/[id]"], {
      apiRoutes: ["/api/products", "/api/broken", "/api/gone"],
    });
    expect(res.passed).toBe(false);
    expect(res.failedGate).toBe("GATE_2_RUNTIME");
    expect(res.infraError).toBeUndefined();
    expect(res.failures!.map((f) => f.route)).toEqual(["/missing", "/empty", "/dead", "/api/broken", "/api/gone"]);
    expect(res.logs).toContain("Route /missing returned HTTP 404");
    expect(res.logs).toContain("suspiciously empty HTML");
    expect(res.logs).toContain("scripts-dead detected on /dead");
    expect(res.logs).toContain("API route /api/broken returned HTTP 500");
    expect(res.logs).toContain("API route /api/gone returned HTTP 404");
    expect(stops).toBe(1);
  });

  test("local gate passes and stops the server", async () => {
    stops = 0;
    const { sandbox } = makeFakeSandbox({
      files: baseFiles({
        "src/app/redirect/page.tsx": PAGE,
        "src/app/api/products/route.ts": "export async function GET() { return Response.json([]); }\n",
      }),
      startServer,
    });
    const res = await verifySandbox(sandbox, ["/", "/redirect"], { apiRoutes: ["/api/products"] });
    expect(res.passed).toBe(true);
    expect(res.logs).toContain("2 route(s) verified");
    expect(stops).toBe(1);
  });

  test("skipRuntime runs Gate 0.5 + Gate 1 only", async () => {
    let started = false;
    const { sandbox } = makeFakeSandbox({
      files: baseFiles({ "src/app/missing/page.tsx": PAGE }),
      startServer: async () => {
        started = true;
        return startServer();
      },
    });
    const res = await verifySandbox(sandbox, ["/missing"], { skipRuntime: true });
    expect(res.passed).toBe(true);
    expect(started).toBe(false);
  });

  test("remote gate passes through failures from verifyRuntime", async () => {
    const { sandbox } = makeFakeSandbox({
      files: baseFiles({
        "src/app/a/page.tsx": PAGE,
        "src/app/api/x/route.ts": "export async function GET() { return Response.json({}); }\n",
      }),
      verifyRuntime: async () => ({
        passed: false,
        logs: "Playwright Gate 2 failed on /a: HTTP 404\nAPI route /api/x returned HTTP 500",
        durationMs: 5,
        failures: [
          { route: "/a", kind: "route", detail: "HTTP 404" },
          { route: "/api/x", kind: "api", detail: "HTTP 500" },
        ],
      }),
    });
    const res = await verifySandbox(sandbox, ["/a"], { apiRoutes: ["/api/x"] });
    expect(res.usedPlaywright).toBe(true);
    expect(res.failures).toEqual([
      { gate: "GATE_2_RUNTIME", kind: "route", route: "/a", message: "HTTP 404" },
      { gate: "GATE_2_RUNTIME", kind: "api", route: "/api/x", message: "HTTP 500" },
    ]);
  });

  test("server that fails to start is a code failure, not infra", async () => {
    const { sandbox } = makeFakeSandbox({
      files: baseFiles(),
      startServer: async () => {
        throw new Error("Sandbox server failed to start on port 1234: exited with code 1");
      },
    });
    const res = await verifySandbox(sandbox, ["/"]);
    expect(res.failedGate).toBe("GATE_2_RUNTIME");
    expect(res.infraError).toBeUndefined();
    expect(res.failures?.[0]?.kind).toBe("server");
  });
});
