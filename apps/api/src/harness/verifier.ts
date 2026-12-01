import type { SandboxInstance } from "../infra/sandbox";
import {
  redactConnectionSecrets,
  scanAntiLegacyAndSecrets,
  type GuardViolation,
} from "./guardrails";

export interface VerificationResult {
  passed: boolean;
  failedGate?: "GATE_0_GUARD" | "GATE_1_STATIC" | "GATE_2_RUNTIME";
  violations?: GuardViolation[];
  logs: string;
  durationMs: number;
}

const SCRIPT_SRC_RE = /<script[^>]+src=["']([^"']*\/_next\/static\/[^"']+)["']/gi;

/**
 * Runs Gate 0.5 (Anti-Legacy & Secret Guard), Gate 1 (tsc + next build),
 * and Gate 2 (Runtime HTTP + Next.js static chunk health check).
 */
export async function verifySandbox(
  sandbox: SandboxInstance,
  routes: string[] = ["/"],
  opts: { allowDestructiveSql?: boolean } = {},
): Promise<VerificationResult> {
  const start = Date.now();

  // Gate 0.5: Anti-legacy, destructive SQL & secret leak scan (<50ms)
  const allFiles = await sandbox.listFiles();
  const sourcePaths = allFiles.filter(
    (p) =>
      ((p.startsWith("src/") || p.startsWith("pages/")) &&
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
    const prismaRes = await sandbox.exec("npx prisma validate && npx prisma generate", {
      timeoutMs: 60_000,
    });
    if (prismaRes.exitCode !== 0) {
      return {
        passed: false,
        failedGate: "GATE_1_STATIC",
        logs: redactConnectionSecrets(
          `prisma validate/generate failed:\n${prismaRes.stdout}\n${prismaRes.stderr}`,
        ),
        durationMs: Date.now() - start,
      };
    }
  }

  const tscRes = await sandbox.exec("npx tsc --noEmit", { timeoutMs: 60_000 });
  if (tscRes.exitCode !== 0) {
    return {
      passed: false,
      failedGate: "GATE_1_STATIC",
      logs: redactConnectionSecrets(
        `tsc --noEmit failed:\n${tscRes.stdout}\n${tscRes.stderr}`,
      ),
      durationMs: Date.now() - start,
    };
  }

  const buildRes = await sandbox.exec("npm run build", { timeoutMs: 120_000 });
  if (buildRes.exitCode !== 0) {
    return {
      passed: false,
      failedGate: "GATE_1_STATIC",
      logs: redactConnectionSecrets(
        `npm run build failed:\n${buildRes.stdout}\n${buildRes.stderr}`,
      ),
      durationMs: Date.now() - start,
    };
  }

  // Gate 2: Runtime smoke test + scripts-dead check
  const server = await sandbox.startServer();
  try {
    const healthRes = await fetch(`${server.previewUrl}/api/health`);
    if (!healthRes.ok) {
      return {
        passed: false,
        failedGate: "GATE_2_RUNTIME",
        logs: `/api/health returned HTTP ${healthRes.status}`,
        durationMs: Date.now() - start,
      };
    }

    for (const route of routes) {
      const url = `${server.previewUrl}${route.startsWith("/") ? route : `/${route}`}`;
      const pageRes = await fetch(url);
      if (pageRes.status >= 500) {
        return {
          passed: false,
          failedGate: "GATE_2_RUNTIME",
          logs: `Route ${route} returned HTTP ${pageRes.status}`,
          durationMs: Date.now() - start,
        };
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

      // Verify /_next/static/** JS chunks actually load (prevents scripts-dead SSR-only pages)
      const chunkUrls = Array.from(html.matchAll(SCRIPT_SRC_RE), (m) => m[1]);
      for (const chunkPath of chunkUrls.slice(0, 6)) {
        const chunkRes = await fetch(`${server.previewUrl}${chunkPath}`);
        if (!chunkRes.ok) {
          return {
            passed: false,
            failedGate: "GATE_2_RUNTIME",
            logs: `scripts-dead detected on ${route}: ${chunkPath} returned HTTP ${chunkRes.status}`,
            durationMs: Date.now() - start,
          };
        }
      }
    }

    return {
      passed: true,
      logs: `All gates passed (${routes.length} route(s) verified, static chunks OK).`,
      durationMs: Date.now() - start,
    };
  } finally {
    await server.stop();
  }
}
