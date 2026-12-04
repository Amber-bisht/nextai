import type { SandboxInstance } from "../infra/sandbox";
import {
  redactConnectionSecrets,
  scanAntiLegacyAndSecrets,
  type GuardViolation,
  type UiGuardPolicy,
} from "./guardrails";

export interface VerificationResult {
  passed: boolean;
  failedGate?: "GATE_0_GUARD" | "GATE_1_STATIC" | "GATE_2_RUNTIME";
  violations?: GuardViolation[];
  logs: string;
  durationMs: number;
  usedPlaywright?: boolean;
}

const SCRIPT_SRC_RE = /<script[^>]+src=["']([^"']*\/_next\/static\/[^"']+)["']/gi;

/**
 * Runs Gate 0.5 (Anti-Legacy, UI Policy & Secret Guard), Gate 1 (prisma + tsc + next build),
 * and Gate 2 (Single-VPS Playwright when remote Firecracker, or strict HTTP + chunk verification locally).
 */
export async function verifySandbox(
  sandbox: SandboxInstance,
  routes: string[] = ["/"],
  opts: {
    allowDestructiveSql?: boolean;
    apiRoutes?: string[];
    signal?: AbortSignal;
    uiPolicy?: UiGuardPolicy;
  } = {},
): Promise<VerificationResult> {
  const start = Date.now();

  // Gate 0.5: Anti-legacy, layout drift, destructive SQL, client/server secret & UI policy scan
  const allFiles = await sandbox.listFiles();
  const sourcePaths = allFiles.filter(
    (p) =>
      (!p.startsWith("src/generated/") &&
        (p.startsWith("src/") ||
          p.startsWith("pages/") ||
          p.startsWith("app/") ||
          /^(?:components|lib|hooks|utils|types|actions|services|server)\//.test(p) ||
          /^middleware\.(?:ts|js)$/.test(p)) &&
        /\.(ts|tsx|js|jsx|css)$/.test(p)) ||
      (p.startsWith("supabase/") && p.endsWith(".sql")) ||
      (p.startsWith("prisma/") && p.endsWith(".prisma")),
  );

  const loaded = await Promise.all(
    sourcePaths.map(async (path) => ({
      path,
      content: await sandbox.readFile(path),
    })),
  );

  const violations = scanAntiLegacyAndSecrets(loaded, {
    allowDestructiveSql: opts.allowDestructiveSql,
    ...(opts.uiPolicy ?? {}),
  });
  if (violations.length > 0) {
    const summary = violations
      .map((v) => `[${v.rule}] ${v.file}: ${v.message}`)
      .join("\n");
    return {
      passed: false,
      failedGate: "GATE_0_GUARD",
      violations,
      logs: summary,
      durationMs: Date.now() - start,
    };
  }

  // Gate 1: Prisma validate/generate + TypeScript + Next.js production build
  if (allFiles.includes("prisma/schema.prisma")) {
    const prismaValidate = await sandbox.execArgv(["npx", "prisma", "validate"], {
      timeoutMs: 60_000,
      signal: opts.signal,
    });
    if (prismaValidate.exitCode !== 0) {
      return {
        passed: false,
        failedGate: "GATE_1_STATIC",
        logs: redactConnectionSecrets(
          `prisma validate failed:\n${prismaValidate.stdout}\n${prismaValidate.stderr}`,
        ),
        durationMs: Date.now() - start,
      };
    }

    const prismaGen = await sandbox.execArgv(["npx", "prisma", "generate"], {
      timeoutMs: 60_000,
      signal: opts.signal,
    });
    if (prismaGen.exitCode !== 0) {
      return {
        passed: false,
        failedGate: "GATE_1_STATIC",
        logs: redactConnectionSecrets(
          `prisma generate failed:\n${prismaGen.stdout}\n${prismaGen.stderr}`,
        ),
        durationMs: Date.now() - start,
      };
    }
  }

  const tscRes = await sandbox.execArgv(["npx", "tsc", "--noEmit"], {
    timeoutMs: 60_000,
    signal: opts.signal,
  });
  if (tscRes.exitCode !== 0) {
    return {
      passed: false,
      failedGate: "GATE_1_STATIC",
      logs: redactConnectionSecrets(`tsc --noEmit failed:\n${tscRes.stdout}\n${tscRes.stderr}`),
      durationMs: Date.now() - start,
    };
  }

  const buildRes = await sandbox.execArgv(["npm", "run", "build"], {
    timeoutMs: 120_000,
    signal: opts.signal,
  });
  if (buildRes.exitCode !== 0) {
    return {
      passed: false,
      failedGate: "GATE_1_STATIC",
      logs: redactConnectionSecrets(`npm run build failed:\n${buildRes.stdout}\n${buildRes.stderr}`),
      durationMs: Date.now() - start,
    };
  }

  // Gate 2 (Remote VPS Single Pooled Playwright when available)
  if (sandbox.verifyRuntime) {
    const pwRes = await sandbox.verifyRuntime(routes, opts.apiRoutes);
    if (!pwRes.passed) {
      return {
        passed: false,
        failedGate: "GATE_2_RUNTIME",
        logs: redactConnectionSecrets(pwRes.logs),
        durationMs: Date.now() - start,
        usedPlaywright: true,
      };
    }
    return {
      passed: true,
      logs: pwRes.logs,
      durationMs: Date.now() - start,
      usedPlaywright: true,
    };
  }

  // Gate 2 (Local HTTP smoke test + strict 404/chunk checks)
  const server = await sandbox.startServer();
  try {
    const healthRes = await fetch(`${server.previewUrl}/api/health`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!healthRes.ok) {
      return {
        passed: false,
        failedGate: "GATE_2_RUNTIME",
        logs: `/api/health returned HTTP ${healthRes.status}`,
        durationMs: Date.now() - start,
      };
    }

    let verifiedCount = 0;
    for (const rawRoute of routes) {
      const route = rawRoute.startsWith("/") ? rawRoute : `/${rawRoute}`;
      if (route.includes("[")) continue;

      const url = `${server.previewUrl}${route}`;
      const pageRes = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      // Fail on 404/4xx as well as 5xx (allow 3xx redirects e.g. auth guard)
      if (pageRes.status >= 400) {
        return {
          passed: false,
          failedGate: "GATE_2_RUNTIME",
          logs: `Route ${route} returned HTTP ${pageRes.status}`,
          durationMs: Date.now() - start,
        };
      }

      if (pageRes.status >= 300 && pageRes.status < 400) {
        verifiedCount++;
        continue;
      }

      const html = await pageRes.text();
      if (html.trim().length < 200) {
        return {
          passed: false,
          failedGate: "GATE_2_RUNTIME",
          logs: `Route ${route} rendered suspiciously empty HTML (${html.length} chars)`,
          durationMs: Date.now() - start,
        };
      }

      const chunkUrls = Array.from(html.matchAll(SCRIPT_SRC_RE), (m) => m[1]);
      for (const chunkPath of chunkUrls.slice(0, 6)) {
        const chunkRes = await fetch(`${server.previewUrl}${chunkPath}`, {
          signal: AbortSignal.timeout(8_000),
        });
        if (!chunkRes.ok) {
          return {
            passed: false,
            failedGate: "GATE_2_RUNTIME",
            logs: `scripts-dead detected on ${route}: ${chunkPath} returned HTTP ${chunkRes.status}`,
            durationMs: Date.now() - start,
          };
        }
      }
      verifiedCount++;
    }

    for (const rawApi of opts.apiRoutes ?? []) {
      const apiRoute = rawApi.startsWith("/") ? rawApi : `/${rawApi}`;
      if (apiRoute.includes("[") || apiRoute === "/api/health") continue;
      const apiRes = await fetch(`${server.previewUrl}${apiRoute}`, {
        signal: AbortSignal.timeout(5_000),
      }).catch(() => null);
      if (apiRes && (apiRes.status === 404 || apiRes.status >= 500)) {
        return {
          passed: false,
          failedGate: "GATE_2_RUNTIME",
          logs: `API route ${apiRoute} returned HTTP ${apiRes.status}`,
          durationMs: Date.now() - start,
        };
      }
    }

    return {
      passed: true,
      logs: `All gates passed (${verifiedCount} route(s) verified, static chunks OK).`,
      durationMs: Date.now() - start,
      usedPlaywright: false,
    };
  } finally {
    await server.stop();
  }
}
