import { Hono, type Context } from "hono";
import { getAccountUsageSummary } from "../infra/credits";
import {
  clearSession,
  consumeOAuthState,
  getSession,
  saveSession,
  setOAuthState,
} from "../infra/session";

export const authRoute = new Hono();

const webOrigin = () => process.env.WEB_ORIGIN ?? "http://localhost:3000";
const apiOrigin = () => process.env.API_ORIGIN ?? "http://localhost:4000";

async function authStatusHandler(c: Context) {
  const session = await getSession(c);
  const usage = session.googleUser
    ? await getAccountUsageSummary(session.googleUser.email).catch(() => null)
    : null;

  return c.json({
    authenticated: Boolean(session.googleUser),
    user: session.googleUser ?? null,
    githubConnected: Boolean(session.githubToken),
    githubUser: session.githubUser ?? null,
    supabaseConnected: Boolean(session.supabaseToken),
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
    return c.redirect(`${webOrigin()}/?auth_error=google_state`);
  }
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!code || !clientId || !clientSecret) {
    return c.redirect(`${webOrigin()}/?auth_error=google_config`);
  }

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
    return c.redirect(`${webOrigin()}/?auth_error=google_token`);
  }

  const userRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    signal: AbortSignal.timeout(15_000),
  });
  const profile = (await userRes.json()) as {
    id?: string;
    email?: string;
    name?: string;
    picture?: string;
  };

  if (!profile.email) {
    return c.redirect(`${webOrigin()}/?auth_error=google_profile`);
  }

  const current = await getSession(c);
  await saveSession(c, {
    ...current,
    googleUser: {
      id: profile.id ?? profile.email,
      email: profile.email,
      name: profile.name ?? profile.email.split("@")[0],
      avatar: profile.picture,
    },
  });

  return c.redirect(`${webOrigin()}${stateCheck.returnTo ?? "/dashboard"}`);
});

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
  url.searchParams.set("scope", "repo read:user");
  url.searchParams.set("state", state);
  return c.redirect(url.toString());
});

authRoute.get("/github/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");
  const stateCheck = consumeOAuthState(c, "github", state);
  if (!stateCheck.valid) {
    return c.redirect(`${webOrigin()}/dashboard?auth_error=github_state`);
  }
  const clientId = process.env.GITHUB_CLIENT_ID;
  const clientSecret = process.env.GITHUB_CLIENT_SECRET;
  if (!code || !clientId || !clientSecret) {
    return c.redirect(`${webOrigin()}/dashboard?auth_error=github_config`);
  }

  const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
    signal: AbortSignal.timeout(15_000),
  });
  const tokenJson = (await tokenRes.json()) as { access_token?: string };
  if (!tokenJson.access_token) {
    return c.redirect(`${webOrigin()}/dashboard?auth_error=github_token`);
  }

  const userRes = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${tokenJson.access_token}`,
      "User-Agent": "next-amber",
    },
    signal: AbortSignal.timeout(15_000),
  });
  const userJson = (await userRes.json()) as { login?: string };

  const current = await getSession(c);
  await saveSession(c, {
    ...current,
    githubToken: tokenJson.access_token,
    githubUser: userJson.login,
  });

  return c.redirect(`${webOrigin()}${stateCheck.returnTo ?? "/dashboard"}`);
});

// Supabase OAuth (Management API)
authRoute.get("/supabase", (c) => {
  const clientId = process.env.SUPABASE_CLIENT_ID;
  if (!clientId) {
    return c.json({ error: "SUPABASE_CLIENT_ID not configured" }, 500);
  }
  const redirectUri = `${apiOrigin()}/api/auth/supabase/callback`;
  const state = setOAuthState(c, "supabase", c.req.query("returnTo"));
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
  if (!stateCheck.valid) {
    return c.redirect(`${webOrigin()}/dashboard?auth_error=supabase_state`);
  }
  const clientId = process.env.SUPABASE_CLIENT_ID;
  const clientSecret = process.env.SUPABASE_CLIENT_SECRET;
  if (!code || !clientId || !clientSecret) {
    return c.redirect(`${webOrigin()}/dashboard?auth_error=supabase_config`);
  }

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
  const tokenJson = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!tokenJson.access_token) {
    return c.redirect(`${webOrigin()}/dashboard?auth_error=supabase_token`);
  }

  const current = await getSession(c);
  await saveSession(c, {
    ...current,
    supabaseToken: tokenJson.access_token,
    supabaseRefreshToken: tokenJson.refresh_token ?? current.supabaseRefreshToken,
    supabaseExpiresAt: tokenJson.expires_in
      ? Date.now() + tokenJson.expires_in * 1000
      : undefined,
  });
  return c.redirect(`${webOrigin()}${stateCheck.returnTo ?? "/dashboard"}`);
});
