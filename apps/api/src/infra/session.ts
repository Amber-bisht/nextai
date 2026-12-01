import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Context } from "hono";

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

const COOKIE_NAME = "next_amber_session";
const OAUTH_STATE_COOKIE = "next_amber_oauth_state";

async function deriveKey(): Promise<CryptoKey> {
  const secret = process.env.SESSION_SECRET;
  if (process.env.NODE_ENV === "production" && (!secret || secret.length < 16)) {
    throw new Error("SESSION_SECRET (>= 16 chars) is required in production.");
  }
  const effective = secret ?? "dev-only-insecure-secret-change-me";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(effective));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function getSession(c: Context): Promise<SessionData> {
  const token = getCookie(c, COOKIE_NAME);
  if (!token) return {};

  try {
    const [ivB64, dataB64] = token.split(".");
    if (!ivB64 || !dataB64) return {};
    const iv = Uint8Array.from(atob(ivB64), (ch) => ch.charCodeAt(0));
    const ciphertext = Uint8Array.from(atob(dataB64), (ch) => ch.charCodeAt(0));
    const key = await deriveKey();
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    return JSON.parse(new TextDecoder().decode(plainBuf)) as SessionData;
  } catch {
    return {};
  }
}

export async function saveSession(c: Context, data: SessionData): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey();
  const encoded = new TextEncoder().encode(JSON.stringify(data));
  const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);

  const ivB64 = btoa(String.fromCharCode(...iv));
  const dataB64 = btoa(String.fromCharCode(...new Uint8Array(cipherBuf)));

  setCookie(c, COOKIE_NAME, `${ivB64}.${dataB64}`, {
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

export function setOAuthState(c: Context, provider: string): string {
  const state = `${provider}:${crypto.randomUUID()}`;
  setCookie(c, OAUTH_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: "Lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 10,
  });
  return state;
}

export function verifyOAuthState(c: Context, provider: string, state?: string): boolean {
  const cookieVal = getCookie(c, OAUTH_STATE_COOKIE);
  deleteCookie(c, OAUTH_STATE_COOKIE, { path: "/" });
  if (!cookieVal || !state) return false;
  return cookieVal === state && state.startsWith(`${provider}:`);
}
