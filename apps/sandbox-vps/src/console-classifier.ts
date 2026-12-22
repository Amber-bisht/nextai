/**
 * Pure classification of browser signals for the Playwright gate (EF7).
 * Fails on: uncaught page errors, hydration mismatches, document HTTP errors and
 * failed `/_next/static/` assets. Everything else (e.g. "Failed to load resource"
 * for a guarded fetch that returns 401/403/404, favicon misses) is only noted.
 */

export type BrowserSignalVerdict =
  | { fail: true; kind: "pageerror" | "hydration" | "scripts-dead" | "broken-image" | "http"; detail: string }
  | { fail: false; note?: string };

const HYDRATION_RE =
  /hydration|did not match|server rendered html didn't match|text content does not match|minified react error #(?:418|419|423|425)/i;

export function classifyConsoleMessage(msg: { type: string; text: string }): BrowserSignalVerdict {
  const text = msg.text ?? "";
  if (HYDRATION_RE.test(text)) {
    return { fail: true, kind: "hydration", detail: text.slice(0, 500) };
  }
  if (msg.type === "error") {
    return { fail: false, note: text.slice(0, 300) };
  }
  return { fail: false };
}

export function classifyPageError(message: string): BrowserSignalVerdict {
  if (HYDRATION_RE.test(message)) {
    return { fail: true, kind: "hydration", detail: message.slice(0, 500) };
  }
  return { fail: true, kind: "pageerror", detail: message.slice(0, 500) };
}

function isFavicon(url: string): boolean {
  try {
    return /\/(?:favicon\.ico|apple-touch-icon[\w.-]*\.png)$/i.test(new URL(url).pathname);
  } catch {
    return /favicon\.ico/i.test(url);
  }
}

/**
 * Classifies a sub-resource response. The main document is judged separately
 * with `classifyDocumentStatus`.
 */
export function classifyResponse(res: { url: string; status: number; resourceType?: string }): BrowserSignalVerdict {
  if (res.status < 400) return { fail: false };
  if (isFavicon(res.url)) return { fail: false };
  if (res.url.includes("/_next/static/")) {
    return { fail: true, kind: "scripts-dead", detail: `${res.url} -> HTTP ${res.status}` };
  }
  if (res.resourceType === "image") {
    return { fail: true, kind: "broken-image", detail: `image ${res.url} -> HTTP ${res.status}` };
  }
  return { fail: false, note: `${res.resourceType ?? "resource"} ${res.url} -> HTTP ${res.status}` };
}

/** A visited route must render: 0 (no response) and any 4xx/5xx fail. */
export function classifyDocumentStatus(status: number): BrowserSignalVerdict {
  if (status === 0 || status >= 400) {
    return { fail: true, kind: "http", detail: `HTTP ${status}` };
  }
  return { fail: false };
}

/**
 * API smoke probes fail on 404 (route missing) and 5xx; 401/403/405 mean the route exists.
 * A probe that timed out is only noted (slow handlers are not a code error per se).
 */
export function classifyApiStatus(status: number | null): BrowserSignalVerdict {
  if (status === null) return { fail: false, note: "no response within the probe timeout" };
  if (status === 404 || status >= 500) return { fail: true, kind: "http", detail: `HTTP ${status}` };
  return { fail: false };
}
