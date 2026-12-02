import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { decryptJson, encryptJson } from "./crypto";
import { getPrisma, isDatabaseConfigured } from "./db";

export interface GoogleUser {
  id: string;
  email: string;
  name: string;
  avatar?: string;
}

export interface SessionData {
  googleUser?: GoogleUser;
  githubToken?: string;
  githubUser?: string;
  supabaseToken?: string;
  supabaseRefreshToken?: string;
  supabaseExpiresAt?: number;
}

interface SessionCookieEnvelope {
  sid?: string;
  exp: number;
  fallbackData?: SessionData;
}

interface OAuthStatePayload {
  provider: string;
  nonce: string;
  returnTo?: string;
}

const COOKIE_NAME = "next_amber_session";
const OAUTH_STATE_COOKIE = "next_amber_oauth_state";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

function getCookieSecurity(): { sameSite: "Lax" | "None"; secure: boolean } {
  const apiOrigin = process.env.API_ORIGIN ?? "http://localhost:4000";
  const webOrigin = process.env.WEB_ORIGIN ?? "http://localhost:3000";
  let crossOriginHttps = false;
  try {
    const apiUrl = new URL(apiOrigin);
    const webUrl = new URL(webOrigin);
    crossOriginHttps =
      apiUrl.protocol === "https:" &&
      webUrl.protocol === "https:" &&
      apiUrl.hostname !== webUrl.hostname;
  } catch {
    crossOriginHttps = false;
  }

  const secure = process.env.NODE_ENV === "production" || apiOrigin.startsWith("https://");
  return {
    sameSite: crossOriginHttps ? "None" : "Lax",
    secure,
  };
}

export async function getSession(c: Context): Promise<SessionData> {
  const raw = getCookie(c, COOKIE_NAME);
  if (!raw) return {};

  const env = await decryptJson<SessionCookieEnvelope>(raw);
  if (!env || !env.exp || env.exp < Date.now()) {
    return {};
  }

  if (env.sid && isDatabaseConfigured()) {
    try {
      const row = await getPrisma().userSession.findUnique({ where: { id: env.sid } });
      if (!row || row.expiresAt.getTime() < Date.now()) {
        return {};
      }
      const decrypted = await decryptJson<SessionData>(row.data);
      return decrypted ?? {};
    } catch {
      return env.fallbackData ?? {};
    }
  }

  return env.fallbackData ?? {};
}

export async function saveSession(c: Context, data: SessionData): Promise<void> {
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
  let sid: string | undefined;

  const existingRaw = getCookie(c, COOKIE_NAME);
  if (existingRaw) {
    const prevEnv = await decryptJson<SessionCookieEnvelope>(existingRaw);
    sid = prevEnv?.sid;
  }

  let useCookieFallback = !isDatabaseConfigured();
  if (isDatabaseConfigured()) {
    try {
      sid = sid ?? `sess-${crypto.randomUUID()}`;
      const encryptedPayload = await encryptJson(data);
      await getPrisma().userSession.upsert({
        where: { id: sid },
        create: {
          id: sid,
          email: data.googleUser?.email ?? null,
          data: encryptedPayload,
          expiresAt,
        },
        update: {
          email: data.googleUser?.email ?? null,
          data: encryptedPayload,
          expiresAt,
        },
      });
    } catch {
      useCookieFallback = true;
    }
  }

  const envelope: SessionCookieEnvelope = useCookieFallback
    ? { exp: expiresAt.getTime(), fallbackData: data }
    : { sid, exp: expiresAt.getTime() };

  const token = await encryptJson(envelope);
  const { sameSite, secure } = getCookieSecurity();
  setCookie(c, COOKIE_NAME, token, {
    httpOnly: true,
    sameSite,
    secure,
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
}

export async function clearSession(c: Context): Promise<void> {
  const raw = getCookie(c, COOKIE_NAME);
  if (raw && isDatabaseConfigured()) {
    const env = await decryptJson<SessionCookieEnvelope>(raw);
    if (env?.sid) {
      await getPrisma().userSession.deleteMany({ where: { id: env.sid } }).catch(() => {});
    }
  }
  const { sameSite, secure } = getCookieSecurity();
  deleteCookie(c, COOKIE_NAME, { path: "/", sameSite, secure });
}

/**
 * Refreshes the user's Supabase Management API OAuth token if expired or expiring soon.
 */
export async function getValidSupabaseToken(c: Context): Promise<string | undefined> {
  const session = await getSession(c);
  if (!session.supabaseToken) return undefined;

  const nearExpiry =
    session.supabaseExpiresAt !== undefined && Date.now() >= session.supabaseExpiresAt - 60_000;
  if (!nearExpiry || !session.supabaseRefreshToken) {
    return session.supabaseToken;
  }

  const clientId = process.env.SUPABASE_CLIENT_ID;
  const clientSecret = process.env.SUPABASE_CLIENT_SECRET;
  if (!clientId || !clientSecret) return session.supabaseToken;

  try {
    const basic = btoa(`${clientId}:${clientSecret}`);
    const res = await fetch("https://api.supabase.com/v1/oauth/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: session.supabaseRefreshToken,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return session.supabaseToken;

    const json = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!json.access_token) return session.supabaseToken;

    const updated: SessionData = {
      ...session,
      supabaseToken: json.access_token,
      supabaseRefreshToken: json.refresh_token ?? session.supabaseRefreshToken,
      supabaseExpiresAt: json.expires_in ? Date.now() + json.expires_in * 1000 : undefined,
    };
    await saveSession(c, updated);
    return updated.supabaseToken;
  } catch {
    return session.supabaseToken;
  }
}

export function sanitizeReturnTo(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\r\n\t\0]/.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

export function setOAuthState(c: Context, provider: string, returnTo?: string): string {
  const nonce = `${provider}:${crypto.randomUUID()}`;
  const payload: OAuthStatePayload = {
    provider,
    nonce,
    returnTo: sanitizeReturnTo(returnTo),
  };
  const { sameSite, secure } = getCookieSecurity();
  setCookie(c, OAUTH_STATE_COOKIE, JSON.stringify(payload), {
    httpOnly: true,
    sameSite,
    secure,
    path: "/",
    maxAge: 60 * 10,
  });
  return nonce;
}

export function consumeOAuthState(
  c: Context,
  provider: string,
  state?: string,
): { valid: boolean; returnTo?: string } {
  const cookieVal = getCookie(c, OAUTH_STATE_COOKIE);
  const { sameSite, secure } = getCookieSecurity();
  deleteCookie(c, OAUTH_STATE_COOKIE, { path: "/", sameSite, secure });
  if (!cookieVal || !state) return { valid: false };
  try {
    const parsed = JSON.parse(cookieVal) as OAuthStatePayload;
    if (
      parsed.provider === provider &&
      parsed.nonce === state &&
      state.startsWith(`${provider}:`)
    ) {
      return { valid: true, returnTo: sanitizeReturnTo(parsed.returnTo) };
    }
    return { valid: false };
  } catch {
    return { valid: false };
  }
}
