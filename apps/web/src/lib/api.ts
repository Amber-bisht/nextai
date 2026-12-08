// Single place for talking to the Studio API: base URL, fetch wrapper, error normalisation.
//
// Same-origin proxy (Contract 9): when the app is built with API_PROXY_TARGET, next.config.ts
// rewrites /api/:path* to that target and sets NEXT_PUBLIC_API_SAME_ORIGIN=1, so every call
// (EventSource and OAuth links included) uses a relative URL and the session cookie stays first-party.

const SAME_ORIGIN = process.env.NEXT_PUBLIC_API_SAME_ORIGIN === "1";

export const API_URL = SAME_ORIGIN
  ? ""
  : (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000").replace(/\/+$/, "");

export function apiUrl(path: string): string {
  return `${API_URL}${path.startsWith("/") ? path : `/${path}`}`;
}

/** Origin the API is served from (the page's own origin in same-origin mode). */
export function apiOrigin(): string | null {
  if (SAME_ORIGIN) return typeof window === "undefined" ? null : window.location.origin;
  try {
    return new URL(API_URL).origin;
  } catch {
    return null;
  }
}

export interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  /** Readable message when !ok (never an object). */
  error: string | null;
  /** Machine code from the server, e.g. CREDIT_CAP_REACHED / RATE_LIMITED. */
  code?: string;
  /** The request was aborted by the caller; ignore the result. */
  aborted?: boolean;
  /** Parsed body (JSON value or raw text) for callers that need extra fields on errors. */
  body: unknown;
}

const NETWORK_ERROR = "Network error talking to the Studio API.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatFieldErrors(fieldErrors: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [field, raw] of Object.entries(fieldErrors)) {
    const msgs = Array.isArray(raw) ? raw.filter((m): m is string => typeof m === "string") : [];
    if (msgs.length > 0) out.push(`${field}: ${msgs.join(", ")}`);
  }
  return out;
}

/**
 * Turns any server error value into a string that is safe to render as a React child.
 * Handles plain strings, Error objects, `{ error, details }`, zod `flatten()` output
 * (`{ formErrors, fieldErrors }`), zod issue arrays and `{ message }` objects.
 */
export function toErrorMessage(value: unknown, fallback = "Something went wrong."): string {
  return toErrorMessageInner(value, 0) ?? fallback;
}

function toErrorMessageInner(value: unknown, depth: number): string | null {
  if (depth > 4 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Error) return value.message || null;
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => {
        if (isRecord(item) && typeof item.message === "string") {
          const path = Array.isArray(item.path) && item.path.length > 0 ? `${item.path.join(".")}: ` : "";
          return `${path}${item.message}`;
        }
        return toErrorMessageInner(item, depth + 1);
      })
      .filter((p): p is string => Boolean(p));
    return parts.length > 0 ? parts.join("; ") : null;
  }
  if (isRecord(value)) {
    if ("error" in value) {
      const inner = toErrorMessageInner(value.error, depth + 1);
      if (inner) return inner;
    }
    if (Array.isArray(value.formErrors) || isRecord(value.fieldErrors)) {
      const parts = [
        ...(Array.isArray(value.formErrors)
          ? value.formErrors.filter((m): m is string => typeof m === "string")
          : []),
        ...(isRecord(value.fieldErrors) ? formatFieldErrors(value.fieldErrors) : []),
      ];
      if (parts.length > 0) return parts.join("; ");
    }
    if (Array.isArray(value.issues)) {
      const inner = toErrorMessageInner(value.issues, depth + 1);
      if (inner) return inner;
    }
    if (typeof value.message === "string" && value.message.trim()) return value.message.trim();
    if ("details" in value) {
      const inner = toErrorMessageInner(value.details, depth + 1);
      if (inner) return inner;
    }
  }
  return null;
}

/** Readable message for a failed response, with friendly text for quota/rate limits. */
export function describeApiError(status: number, body: unknown, fallback: string): string {
  const code = isRecord(body) && typeof body.code === "string" ? body.code : undefined;
  if (code === "CREDIT_CAP_REACHED") {
    return "You have used today's credit allowance. New builds and follow-ups are paused until it resets tomorrow.";
  }
  if (code === "RATE_LIMITED" || status === 429) {
    return "Too many requests in a short time. Wait a minute and try again.";
  }
  if (typeof body === "string") {
    const text = body.trim();
    // Non-JSON bodies: keep short plain-text messages, drop HTML error pages.
    if (text && text.length <= 300 && !text.startsWith("<")) return text;
    return status ? `${fallback} (HTTP ${status})` : fallback;
  }
  return toErrorMessage(body, fallback);
}

export interface ApiFetchOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** JSON request body (serialised for you). */
  json?: unknown;
  signal?: AbortSignal;
  /** Message used when the server gives no readable error. */
  fallbackError?: string;
}

/** fetch wrapper: credentials included, JSON in/out, errors normalised to strings, never throws. */
export async function apiFetch<T = unknown>(
  path: string,
  opts: ApiFetchOptions = {},
): Promise<ApiResult<T>> {
  const fallback = opts.fallbackError ?? "Request failed.";
  let res: Response;
  try {
    res = await fetch(apiUrl(path), {
      method: opts.method ?? (opts.json !== undefined ? "POST" : "GET"),
      credentials: "include",
      headers: opts.json !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: opts.json !== undefined ? JSON.stringify(opts.json) : undefined,
      signal: opts.signal,
    });
  } catch (err) {
    const aborted =
      opts.signal?.aborted || (err instanceof DOMException && err.name === "AbortError");
    return { ok: false, status: 0, data: null, error: aborted ? null : NETWORK_ERROR, aborted, body: null };
  }

  let body: unknown = null;
  try {
    const text = await res.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
  } catch {
    if (opts.signal?.aborted) {
      return { ok: false, status: res.status, data: null, error: null, aborted: true, body: null };
    }
  }

  const code = isRecord(body) && typeof body.code === "string" ? body.code : undefined;
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      data: null,
      error: describeApiError(res.status, body, fallback),
      code,
      body,
    };
  }
  return { ok: true, status: res.status, data: body as T, error: null, code, body };
}

export interface AuthStatus {
  authenticated: boolean;
  user: { name: string; email: string } | null;
  githubConnected: boolean;
  githubUser: string | null;
  supabaseConnected: boolean;
  /** Contract 8: true for emails in the API's ADMIN_EMAILS list. */
  isAdmin?: boolean;
}

/** Returns the auth status, or null when the API cannot be reached / the call was aborted. */
export async function fetchAuthStatus(signal?: AbortSignal): Promise<AuthStatus | null> {
  const res = await apiFetch<AuthStatus>("/api/auth/status", { signal });
  if (!res.ok || !res.data || typeof res.data !== "object") return null;
  return res.data;
}
