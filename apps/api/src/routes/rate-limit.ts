import type { Context, MiddlewareHandler } from "hono";
import { getSession } from "../infra/session";

const DEFAULT_WRITES_PER_MIN = 30;
const WINDOW_MS = 60_000;
const MAX_TRACKED_KEYS = 10_000;

interface Bucket {
  windowStart: number;
  count: number;
}

export function getWriteRateLimitPerMinute(): number {
  const raw = process.env.RATE_LIMIT_WRITES_PER_MIN?.trim();
  if (!raw) return DEFAULT_WRITES_PER_MIN;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.floor(parsed) : DEFAULT_WRITES_PER_MIN;
}

function clientIp(c: Context): string {
  const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  const realIp = c.req.header("x-real-ip")?.trim();
  if (realIp) return realIp;
  const server = (c.env as { requestIP?: (req: Request) => { address?: string } | null } | undefined)
    ?.requestIP;
  try {
    const addr = typeof server === "function" ? server(c.req.raw)?.address : undefined;
    if (addr) return addr;
  } catch {
    // Not running under Bun.serve (tests); fall through.
  }
  return "unknown";
}

/**
 * In-memory fixed-window limit on write requests (non GET/HEAD/OPTIONS), keyed by the signed-in
 * user's email, else by client IP. Single-replica by design, like the rest of the run state.
 * `RATE_LIMIT_WRITES_PER_MIN` <= 0 disables it.
 */
export function createWriteRateLimiter(opts: { skip?: (c: Context) => boolean } = {}): {
  middleware: MiddlewareHandler;
  reset: () => void;
} {
  const buckets = new Map<string, Bucket>();

  const prune = (now: number) => {
    if (buckets.size < MAX_TRACKED_KEYS) return;
    for (const [key, b] of buckets) {
      if (now - b.windowStart >= WINDOW_MS) buckets.delete(key);
    }
  };

  const middleware: MiddlewareHandler = async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS" || opts.skip?.(c)) {
      return next();
    }
    const limit = getWriteRateLimitPerMinute();
    if (limit <= 0) return next();

    const session = await getSession(c).catch(() => ({}) as Awaited<ReturnType<typeof getSession>>);
    const email = session.googleUser?.email?.toLowerCase();
    const key = email ? `user:${email}` : `ip:${clientIp(c)}`;
    const now = Date.now();
    prune(now);

    let bucket = buckets.get(key);
    if (!bucket || now - bucket.windowStart >= WINDOW_MS) {
      bucket = { windowStart: now, count: 0 };
      buckets.set(key, bucket);
    }
    if (bucket.count >= limit) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.windowStart + WINDOW_MS - now) / 1000));
      c.header("Retry-After", String(retryAfterSec));
      return c.json(
        {
          error: `Too many requests: at most ${limit} changes per minute. Try again in ${retryAfterSec} s.`,
          code: "RATE_LIMITED",
          retryAfterSeconds: retryAfterSec,
        },
        429,
      );
    }
    bucket.count += 1;
    return next();
  };

  return { middleware, reset: () => buckets.clear() };
}
