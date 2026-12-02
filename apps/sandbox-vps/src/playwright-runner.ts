import { chromium, type Browser, type BrowserContext } from "playwright";

export interface RuntimeVerifyInput {
  baseUrl: string;
  routes: string[];
  apiRoutes?: string[];
  timeoutMs?: number;
}

export interface RuntimeVerifyResult {
  passed: boolean;
  logs: string;
  durationMs: number;
  checkedRoutes: string[];
}

/**
 * Maintains ONE pooled headless Chromium instance on the remote VPS.
 * All Gate 2 verification jobs share this single browser sequentially via
 * isolated ephemeral BrowserContexts so 2 GB Firecracker VMs never run Chromium.
 */
export class SingleVpsPlaywrightRunner {
  private browser: Browser | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  private async getBrowser(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) {
      return this.browser;
    }
    this.browser = await chromium.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--single-process",
      ],
    });
    return this.browser;
  }

  async isHealthy(): Promise<boolean> {
    try {
      const b = await this.getBrowser();
      return b.isConnected();
    } catch {
      return false;
    }
  }

  verify(input: RuntimeVerifyInput): Promise<RuntimeVerifyResult> {
    const run = this.queue.catch(() => {}).then(() => this.runSingleVerification(input));
    this.queue = run;
    return run;
  }

  private async runSingleVerification(input: RuntimeVerifyInput): Promise<RuntimeVerifyResult> {
    const start = Date.now();
    const timeoutMs = input.timeoutMs ?? 30_000;
    const baseUrl = input.baseUrl.replace(/\/$/, "");
    const checkedRoutes: string[] = [];

    // 1. Check /api/health
    const healthRes = await fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (!healthRes || !healthRes.ok) {
      return {
        passed: false,
        logs: `/api/health failed (status=${healthRes?.status ?? "unreachable"})`,
        durationMs: Date.now() - start,
        checkedRoutes,
      };
    }

    const browser = await this.getBrowser();
    let context: BrowserContext | null = null;

    try {
      context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
      const page = await context.newPage();
      page.setDefaultTimeout(Math.min(timeoutMs, 15_000));

      for (const rawRoute of input.routes) {
        const route = rawRoute.startsWith("/") ? rawRoute : `/${rawRoute}`;
        if (route.includes("[")) {
          // Dynamic segment placeholders (e.g. /projects/[id]) cannot be visited literally without an ID
          continue;
        }

        const consoleErrors: string[] = [];
        const pageErrors: string[] = [];
        const failedScripts: string[] = [];

        const onConsole = (msg: { type: () => string; text: () => string }) => {
          const text = msg.text();
          if (
            msg.type() === "error" ||
            /hydration/i.test(text) ||
            /did not match/i.test(text)
          ) {
            consoleErrors.push(text);
          }
        };
        const onPageError = (err: Error) => {
          pageErrors.push(err.message);
        };
        const onResponse = (res: { url: () => string; status: () => number }) => {
          const u = res.url();
          if (u.includes("/_next/static/") && res.status() >= 400) {
            failedScripts.push(`${u} -> HTTP ${res.status()}`);
          }
        };

        page.on("console", onConsole);
        page.on("pageerror", onPageError);
        page.on("response", onResponse);

        try {
          const res = await page.goto(`${baseUrl}${route}`, {
            waitUntil: "networkidle",
            timeout: Math.min(timeoutMs, 15_000),
          });
          const status = res?.status() ?? 0;
          if (status === 0 || status >= 400) {
            return {
              passed: false,
              logs: `Playwright Gate 2 failed on ${route}: HTTP ${status}`,
              durationMs: Date.now() - start,
              checkedRoutes,
            };
          }

          if (failedScripts.length > 0) {
            return {
              passed: false,
              logs: `scripts-dead detected on ${route}: ${failedScripts.join(", ")}`,
              durationMs: Date.now() - start,
              checkedRoutes,
            };
          }

          if (pageErrors.length > 0) {
            return {
              passed: false,
              logs: `Runtime pageerror on ${route}: ${pageErrors.slice(0, 3).join(" | ")}`,
              durationMs: Date.now() - start,
              checkedRoutes,
            };
          }

          if (consoleErrors.length > 0) {
            return {
              passed: false,
              logs: `Console/Hydration error on ${route}: ${consoleErrors.slice(0, 3).join(" | ")}`,
              durationMs: Date.now() - start,
              checkedRoutes,
            };
          }

          const bodyTextLen = await page.evaluate(() => document.body?.innerText?.trim().length ?? 0);
          if (bodyTextLen === 0) {
            return {
              passed: false,
              logs: `Blank screen detected on ${route}: empty document.body.innerText`,
              durationMs: Date.now() - start,
              checkedRoutes,
            };
          }

          checkedRoutes.push(route);
        } finally {
          page.off("console", onConsole);
          page.off("pageerror", onPageError);
          page.off("response", onResponse);
        }
      }

      // 2. Smoke probe non-parameterized GET API routes (must not 404 or 5xx)
      for (const apiPath of input.apiRoutes ?? []) {
        if (apiPath.includes("[") || apiPath === "/api/health") continue;
        const route = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
        const apiRes = await fetch(`${baseUrl}${route}`, {
          signal: AbortSignal.timeout(5_000),
        }).catch(() => null);
        if (apiRes && (apiRes.status === 404 || apiRes.status >= 500)) {
          return {
            passed: false,
            logs: `API route ${route} returned HTTP ${apiRes.status}`,
            durationMs: Date.now() - start,
            checkedRoutes,
          };
        }
      }

      return {
        passed: true,
        logs: `Single-VPS Playwright passed (${checkedRoutes.length} route(s) verified, 0 console/hydration errors).`,
        durationMs: Date.now() - start,
        checkedRoutes,
      };
    } catch (err) {
      return {
        passed: false,
        logs: `Playwright runtime verification error: ${err instanceof Error ? err.message : String(err)}`,
        durationMs: Date.now() - start,
        checkedRoutes,
      };
    } finally {
      await context?.close().catch(() => {});
    }
  }

  async close(): Promise<void> {
    await this.browser?.close().catch(() => {});
    this.browser = null;
  }
}
