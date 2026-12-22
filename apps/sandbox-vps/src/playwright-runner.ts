import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import {
  classifyApiStatus,
  classifyConsoleMessage,
  classifyDocumentStatus,
  classifyPageError,
  classifyResponse,
} from "./console-classifier";
import {
  AUDIT_VIEWPORTS,
  collectUiLayoutIssuesInPage,
  DISABLE_ANIMATIONS_CSS,
  MAX_SCREENSHOT_BYTES,
  MAX_SCREENSHOT_ROUTES,
  type AuditViewport,
  type UiScreenshotRecord,
} from "./ui-layout-audit";

export interface RuntimeVerifyInput {
  baseUrl: string;
  routes: string[];
  apiRoutes?: string[];
  timeoutMs?: number;
  /** Capture desktop & mobile PNG screenshots (default: true). */
  captureScreenshots?: boolean;
}

export interface RuntimeVerifyFailure {
  route: string;
  kind: string;
  detail: string;
}

export interface RuntimeVerifyResult {
  passed: boolean;
  logs: string;
  durationMs: number;
  checkedRoutes: string[];
  failures: RuntimeVerifyFailure[];
  screenshots?: UiScreenshotRecord[];
}

const NAV_TIMEOUT_MS = 15_000;
const SETTLE_MS = Number(process.env.PLAYWRIGHT_SETTLE_MS ?? 800);
const API_PROBE_TIMEOUT_MS = 5_000;

function maxConcurrency(): number {
  const raw = Number(process.env.PLAYWRIGHT_MAX_CONCURRENCY ?? 3);
  return Math.max(1, Math.min(4, Number.isFinite(raw) ? Math.floor(raw) : 3));
}

/** Small FIFO semaphore: up to `limit` verifications share one browser, each in its own context. */
class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.waiters.shift()?.();
    };
  }
}

/** Log line for one failure; keeps the phrases the API side greps for. */
export function formatFailure(f: RuntimeVerifyFailure): string {
  switch (f.kind) {
    case "scripts-dead":
      return `scripts-dead detected on ${f.route}: ${f.detail}`;
    case "hydration":
      return `Console/Hydration error on ${f.route}: ${f.detail}`;
    case "pageerror":
      return `Runtime pageerror on ${f.route}: ${f.detail}`;
    case "blank":
      return `Blank screen detected on ${f.route}: ${f.detail}`;
    case "broken-image":
      return `Broken image on ${f.route}: ${f.detail}`;
    case "overflow":
      return `Responsive layout overflow on ${f.route}: ${f.detail}`;
    case "overlap":
      return `Overlapping UI element on ${f.route}: ${f.detail}`;
    case "route":
      return `Playwright Gate 2 failed on ${f.route}: route returned ${f.detail}`;
    case "api":
      return `API route ${f.route} returned ${f.detail}`;
    default:
      return `Playwright Gate 2 failed on ${f.route}: ${f.detail}`;
  }
}

/**
 * One pooled headless Chromium on the VPS. Up to PLAYWRIGHT_MAX_CONCURRENCY (default 3, max 4)
 * verifications run at once, each in an isolated BrowserContext, so 2 GB VMs never run Chromium.
 */
export class SingleVpsPlaywrightRunner {
  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  private readonly slots = new Semaphore(maxConcurrency());

  private async getBrowser(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) return this.browser;
    if (this.launching) return this.launching;

    const disableSandbox = process.env.PLAYWRIGHT_DISABLE_CHROMIUM_SANDBOX === "1";
    if (disableSandbox) {
      console.warn(
        "[playwright] WARNING: PLAYWRIGHT_DISABLE_CHROMIUM_SANDBOX=1 - Chromium runs WITHOUT its sandbox " +
          "while loading pages from generated apps. Use only when the sandbox cannot run on this host.",
      );
    }
    this.launching = chromium
      .launch({
        headless: true,
        // Playwright disables the Chromium sandbox unless this is set explicitly.
        chromiumSandbox: !disableSandbox,
        args: ["--disable-dev-shm-usage", "--disable-gpu"],
      })
      .then((b) => {
        this.browser = b;
        return b;
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Chromium failed to launch with its sandbox enabled: ${msg}. ` +
            "Run the agent's browser as a non-root user with user namespaces enabled, or set " +
            "PLAYWRIGHT_DISABLE_CHROMIUM_SANDBOX=1 to opt out explicitly.",
        );
      })
      .finally(() => {
        this.launching = null;
      });
    return this.launching;
  }

  async isHealthy(): Promise<boolean> {
    try {
      const b = await this.getBrowser();
      return b.isConnected();
    } catch {
      return false;
    }
  }

  async verify(input: RuntimeVerifyInput): Promise<RuntimeVerifyResult> {
    const release = await this.slots.acquire();
    try {
      return await this.runSingleVerification(input);
    } finally {
      release();
    }
  }

  private async checkRoute(
    page: Page,
    baseUrl: string,
    route: string,
    timeoutMs: number,
    viewport: AuditViewport,
    captureScreenshot: boolean,
  ): Promise<{ failures: RuntimeVerifyFailure[]; notes: string[]; screenshot?: UiScreenshotRecord }> {
    const failures: RuntimeVerifyFailure[] = [];
    const notes: string[] = [];
    let screenshot: UiScreenshotRecord | undefined;
    const seen = new Set<string>();
    const add = (kind: string, detail: string) => {
      const key = `${kind}:${detail}`;
      if (seen.has(key)) return;
      seen.add(key);
      failures.push({ route, kind, detail });
    };

    const onConsole = (msg: { type: () => string; text: () => string }) => {
      const v = classifyConsoleMessage({ type: msg.type(), text: msg.text() });
      if (v.fail) add(v.kind, v.detail);
      else if (v.note && notes.length < 5) notes.push(`console.error on ${route}: ${v.note}`);
    };
    const onPageError = (err: Error) => {
      const v = classifyPageError(err.message);
      if (v.fail) add(v.kind, v.detail);
    };
    const onResponse = (res: { url: () => string; status: () => number; request: () => { resourceType: () => string } }) => {
      if (res.request().resourceType() === "document") return;
      const v = classifyResponse({ url: res.url(), status: res.status(), resourceType: res.request().resourceType() });
      if (v.fail) add(v.kind, v.detail);
      else if (v.note && notes.length < 5) notes.push(`on ${route}: ${v.note}`);
    };

    page.on("console", onConsole);
    page.on("pageerror", onPageError);
    page.on("response", onResponse);
    try {
      const res = await page.goto(`${baseUrl}${route}`, {
        waitUntil: "load",
        timeout: Math.min(timeoutMs, NAV_TIMEOUT_MS),
      });
      const docVerdict = classifyDocumentStatus(res?.status() ?? 0);
      if (docVerdict.fail) {
        add("route", docVerdict.detail);
        return { failures, notes };
      }
      await page.addStyleTag({ content: DISABLE_ANIMATIONS_CSS }).catch(() => {});
      await page
        .evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1500))]))
        .catch(() => {});
      await page.waitForTimeout(SETTLE_MS);
      const bodyTextLen = await page.evaluate(() => document.body?.innerText?.trim().length ?? 0);
      if (bodyTextLen === 0) {
        add("blank", "empty document.body.innerText");
      } else {
        const vpLabel = `${viewport.name} ${viewport.width}x${viewport.height}`;
        const layoutIssues = await page.evaluate(collectUiLayoutIssuesInPage, vpLabel).catch(() => []);
        for (const issue of layoutIssues) {
          add(issue.kind, issue.detail);
        }
      }
      if (captureScreenshot) {
        const buf = await page
          .screenshot({ fullPage: true, type: "png", animations: "disabled", timeout: 10_000 })
          .catch(() => null);
        if (buf && buf.byteLength <= MAX_SCREENSHOT_BYTES) {
          screenshot = {
            route,
            viewport: viewport.name,
            dataBase64: buf.toString("base64"),
            mimeType: "image/png",
          };
        } else if (buf && notes.length < 10) {
          notes.push(`Skipped screenshot for ${route} (${viewport.name}): exceeded ${MAX_SCREENSHOT_BYTES} bytes`);
        }
      }
    } catch (err) {
      add("navigation", err instanceof Error ? err.message.split("\n")[0]!.slice(0, 300) : String(err));
    } finally {
      page.off("console", onConsole);
      page.off("pageerror", onPageError);
      page.off("response", onResponse);
    }
    return { failures, notes, screenshot };
  }

  private async runSingleVerification(input: RuntimeVerifyInput): Promise<RuntimeVerifyResult> {
    const start = Date.now();
    const timeoutMs = input.timeoutMs ?? 30_000;
    const captureScreenshots = input.captureScreenshots !== false;
    const baseUrl = input.baseUrl.replace(/\/$/, "");
    const checkedRoutes: string[] = [];
    const failures: RuntimeVerifyFailure[] = [];
    const notes: string[] = [];
    const screenshots: UiScreenshotRecord[] = [];

    const finish = (): RuntimeVerifyResult => {
      const passed = failures.length === 0;
      const lines = passed
        ? [
            `Single-VPS Playwright passed (${checkedRoutes.length} route(s) verified across desktop & mobile, 0 console/hydration/layout errors).`,
          ]
        : [`Playwright Gate 2 found ${failures.length} problem(s):`, ...failures.map(formatFailure)];
      if (notes.length > 0) lines.push("Notes (not failures):", ...notes.slice(0, 10));
      return {
        passed,
        logs: lines.join("\n"),
        durationMs: Date.now() - start,
        checkedRoutes,
        failures,
        ...(screenshots.length > 0 ? { screenshots } : {}),
      };
    };

    const healthRes = await fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (!healthRes || !healthRes.ok) {
      const detail = healthRes ? `HTTP ${healthRes.status}` : "unreachable";
      failures.push({ route: "/api/health", kind: "api", detail });
      return finish();
    }

    const staticRoutes = input.routes
      .map((raw) => (raw.startsWith("/") ? raw : `/${raw}`))
      .filter((r) => !r.includes("["));

    let context: BrowserContext | null = null;
    try {
      const browser = await this.getBrowser();
      const routeFailed = new Set<string>();
      for (const viewport of AUDIT_VIEWPORTS) {
        context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
        const page = await context.newPage();
        page.setDefaultTimeout(Math.min(timeoutMs, NAV_TIMEOUT_MS));

        for (let i = 0; i < staticRoutes.length; i += 1) {
          const route = staticRoutes[i]!;
          const shouldCapture = captureScreenshots && i < MAX_SCREENSHOT_ROUTES;
          const res = await this.checkRoute(page, baseUrl, route, timeoutMs, viewport, shouldCapture);
          failures.push(...res.failures);
          notes.push(...res.notes);
          if (res.screenshot) screenshots.push(res.screenshot);
          if (res.failures.length > 0) routeFailed.add(route);
        }
        await context.close().catch(() => {});
        context = null;
      }
      for (const route of staticRoutes) {
        if (!routeFailed.has(route)) checkedRoutes.push(route);
      }
    } catch (err) {
      failures.push({
        route: "*",
        kind: "infra",
        detail: `Playwright runtime verification error: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      await context?.close().catch(() => {});
    }

    const apiPaths = (input.apiRoutes ?? [])
      .map((p) => (p.startsWith("/") ? p : `/${p}`))
      .filter((p) => !p.includes("[") && p !== "/api/health");
    const probes = await Promise.all(
      apiPaths.map(async (route) => {
        const apiRes = await fetch(`${baseUrl}${route}`, {
          signal: AbortSignal.timeout(API_PROBE_TIMEOUT_MS),
          redirect: "manual",
        }).catch(() => null);
        return { route, verdict: classifyApiStatus(apiRes ? apiRes.status : null) };
      }),
    );
    for (const { route, verdict } of probes) {
      if (verdict.fail) failures.push({ route, kind: "api", detail: verdict.detail });
      else if (verdict.note) notes.push(`API ${route}: ${verdict.note}`);
    }

    return finish();
  }

  async close(): Promise<void> {
    await this.browser?.close().catch(() => {});
    this.browser = null;
  }
}
