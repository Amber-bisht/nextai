import type {
  ExecResult,
  RuntimeVerifyResult,
  RuntimeVerifyScreenshot,
  SandboxInstance,
} from "../infra/sandbox";
import {
  AUDIT_VIEWPORTS,
  collectUiLayoutIssuesInPage,
  DISABLE_ANIMATIONS_CSS,
  MAX_SCREENSHOT_BYTES,
  MAX_SCREENSHOT_ROUTES,
} from "../../../sandbox-vps/src/ui-layout-audit";
import { readSandboxFiles } from "./codebase-context";
import { parseTscErrors } from "./compaction";
import {
  redactConnectionSecrets,
  scanAntiLegacyAndSecrets,
  type GuardViolation,
  type UiGuardPolicy,
} from "./guardrails";

type GateName = "GATE_0_GUARD" | "GATE_1_STATIC" | "GATE_2_RUNTIME";

export interface GateFailure {
  gate: GateName;
  /** e.g. "guard", "prisma", "tsc", "build", "route", "api", "console", "timeout", "infra" */
  kind: string;
  file?: string;
  line?: number;
  route?: string;
  message: string;
}

export interface VerificationResult {
  passed: boolean;
  failedGate?: GateName;
  violations?: GuardViolation[];
  logs: string;
  durationMs: number;
  usedPlaywright?: boolean;
  /** The failure was not caused by the code (timeout, sandbox RPC error). Do not ask the fixer to repair it. */
  infraError?: boolean;
  timedOut?: boolean;
  /** Every failure found in this pass. */
  failures?: GateFailure[];
  /** Optional desktop/mobile PNG screenshots captured during Gate 2 Playwright verification. */
  screenshots?: RuntimeVerifyScreenshot[];
}

export interface VerifyOptions {
  allowDestructiveSql?: boolean;
  apiRoutes?: string[];
  signal?: AbortSignal;
  uiPolicy?: UiGuardPolicy;
  /** Run Gate 0.5 + Gate 1 only. */
  skipRuntime?: boolean;
  /** Run Gate 0.5 + Prisma + tsc only (skip slow `next build` and runtime checks). */
  staticOnly?: boolean;
  /** Run Gate 0.5 + planned-route completeness only (zero subprocess/tsc cost, 1ms). */
  guardOnly?: boolean;
}

const SCRIPT_SRC_RE = /<script[^>]+src=["']([^"']*\/_next\/static\/[^"']+)["']/gi;
const INTERNAL_HREF_RE = /<a[^>]+href=["'](\/[^"'#?]*)["']/gi;
const STATIC_ASSET_EXT_RE = /\.(?:svg|png|jpe?g|webp|gif|ico|css|js|mjs|map|txt|xml|json|woff2?|ttf)$/i;
const MAX_CRAWLED_LINKS = 12;

/** Survives API restarts; `node_modules/` is git-ignored in the template, so it never shows up in diffs. */
export const PRISMA_MARKER_PATH = "node_modules/.cache/nextai/prisma-schema.sha256";
const SCHEMA_PATH = "prisma/schema.prisma";
const ROUTE_CONCURRENCY = 4;
const MAX_TSC_FAILURES = 200;

/** Thrown inside the gates when the sandbox, not the code, failed. */
class InfraFailure extends Error {
  constructor(
    readonly gate: GateName,
    message: string,
    readonly timedOut = false,
  ) {
    super(message);
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sha256(text: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(text);
  return hasher.digest("hex");
}

/** Where the Prisma client is generated, relative to the workspace root. */
export function prismaClientDir(schema: string): string {
  const generator = /generator\s+\w+\s*\{([\s\S]*?)\}/.exec(schema)?.[1] ?? "";
  const output = /^\s*output\s*=\s*"([^"]+)"/m.exec(generator)?.[1];
  if (!output) return "node_modules/.prisma/client";
  const parts: string[] = [];
  for (const seg of `prisma/${output}`.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

function isMissingBinary(err: unknown): boolean {
  return /ENOENT|no such file|not found|executable/i.test(errorText(err));
}

/**
 * Runs a template tool from `node_modules/.bin` (no `npx` / `npm run` overhead),
 * falling back to `npx` when the binary is missing. Timeouts and sandbox RPC
 * errors become an `InfraFailure` for `gate`.
 */
async function runTool(
  sandbox: SandboxInstance,
  gate: GateName,
  bin: string,
  args: string[],
  opts: { timeoutMs: number; signal?: AbortSignal; env?: Record<string, string> },
): Promise<ExecResult> {
  const label = [bin, ...args].join(" ");
  const exec = async (argv: string[]): Promise<ExecResult> => {
    const res = await sandbox.execArgv(argv, {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      ...(opts.env ? { env: opts.env } : {}),
    });
    if (opts.signal?.aborted) {
      throw new InfraFailure(gate, `${label} aborted`);
    }
    if (res.timedOut) {
      throw new InfraFailure(gate, `${label} timed out after ${opts.timeoutMs} ms`, true);
    }
    return res;
  };

  let res: ExecResult;
  try {
    res = await exec([`./node_modules/.bin/${bin}`, ...args]);
  } catch (err) {
    if (err instanceof InfraFailure) throw err;
    if (!isMissingBinary(err)) {
      throw new InfraFailure(gate, `sandbox exec failed for ${label}: ${errorText(err)}`);
    }
    res = { exitCode: 127, stdout: "", stderr: errorText(err), durationMs: 0, timedOut: false };
  }
  if (res.exitCode === 127) {
    try {
      res = await exec(["npx", bin, ...args]);
    } catch (err) {
      if (err instanceof InfraFailure) throw err;
      throw new InfraFailure(gate, `sandbox exec failed for npx ${label}: ${errorText(err)}`);
    }
  }
  return res;
}

function staticFailure(
  start: number,
  kind: string,
  header: string,
  res: ExecResult,
  failures?: GateFailure[],
): VerificationResult {
  const logs = redactConnectionSecrets(`${header}\n${res.stdout}\n${res.stderr}`);
  return {
    passed: false,
    failedGate: "GATE_1_STATIC",
    logs,
    durationMs: Date.now() - start,
    failures: failures ?? [
      { gate: "GATE_1_STATIC", kind, message: redactConnectionSecrets(`${res.stdout}\n${res.stderr}`.trim().slice(0, 2000)) },
    ],
  };
}

/** Runs `prisma validate` + `prisma generate` unless the schema is unchanged since the last good generate. */
async function runPrismaGate(
  sandbox: SandboxInstance,
  start: number,
  signal: AbortSignal | undefined,
): Promise<VerificationResult | null> {
  const [schemaEntry, markerEntry] = await readSandboxFiles(sandbox, [SCHEMA_PATH, PRISMA_MARKER_PATH]);
  const schema = schemaEntry?.content;
  if (schema == null) {
    throw new InfraFailure("GATE_1_STATIC", `could not read ${SCHEMA_PATH} from the sandbox`);
  }
  const schemaHash = sha256(schema);
  if (markerEntry?.content?.trim() === schemaHash) {
    // `listFiles` hides generated output, so probe a file the generator always writes.
    const clientDir = prismaClientDir(schema);
    const clientEntries = await readSandboxFiles(sandbox, [
      `${clientDir}/client.ts`,
      `${clientDir}/index.d.ts`,
    ]);
    if (clientEntries.some((e) => typeof e.content === "string")) return null;
  }

  const validate = await runTool(sandbox, "GATE_1_STATIC", "prisma", ["validate"], {
    timeoutMs: 60_000,
    signal,
  });
  if (validate.exitCode !== 0) {
    return staticFailure(start, "prisma", "prisma validate failed:", validate, [
      {
        gate: "GATE_1_STATIC",
        kind: "prisma",
        file: SCHEMA_PATH,
        message: redactConnectionSecrets(`${validate.stdout}\n${validate.stderr}`.trim().slice(0, 2000)),
      },
    ]);
  }

  const generate = await runTool(sandbox, "GATE_1_STATIC", "prisma", ["generate"], {
    timeoutMs: 60_000,
    signal,
  });
  if (generate.exitCode !== 0) {
    return staticFailure(start, "prisma", "prisma generate failed:", generate);
  }

  // A failed marker write only costs a regenerate next time.
  await sandbox.writeFile(PRISMA_MARKER_PATH, schemaHash).catch(() => undefined);
  return null;
}

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function normaliseRoute(raw: string): string {
  return raw.startsWith("/") ? raw : `/${raw}`;
}

/** Local Gate 2: checks every route and API route and returns all failures. */
async function checkLocalRuntime(
  previewUrl: string,
  routes: string[],
  apiRoutes: string[],
): Promise<{
  failures: GateFailure[];
  lines: string[];
  verifiedCount: number;
  usedPlaywright: boolean;
  screenshots: RuntimeVerifyScreenshot[];
}> {
  // Checks run concurrently; failures are reported in route order so logs (and the
  // compaction error hash) do not depend on timing.
  const found: Array<{ order: number; failure: GateFailure }> = [];
  const routeOrder = new Map<string, number>();
  const fail = (kind: string, route: string, message: string) => {
    found.push({ order: routeOrder.get(route) ?? -1, failure: { gate: "GATE_2_RUNTIME", kind, route, message } });
  };

  const pageRoutes = Array.from(new Set(routes.map(normaliseRoute))).filter((r) => !r.includes("["));
  const apiList = Array.from(new Set(apiRoutes.map(normaliseRoute))).filter(
    (r) => !r.includes("[") && r !== "/api/health",
  );
  const discoveredLinks = new Map<string, string>(); // link -> first source route
  for (const r of [...pageRoutes, ...apiList]) {
    if (!routeOrder.has(r)) routeOrder.set(r, routeOrder.size);
  }

  const healthRes = await fetch(`${previewUrl}/api/health`, {
    signal: AbortSignal.timeout(8_000),
  }).catch((err: unknown) => err as Error);
  if (healthRes instanceof Error) {
    fail("api", "/api/health", `/api/health did not respond: ${healthRes.message}`);
  } else if (!healthRes.ok) {
    fail("api", "/api/health", `/api/health returned HTTP ${healthRes.status}`);
  }

  const verified = await mapPool(pageRoutes, ROUTE_CONCURRENCY, async (route) => {
    let pageRes: Response;
    try {
      pageRes = await fetch(`${previewUrl}${route}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      fail("timeout", route, `Route ${route} did not respond: ${errorText(err)}`);
      return false;
    }
    // Fail on 404/4xx as well as 5xx (allow 3xx redirects e.g. auth guard)
    if (pageRes.status >= 400) {
      fail("route", route, `Route ${route} returned HTTP ${pageRes.status}`);
      return false;
    }
    if (pageRes.status >= 300) return true;

    const html = await pageRes.text();
    if (html.trim().length < 200) {
      fail("route", route, `Route ${route} rendered suspiciously empty HTML (${html.length} chars)`);
      return false;
    }

    for (const m of html.matchAll(INTERNAL_HREF_RE)) {
      const href = normaliseRoute(m[1] ?? "/");
      if (
        href.startsWith("/_next/") ||
        href.startsWith("/api/") ||
        href === "/auth/callback" ||
        STATIC_ASSET_EXT_RE.test(href) ||
        pageRoutes.includes(href) ||
        discoveredLinks.has(href)
      ) {
        continue;
      }
      discoveredLinks.set(href, route);
      if (discoveredLinks.size >= MAX_CRAWLED_LINKS) break;
    }

    const chunkUrls = Array.from(html.matchAll(SCRIPT_SRC_RE), (m) => m[1]!);
    for (const chunkPath of chunkUrls.slice(0, 6)) {
      const chunkRes = await fetch(`${previewUrl}${chunkPath}`, {
        signal: AbortSignal.timeout(8_000),
      }).catch(() => null);
      if (!chunkRes || !chunkRes.ok) {
        fail(
          "route",
          route,
          `scripts-dead detected on ${route}: ${chunkPath} returned HTTP ${chunkRes?.status ?? "no response"}`,
        );
        return false;
      }
    }
    return true;
  });

  if (discoveredLinks.size > 0) {
    const crawled = Array.from(discoveredLinks.entries());
    for (const [link] of crawled) {
      if (!routeOrder.has(link)) routeOrder.set(link, routeOrder.size);
    }
    await mapPool(crawled, ROUTE_CONCURRENCY, async ([link, sourceRoute]) => {
      const res = await fetch(`${previewUrl}${link}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
      }).catch(() => null);
      if (!res) {
        fail("timeout", link, `Linked route ${link} (from ${sourceRoute}) did not respond`);
      } else if (res.status === 404 || res.status >= 500) {
        fail("route", link, `Broken internal link on ${sourceRoute}: ${link} returned HTTP ${res.status}`);
      }
    });
  }

  await mapPool(apiList, ROUTE_CONCURRENCY, async (apiRoute) => {
    const apiRes = await fetch(`${previewUrl}${apiRoute}`, {
      signal: AbortSignal.timeout(5_000),
    }).catch(() => null);
    if (apiRes && (apiRes.status === 404 || apiRes.status >= 500)) {
      fail("api", apiRoute, `API route ${apiRoute} returned HTTP ${apiRes.status}`);
    }
  });

  let usedPlaywright = false;
  let screenshots: RuntimeVerifyScreenshot[] = [];
  if (
    found.length === 0 &&
    process.env.NODE_ENV !== "test" &&
    process.env.DISABLE_LOCAL_PLAYWRIGHT !== "1"
  ) {
    const pwRoutes = Array.from(new Set([...pageRoutes, ...discoveredLinks.keys()])).slice(0, 6);
    const pwResult = await runLocalPlaywrightSmoke(previewUrl, pwRoutes);
    if (pwResult !== null) {
      usedPlaywright = true;
      screenshots = pwResult.screenshots;
      for (const f of pwResult.failures) {
        fail(f.kind, f.route, f.message);
      }
    }
  }

  const failures = found.sort((a, b) => a.order - b.order).map((f) => f.failure);
  return {
    failures,
    lines: failures.map((f) => f.message),
    verifiedCount: verified.filter(Boolean).length + (failures.length === 0 ? discoveredLinks.size : 0),
    usedPlaywright,
    screenshots,
  };
}

async function runLocalPlaywrightSmoke(
  previewUrl: string,
  routes: string[],
): Promise<{
  failures: Array<{ kind: string; route: string; message: string }>;
  screenshots: RuntimeVerifyScreenshot[];
} | null> {
  try {
    const pw = await import("playwright");
    const browser = await pw.chromium.launch({ headless: true });
    const failures: Array<{ kind: string; route: string; message: string }> = [];
    const screenshots: RuntimeVerifyScreenshot[] = [];
    try {
      for (const viewport of AUDIT_VIEWPORTS) {
        const context = await browser.newContext({
          viewport: { width: viewport.width, height: viewport.height },
        });
        try {
          const page = await context.newPage();
          const vpLabel = `${viewport.name} ${viewport.width}x${viewport.height}`;
          for (let i = 0; i < routes.length; i += 1) {
            const route = routes[i]!;
            const pageErrors: string[] = [];
            const badResponses: string[] = [];
            const onPageError = (err: Error) => pageErrors.push(err.message);
            const onConsole = (msg: { type: () => string; text: () => string }) => {
              if (msg.type() === "error") {
                const txt = msg.text();
                if (/hydration|Unhandled|ReferenceError|TypeError|SyntaxError/i.test(txt)) {
                  pageErrors.push(txt.slice(0, 200));
                }
              }
            };
            const onResponse = (res: { status: () => number; url: () => string }) => {
              const st = res.status();
              const url = res.url();
              if (st >= 500 || (st === 404 && !url.includes("favicon.ico"))) {
                badResponses.push(`${st} ${url.replace(previewUrl, "")}`);
              }
            };
            page.on("pageerror", onPageError);
            page.on("console", onConsole);
            page.on("response", onResponse);
            try {
              await page.goto(`${previewUrl}${route}`, { waitUntil: "load", timeout: 12_000 });
              await page.addStyleTag({ content: DISABLE_ANIMATIONS_CSS }).catch(() => {});
              await page
                .evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1500))]))
                .catch(() => {});
              await page.waitForTimeout(450);
              const bodyLen = await page.evaluate(() => (document.body?.innerText ?? "").trim().length).catch(() => 0);
              if (pageErrors.length > 0) {
                failures.push({
                  kind: "console",
                  route,
                  message: `Console/Hydration error on ${route} [${vpLabel}]: ${pageErrors[0]}`,
                });
              } else if (badResponses.length > 0) {
                failures.push({
                  kind: "route",
                  route,
                  message: `Runtime asset/API error on ${route} [${vpLabel}]: ${badResponses[0]}`,
                });
              } else if (bodyLen === 0) {
                failures.push({
                  kind: "console",
                  route,
                  message: `Blank screen detected on ${route} [${vpLabel}]`,
                });
              } else {
                const layoutIssues = await page
                  .evaluate(collectUiLayoutIssuesInPage, vpLabel)
                  .catch(() => []);
                for (const issue of layoutIssues) {
                  failures.push({
                    kind: issue.kind,
                    route,
                    message: issue.detail,
                  });
                }
              }

              if (i < MAX_SCREENSHOT_ROUTES) {
                const buf = await page
                  .screenshot({ fullPage: true, type: "png", animations: "disabled", timeout: 10_000 })
                  .catch(() => null);
                if (buf && buf.byteLength <= MAX_SCREENSHOT_BYTES) {
                  screenshots.push({
                    route,
                    viewport: viewport.name,
                    dataBase64: buf.toString("base64"),
                    mimeType: "image/png",
                  });
                }
              }

              if (viewport.name === "desktop" && route === "/" && failures.length === 0) {
                const targetHref = await page
                  .evaluate(() => {
                    const links = Array.from(document.querySelectorAll("a[href]")) as HTMLAnchorElement[];
                    for (const a of links) {
                      const href = a.getAttribute("href") ?? "";
                      if (
                        href.startsWith("/") &&
                        href !== "/" &&
                        !href.startsWith("/login") &&
                        !href.startsWith("/admin") &&
                        !href.startsWith("/api")
                      ) {
                        return href;
                      }
                    }
                    return null;
                  })
                  .catch(() => null);
                if (targetHref) {
                  const navRes = await page.goto(`${previewUrl}${targetHref}`, {
                    waitUntil: "domcontentloaded",
                    timeout: 10_000,
                  });
                  await page.waitForTimeout(300);
                  if (!navRes || navRes.status() >= 400) {
                    failures.push({
                      kind: "route",
                      route: targetHref,
                      message: `Interactive navigation from / to ${targetHref} returned HTTP ${navRes?.status() ?? "no response"}`,
                    });
                  } else if (pageErrors.length > 0) {
                    failures.push({
                      kind: "console",
                      route: targetHref,
                      message: `Console/Hydration error on ${targetHref}: ${pageErrors[0]}`,
                    });
                  }
                }
              }
            } catch (err) {
              failures.push({
                kind: "timeout",
                route,
                message: `Playwright navigation failed on ${route} [${vpLabel}]: ${errorText(err)}`,
              });
            } finally {
              page.off("pageerror", onPageError);
              page.off("console", onConsole);
              page.off("response", onResponse);
            }
          }
        } finally {
          await context.close().catch(() => undefined);
        }
      }
    } finally {
      await browser.close().catch(() => undefined);
    }
    return { failures, screenshots };
  } catch {
    return null;
  }
}

/**
 * Runs Gate 0.5 (Anti-Legacy, UI Policy & Secret Guard), Gate 1 (prisma + tsc + next build),
 * and Gate 2 (Single-VPS Playwright when remote Firecracker, or strict HTTP + chunk verification locally).
 * Timeouts and sandbox transport errors come back as `infraError: true` for the gate that was running.
 */
export async function verifySandbox(
  sandbox: SandboxInstance,
  routes: string[] = ["/"],
  opts: VerifyOptions = {},
): Promise<VerificationResult> {
  const start = Date.now();
  try {
    return await runGates(sandbox, routes, opts, start);
  } catch (err) {
    const gate = err instanceof InfraFailure ? err.gate : "GATE_1_STATIC";
    const timedOut = err instanceof InfraFailure && err.timedOut;
    const message = redactConnectionSecrets(
      err instanceof InfraFailure ? err.message : `sandbox error: ${errorText(err)}`,
    );
    return {
      passed: false,
      failedGate: gate,
      logs: `Infrastructure error during ${gate} (not a code error): ${message}`,
      durationMs: Date.now() - start,
      infraError: true,
      ...(timedOut ? { timedOut: true } : {}),
      failures: [{ gate, kind: timedOut ? "timeout" : "infra", message }],
    };
  }
}

function appFileToRoute(relPath: string, kind: "page" | "route"): string | null {
  const clean = relPath.replace(/^\.\//, "");
  const match =
    kind === "page"
      ? /^src\/app\/(?:(.*)\/)?page\.(?:tsx|ts|jsx|js)$/.exec(clean)
      : /^src\/app\/(?:(.*)\/)?route\.(?:tsx|ts|jsx|js)$/.exec(clean);
  if (!match) return null;
  const rawSegments = (match[1] ?? "")
    .split("/")
    .filter((seg) => seg && !(seg.startsWith("(") && seg.endsWith(")")));
  return rawSegments.length === 0 ? "/" : `/${rawSegments.join("/")}`;
}

export function findMissingPlannedRoutes(
  allFiles: string[],
  routes: string[],
  apiRoutes: string[] = [],
): GuardViolation[] {
  const existingPages = new Set<string>();
  const existingApiRoutes = new Set<string>();
  for (const f of allFiles) {
    const p = appFileToRoute(f, "page");
    if (p) existingPages.add(p);
    const a = appFileToRoute(f, "route");
    if (a) existingApiRoutes.add(a);
  }
  const missing: GuardViolation[] = [];
  for (const r of Array.from(new Set(routes.map(normaliseRoute)))) {
    if (!existingPages.has(r)) {
      const expected = r === "/" ? "src/app/page.tsx" : `src/app${r}/page.tsx`;
      missing.push({
        rule: "missing-planned-route",
        file: expected,
        message: `Planned page route "${r}" is missing (${expected}).`,
      });
    }
  }
  for (const a of Array.from(new Set(apiRoutes.map(normaliseRoute)))) {
    // /api/health belongs to the protected base template (verified at runtime by Gate 2) and is absent in minimal test sandboxes.
    if (a === "/api/health") continue;
    if (!existingApiRoutes.has(a)) {
      const expected = `src/app${a}/route.ts`;
      missing.push({
        rule: "missing-planned-route",
        file: expected,
        message: `Planned API route "${a}" is missing (${expected}).`,
      });
    }
  }
  return missing;
}

async function runGates(
  sandbox: SandboxInstance,
  routes: string[],
  opts: VerifyOptions,
  start: number,
): Promise<VerificationResult> {
  // Gate 0.5: Anti-legacy, layout drift, destructive SQL, client/server secret & UI policy scan
  let allFiles: string[];
  try {
    allFiles = await sandbox.listFiles();
  } catch (err) {
    throw new InfraFailure("GATE_0_GUARD", `listFiles failed: ${errorText(err)}`);
  }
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

  const read = await readSandboxFiles(sandbox, sourcePaths);
  const loaded = read.filter(
    (f): f is { path: string; content: string } => typeof f.content === "string",
  );
  if (sourcePaths.length > 0 && loaded.length === 0) {
    throw new InfraFailure("GATE_0_GUARD", `could not read any of ${sourcePaths.length} source files`);
  }

  const violations = [
    ...scanAntiLegacyAndSecrets(loaded, {
      allowDestructiveSql: opts.allowDestructiveSql,
      ...(opts.uiPolicy ?? {}),
    }),
    ...findMissingPlannedRoutes(allFiles, routes, opts.apiRoutes ?? []),
  ];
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
      failures: violations.map((v) => ({
        gate: "GATE_0_GUARD" as const,
        kind: "guard",
        file: v.file,
        message: `[${v.rule}] ${v.message}`,
      })),
    };
  }

  if (opts.guardOnly) {
    return {
      passed: true,
      logs: "Gate 0.5 guards and planned routes passed.",
      durationMs: Date.now() - start,
      usedPlaywright: false,
    };
  }

  // Gate 1: Prisma validate/generate (skipped when unchanged) + one type-check + Next.js build
  if (allFiles.includes(SCHEMA_PATH)) {
    const prismaFailure = await runPrismaGate(sandbox, start, opts.signal);
    if (prismaFailure) return prismaFailure;
  }

  const tscRes = await runTool(
    sandbox,
    "GATE_1_STATIC",
    "tsc",
    [
      "--noEmit",
      "--incremental",
      "--tsBuildInfoFile",
      "node_modules/.cache/nextai/tsconfig.tsbuildinfo",
      "--pretty",
      "false",
    ],
    {
      timeoutMs: 60_000,
      signal: opts.signal,
    },
  );
  if (tscRes.exitCode !== 0) {
    const parsed = parseTscErrors(`${tscRes.stdout}\n${tscRes.stderr}`);
    const failures: GateFailure[] | undefined =
      parsed.length > 0
        ? parsed.slice(0, MAX_TSC_FAILURES).map((e) => ({
            gate: "GATE_1_STATIC" as const,
            kind: "tsc",
            file: e.file,
            line: e.line,
            message: redactConnectionSecrets(`${e.code}: ${e.message}`),
          }))
        : undefined;
    return staticFailure(start, "tsc", "tsc --noEmit failed:", tscRes, failures);
  }

  if (opts.staticOnly) {
    return {
      passed: true,
      logs: "Fast static checks passed (Gate 0.5 + Prisma + tsc).",
      durationMs: Date.now() - start,
      usedPlaywright: false,
    };
  }

  // `tsc` already type-checked; the template's next.config.ts skips Next's own check when this is set.
  const buildRes = await runTool(sandbox, "GATE_1_STATIC", "next", ["build"], {
    timeoutMs: 120_000,
    signal: opts.signal,
    env: { NEXTAI_SKIP_BUILD_TYPECHECK: "1" },
  });
  if (buildRes.exitCode !== 0) {
    return staticFailure(start, "build", "next build failed:", buildRes);
  }

  if (opts.skipRuntime) {
    return {
      passed: true,
      logs: "Gate 0.5 and Gate 1 passed (runtime gate skipped).",
      durationMs: Date.now() - start,
      usedPlaywright: false,
    };
  }

  // Gate 2 (Remote VPS Single Pooled Playwright when available)
  if (sandbox.verifyRuntime) {
    let pwRes: RuntimeVerifyResult & {
      failures?: Array<{ route: string; kind: string; detail: string }>;
    };
    try {
      pwRes = await sandbox.verifyRuntime(routes, opts.apiRoutes);
    } catch (err) {
      throw new InfraFailure("GATE_2_RUNTIME", `verifyRuntime failed: ${errorText(err)}`);
    }
    if (!pwRes.passed) {
      const logs = redactConnectionSecrets(pwRes.logs);
      const failures: GateFailure[] =
        pwRes.failures && pwRes.failures.length > 0
          ? pwRes.failures.map((f) => ({
              gate: "GATE_2_RUNTIME" as const,
              kind: f.kind,
              route: f.route,
              message: redactConnectionSecrets(f.detail),
            }))
          : [{ gate: "GATE_2_RUNTIME", kind: "route", message: logs.slice(0, 2000) }];
      return {
        passed: false,
        failedGate: "GATE_2_RUNTIME",
        logs,
        durationMs: Date.now() - start,
        usedPlaywright: true,
        failures,
        ...(pwRes.screenshots && pwRes.screenshots.length > 0 ? { screenshots: pwRes.screenshots } : {}),
      };
    }
    return {
      passed: true,
      logs: pwRes.logs,
      durationMs: Date.now() - start,
      usedPlaywright: true,
      ...(pwRes.screenshots && pwRes.screenshots.length > 0 ? { screenshots: pwRes.screenshots } : {}),
    };
  }

  // Gate 2 (Local HTTP smoke test + strict 404/chunk checks)
  let server: Awaited<ReturnType<SandboxInstance["startServer"]>>;
  try {
    server = await sandbox.startServer();
  } catch (err) {
    const message = redactConnectionSecrets(errorText(err));
    // A server that crashes or never answers /api/health is usually the app's fault.
    if (!/failed to start/i.test(message)) {
      throw new InfraFailure("GATE_2_RUNTIME", `startServer failed: ${message}`);
    }
    return {
      passed: false,
      failedGate: "GATE_2_RUNTIME",
      logs: message,
      durationMs: Date.now() - start,
      usedPlaywright: false,
      failures: [{ gate: "GATE_2_RUNTIME", kind: "server", message }],
    };
  }
  try {
    const { failures, lines, verifiedCount, usedPlaywright, screenshots } = await checkLocalRuntime(
      server.previewUrl,
      routes,
      opts.apiRoutes ?? [],
    );
    if (failures.length > 0) {
      const header =
        failures.length > 1 ? `Gate 2 found ${failures.length} failures:\n` : "";
      return {
        passed: false,
        failedGate: "GATE_2_RUNTIME",
        logs: `${header}${lines.join("\n")}`,
        durationMs: Date.now() - start,
        usedPlaywright,
        failures,
        ...(screenshots.length > 0 ? { screenshots } : {}),
      };
    }
    return {
      passed: true,
      logs: `All gates passed (${verifiedCount} route(s) verified, static chunks OK).`,
      durationMs: Date.now() - start,
      usedPlaywright,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } finally {
    await server.stop();
  }
}
