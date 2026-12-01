import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Context } from "hono";
import { decryptJson, encryptJson } from "./crypto";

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
}

interface OAuthStatePayload {
  provider: string;
  nonce: string;
  returnTo?: string;
}

const COOKIE_NAME = "next_amber_session";
const OAUTH_STATE_COOKIE = "next_amber_oauth_state";

export async function getSession(c: Context): Promise<SessionData> {
  const token = getCookie(c, COOKIE_NAME);
  if (!token) return {};
  return (await decryptJson<SessionData>(token)) ?? {};
}

export async function saveSession(c: Context, data: SessionData): Promise<void> {
  const encrypted = await encryptJson(data);
  setCookie(c, COOKIE_NAME, encrypted, {
    httpOnly: true,
    sameSite: "Lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 24 * 7,
  });
}

export function clearSession(c: Context): void {
  deleteCookie(c, COOKIE_NAME, { path: "/" });
}

export function sanitizeReturnTo(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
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
  setCookie(c, OAUTH_STATE_COOKIE, JSON.stringify(payload), {
    httpOnly: true,
    sameSite: "Lax",
    secure: process.env.NODE_ENV === "production",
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
  deleteCookie(c, OAUTH_STATE_COOKIE, { path: "/" });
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
