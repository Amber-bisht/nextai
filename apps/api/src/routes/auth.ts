import { Hono, type Context } from "hono";
import { getAccountUsageSummary } from "../infra/credits";
import { logStructured } from "../infra/observability";
import { getProjectById, saveProjectSupabaseAuth } from "../infra/projects";
import {
  clearSession,
  consumeOAuthState,
  getSession,
  isAdminEmail,
  saveSession,
  setOAuthState,
  type SessionData,
} from "../infra/session";

export const authRoute = new Hono();

const webOrigin = () => process.env.WEB_ORIGIN ?? "http://localhost:3000";
const apiOrigin = () => process.env.API_ORIGIN ?? "http://localhost:4000";

const DEFAULT_GITHUB_OAUTH_SCOPES = "repo read:user";

/** GitHub OAuth scopes from `GITHUB_OAUTH_SCOPES` (space or comma separated), default `repo read:user`. */
export function getGithubOAuthScopes(): string {
  const raw = process.env.GITHUB_OAUTH_SCOPES?.trim();
  if (!raw) return DEFAULT_GITHUB_OAUTH_SCOPES;
  const scopes = raw.split(/[\s,]+/).filter(Boolean);
  return scopes.length > 0 ? scopes.join(" ") : DEFAULT_GITHUB_OAUTH_SCOPES;
}

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  google_state: "The Google sign-in expired or was started in another tab. Please try again.",
  google_config: "Google sign-in is not configured on this server.",
  google_token: "Google did not return an access token. Please try again.",
  google_profile: "Google did not return an email address for this account.",
  google_unverified_email: "This Google account's email address is not verified. Verify it with Google and try again.",
  google_failed: "Google sign-in failed. Please try again.",
  github_state: "The GitHub connection expired or was started in another tab. Please try again.",
  github_config: "GitHub is not configured on this server.",
  github_token: "GitHub did not return an access token. Please try again.",
  github_failed: "Connecting GitHub failed. Please try again.",
  supabase_state: "The Supabase connection expired or was started in another tab. Please try again.",
  supabase_config: "Supabase is not configured on this server.",
  supabase_token: "Supabase did not return an access token. Please try again.",
  supabase_failed: "Connecting Supabase failed. Please try again.",
  supabase_project: "Connect Supabase from inside a valid project workspace.",
  session_unavailable: "Signed in, but the session could not be saved (database unavailable). Please try again shortly.",
};

/** Redirect to the web app with `auth_error=<code>` and a readable `auth_message`. */
function authErrorRedirect(c: Context, path: string, code: string) {
  const url = new URL(path, webOrigin());
  url.searchParams.set("auth_error", code);
  url.searchParams.set("auth_message", AUTH_ERROR_MESSAGES[code] ?? "Sign-in failed. Please try again.");
  return c.redirect(url.toString());
}

/** `saveSession` throws when the session table write fails; report it instead of a 500. */
async function trySaveSession(c: Context, data: SessionData, provider: string): Promise<boolean> {
  try {
    await saveSession(c, data);
    return true;
  } catch (err) {
    logStructured("error", "auth.session_save_failed", {
      provider,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

async function authStatusHandler(c: Context) {
  const session = await getSession(c);
  const usage = session.googleUser
    ? await getAccountUsageSummary(session.googleUser.email).catch(() => null)
    : null;

  return c.json({
    authenticated: Boolean(session.googleUser),
    user: session.googleUser ?? null,
    isAdmin: isAdminEmail(session.googleUser?.email),
    githubConnected: Boolean(session.githubToken),
    githubUser: session.githubUser ?? null,
    supabaseConnected: false,
    googleConfigured: Boolean(process.env.GOOGLE_CLIENT_ID),
    usage,
  });
}

authRoute.get("/status", authStatusHandler);
authRoute.get("/me", authStatusHandler);

authRoute.get("/usage", async (c) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const summary = await getAccountUsageSummary(session.googleUser.email);
  return c.json(summary);
});

authRoute.post("/logout", async (c) => {
  await clearSession(c);
  return c.json({ ok: true });
});

// Google OAuth
authRoute.get("/google", (c) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) {
    return c.json({ error: "GOOGLE_CLIENT_ID not configured" }, 500);
  }
  const redirectUri = `${apiOrigin()}/api/auth/google/callback`;
  const state = setOAuthState(c, "google", c.req.query("returnTo"));
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("prompt", "select_account");
  url.searchParams.set("state", state);
  return c.redirect(url.toString());
});

authRoute.get("/google/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");
  const stateCheck = consumeOAuthState(c, "google", state);
  if (!stateCheck.valid) {
    return authErrorRedirect(c, "/", "google_state");
  }
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!code || !clientId || !clientSecret) {
    return authErrorRedirect(c, "/", "google_config");
  }

  let profile: GoogleProfile;
  try {
    const redirectUri = `${apiOrigin()}/api/auth/google/callback`;
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
      signal: AbortSignal.timeout(15_000),
    });

    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) {
      return authErrorRedirect(c, "/", "google_token");
    }

    const userRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      signal: AbortSignal.timeout(15_000),
    });
    profile = (await userRes.json()) as GoogleProfile;
  } catch (err) {
    logStructured("warn", "auth.google_failed", { error: err instanceof Error ? err.message : String(err) });
    return authErrorRedirect(c, "/", "google_failed");
  }

  const result = checkGoogleProfile(profile);
  if (!result.ok) {
    return authErrorRedirect(c, "/", result.code);
  }

  const current = await getSession(c);
  const saved = await trySaveSession(
    c,
    {
      ...current,
      googleUser: {
        id: profile.id ?? result.email,
        email: result.email,
        name: profile.name ?? result.email.split("@")[0]!,
        avatar: profile.picture,
      },
    },
    "google",
  );
  if (!saved) {
    return authErrorRedirect(c, "/", "session_unavailable");
  }

  return c.redirect(`${webOrigin()}${stateCheck.returnTo ?? "/dashboard"}`);
});

interface GoogleProfile {
  id?: string;
  email?: string;
  verified_email?: boolean;
  name?: string;
  picture?: string;
}

/** Only a verified Google email may become a session identity (S14). */
export function checkGoogleProfile(
  profile: GoogleProfile,
): { ok: true; email: string } | { ok: false; code: "google_profile" | "google_unverified_email" } {
  const email = profile.email?.trim();
  if (!email) return { ok: false, code: "google_profile" };
  if (profile.verified_email !== true) return { ok: false, code: "google_unverified_email" };
  return { ok: true, email };
}

// GitHub OAuth
authRoute.get("/github", (c) => {
  const clientId = process.env.GITHUB_CLIENT_ID;
  if (!clientId) {
    return c.json({ error: "GITHUB_CLIENT_ID not configured" }, 500);
  }
  const redirectUri = `${apiOrigin()}/api/auth/github/callback`;
  const state = setOAuthState(c, "github", c.req.query("returnTo"));
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", getGithubOAuthScopes());
  url.searchParams.set("state", state);
  return c.redirect(url.toString());
});

authRoute.get("/github/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");
  const stateCheck = consumeOAuthState(c, "github", state);
  if (!stateCheck.valid) {
    return authErrorRedirect(c, "/dashboard", "github_state");
  }
  const clientId = process.env.GITHUB_CLIENT_ID;
  const clientSecret = process.env.GITHUB_CLIENT_SECRET;
  if (!code || !clientId || !clientSecret) {
    return authErrorRedirect(c, "/dashboard", "github_config");
  }

  let accessToken: string;
  let login: string | undefined;
  try {
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
      signal: AbortSignal.timeout(15_000),
    });
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) {
      return authErrorRedirect(c, "/dashboard", "github_token");
    }
    accessToken = tokenJson.access_token;

    const userRes = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": "nextai",
      },
      signal: AbortSignal.timeout(15_000),
    });
    login = ((await userRes.json()) as { login?: string }).login;
  } catch (err) {
    logStructured("warn", "auth.github_failed", { error: err instanceof Error ? err.message : String(err) });
    return authErrorRedirect(c, "/dashboard", "github_failed");
  }

  const current = await getSession(c);
  const saved = await trySaveSession(
    c,
    { ...current, githubToken: accessToken, githubUser: login },
    "github",
  );
  if (!saved) {
    return authErrorRedirect(c, "/dashboard", "session_unavailable");
  }

  return c.redirect(`${webOrigin()}${stateCheck.returnTo ?? "/dashboard"}`);
});

// Supabase OAuth (Management API — scoped per project)
authRoute.get("/supabase", async (c) => {
  const clientId = process.env.SUPABASE_CLIENT_ID;
  if (!clientId) {
    return c.json({ error: "SUPABASE_CLIENT_ID not configured" }, 500);
  }
  const session = await getSession(c);
  const projectId = c.req.query("projectId")?.trim();
  if (!session.googleUser || !projectId) {
    return authErrorRedirect(c, "/dashboard", "supabase_project");
  }
  const project = await getProjectById(projectId);
  if (!project || project.ownerEmail !== session.googleUser.email) {
    return authErrorRedirect(c, "/dashboard", "supabase_project");
  }

  const redirectUri = `${apiOrigin()}/api/auth/supabase/callback`;
  const returnTo = c.req.query("returnTo") ?? `/workspace/${projectId}`;
  const state = setOAuthState(c, "supabase", returnTo, projectId);
  const url = new URL("https://api.supabase.com/v1/oauth/authorize");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  return c.redirect(url.toString());
});

authRoute.get("/supabase/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");
  const stateCheck = consumeOAuthState(c, "supabase", state);
  const projectId = stateCheck.projectId;
  const fallbackPath = projectId ? `/workspace/${projectId}` : "/dashboard";
  if (!stateCheck.valid || !projectId) {
    return authErrorRedirect(c, fallbackPath, "supabase_state");
  }
  const clientId = process.env.SUPABASE_CLIENT_ID;
  const clientSecret = process.env.SUPABASE_CLIENT_SECRET;
  if (!code || !clientId || !clientSecret) {
    return authErrorRedirect(c, fallbackPath, "supabase_config");
  }

  let tokenJson: { access_token?: string; refresh_token?: string; expires_in?: number };
  try {
    const redirectUri = `${apiOrigin()}/api/auth/supabase/callback`;
    const basic = btoa(`${clientId}:${clientSecret}`);
    const tokenRes = await fetch("https://api.supabase.com/v1/oauth/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    tokenJson = (await tokenRes.json()) as typeof tokenJson;
  } catch (err) {
    logStructured("warn", "auth.supabase_failed", { error: err instanceof Error ? err.message : String(err) });
    return authErrorRedirect(c, fallbackPath, "supabase_failed");
  }
  if (!tokenJson.access_token) {
    return authErrorRedirect(c, fallbackPath, "supabase_token");
  }

  const current = await getSession(c);
  if (!current.googleUser) {
    return authErrorRedirect(c, "/dashboard", "supabase_state");
  }
  let saved = false;
  try {
    saved = await saveProjectSupabaseAuth(projectId, current.googleUser.email, {
      supabaseToken: tokenJson.access_token,
      supabaseRefreshToken: tokenJson.refresh_token,
      supabaseExpiresAt: tokenJson.expires_in
        ? Date.now() + tokenJson.expires_in * 1000
        : undefined,
    });
  } catch (err) {
    logStructured("error", "auth.project_supabase_save_failed", {
      projectId,
      error: err instanceof Error ? err.message : String(err),
    });
    return authErrorRedirect(c, fallbackPath, "session_unavailable");
  }
  if (!saved) {
    return authErrorRedirect(c, "/dashboard", "supabase_project");
  }
  return c.redirect(`${webOrigin()}${stateCheck.returnTo ?? `/workspace/${projectId}`}`);
});
