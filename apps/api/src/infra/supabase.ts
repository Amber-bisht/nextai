import { isIP } from "node:net";
import { Pool, type PoolConfig } from "pg";
import {
  analyzeSqlSafety,
  isValidSupabaseProjectRef,
  redactConnectionSecrets,
  requiresSqlConfirmation,
  resolveSafePostgresTarget,
} from "../harness/guardrails";

const SUPABASE_API = "https://api.supabase.com/v1";

function assertProjectRef(projectRef: string): string {
  if (!isValidSupabaseProjectRef(projectRef)) {
    throw new Error("Invalid Supabase project ref (expected 20 lowercase letters/digits).");
  }
  return projectRef;
}

const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const REGION_RE = /^[a-z0-9-]{2,32}$/;

export interface SupabaseProject {
  id: string;
  name: string;
  region: string;
  organization_id: string;
  status: string;
}

export interface SupabaseOrg {
  id: string;
  name: string;
}

export interface SupabasePoolerConfig {
  db_host?: string;
  db_port?: number;
  db_user?: string;
  db_name?: string;
  pool_mode?: string;
  connectionString?: string;
}

async function supaFetch<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${SUPABASE_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...init?.headers,
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const err = await res.text().catch(() => "");
    throw new Error(`Supabase API ${path} failed (${res.status}): ${err.slice(0, 300)}`);
  }
  return res.json() as Promise<T>;
}

export function listSupabaseProjects(token: string): Promise<SupabaseProject[]> {
  return supaFetch<SupabaseProject[]>(token, "/projects");
}

export async function getSupabaseProject(token: string, projectRef: string): Promise<SupabaseProject> {
  return supaFetch<SupabaseProject>(token, `/projects/${assertProjectRef(projectRef)}`);
}

export async function waitForSupabaseProjectReady(
  token: string,
  projectRef: string,
  maxWaitMs = 90_000,
): Promise<SupabaseProject> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const proj = await getSupabaseProject(token, projectRef);
    if (proj.status === "ACTIVE_HEALTHY") {
      return proj;
    }
    if (proj.status === "INACTIVE" || proj.status === "REMOVE_FAILED") {
      throw new Error(`Supabase project ${projectRef} is in non-ready state: ${proj.status}`);
    }
    await Bun.sleep(3_000);
  }
  throw new Error(`Timed out waiting for Supabase project ${projectRef} to become ACTIVE_HEALTHY.`);
}

export function listSupabaseOrgs(token: string): Promise<SupabaseOrg[]> {
  return supaFetch<SupabaseOrg[]>(token, "/organizations");
}

export function createSupabaseProject(
  token: string,
  params: { name: string; organization_id: string; db_pass: string; region?: string },
): Promise<SupabaseProject> {
  return supaFetch<SupabaseProject>(token, "/projects", {
    method: "POST",
    body: JSON.stringify({
      name: params.name,
      organization_id: params.organization_id,
      db_pass: params.db_pass,
      region: params.region ?? "us-east-1",
      plan: "free",
    }),
  });
}

export async function getSupabaseProjectEnv(
  token: string,
  projectRef: string,
): Promise<{
  NEXT_PUBLIC_SUPABASE_URL: string;
  NEXT_PUBLIC_SUPABASE_ANON_KEY: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
}> {
  assertProjectRef(projectRef);
  let keys: Array<{ name: string; api_key: string }> = [];
  for (let i = 0; i < 3; i++) {
    keys = await supaFetch<Array<{ name: string; api_key: string }>>(
      token,
      `/projects/${projectRef}/api-keys`,
    );
    if (keys.some((k) => k.name === "anon" && k.api_key)) break;
    await Bun.sleep(2_000);
  }

  const anon = keys.find((k) => k.name === "anon")?.api_key ?? "";
  const service = keys.find((k) => k.name === "service_role")?.api_key ?? "";

  if (!anon) {
    throw new Error(`Supabase project ${projectRef} API keys are not ready yet.`);
  }

  return {
    NEXT_PUBLIC_SUPABASE_URL: `https://${projectRef}.supabase.co`,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: anon,
    SUPABASE_SERVICE_ROLE_KEY: service,
  };
}

export async function runSupabaseSql(
  token: string,
  projectRef: string,
  sql: string,
  opts: { allowDestructive?: boolean } = {},
): Promise<unknown> {
  assertProjectRef(projectRef);
  const trimmed = sql.trim();
  if (!trimmed) return { skipped: true };

  if (!opts.allowDestructive && requiresSqlConfirmation(trimmed)) {
    const reasons = analyzeSqlSafety(trimmed).reasons;
    throw new Error(
      `Guardrail: this SQL needs explicit user confirmation before it runs against Supabase (${
        reasons.length > 0 ? reasons.join("; ") : "destructive or non-allowlisted statements"
      }).`,
    );
  }

  return supaFetch<unknown>(token, `/projects/${projectRef}/database/query`, {
    method: "POST",
    body: JSON.stringify({ query: trimmed }),
  });
}

export async function getSupabasePoolerConfig(
  token: string,
  projectRef: string,
): Promise<SupabasePoolerConfig[]> {
  return supaFetch<SupabasePoolerConfig[]>(
    token,
    `/projects/${assertProjectRef(projectRef)}/config/database/pooler`,
  );
}

/**
 * Pooler URLs for a Supabase project. Both require TLS (`sslmode=require`); DATABASE_URL goes through
 * the transaction pooler (`pgbouncer=true`), DIRECT_URL through the session pooler.
 */
export async function buildSupabasePostgresUrls(params: {
  token: string;
  projectRef: string;
  dbPassword: string;
  region?: string;
}): Promise<{ DATABASE_URL: string; DIRECT_URL: string }> {
  assertProjectRef(params.projectRef);
  let poolerHost = "";
  let dbName = "postgres";

  try {
    const configs = await getSupabasePoolerConfig(params.token, params.projectRef);
    const primary = configs.find((c) => c.db_host) ?? configs[0];
    if (primary?.db_host) {
      poolerHost = primary.db_host;
      if (primary.db_name && /^[A-Za-z0-9_-]{1,63}$/.test(primary.db_name)) dbName = primary.db_name;
    } else if (primary?.connectionString) {
      const m = primary.connectionString.match(/@([^:/]+):/);
      if (m?.[1]) poolerHost = m[1];
    }
  } catch {
    // Fallback below using project region
  }
  if (poolerHost && !HOSTNAME_RE.test(poolerHost)) poolerHost = "";

  if (!poolerHost) {
    const proj = await getSupabaseProject(params.token, params.projectRef).catch(() => null);
    const rawRegion = params.region ?? proj?.region ?? "us-east-1";
    const region = REGION_RE.test(rawRegion) ? rawRegion : "us-east-1";
    poolerHost = `aws-0-${region}.pooler.supabase.com`;
  }

  const encodedPass = encodeURIComponent(params.dbPassword);
  const user = `postgres.${params.projectRef}`;
  return {
    DATABASE_URL: `postgresql://${user}:${encodedPass}@${poolerHost}:6543/${dbName}?pgbouncer=true&sslmode=require`,
    DIRECT_URL: `postgresql://${user}:${encodedPass}@${poolerHost}:5432/${dbName}?sslmode=require`,
  };
}

/**
 * Everything a sandbox needs to talk to the user's Supabase project: API URL and keys, plus the
 * pooler URLs when the database password is known. Used on first build and on rehydrate.
 */
export async function fetchSupabaseRuntimeEnv(params: {
  token: string;
  projectRef: string;
  dbPassword?: string;
  region?: string;
}): Promise<Record<string, string>> {
  assertProjectRef(params.projectRef);
  const env: Record<string, string> = {
    ...(await getSupabaseProjectEnv(params.token, params.projectRef)),
  };
  if (params.dbPassword) {
    Object.assign(
      env,
      await buildSupabasePostgresUrls({
        token: params.token,
        projectRef: params.projectRef,
        dbPassword: params.dbPassword,
        region: params.region,
      }),
    );
  }
  return env;
}

/**
 * Pool configs to try, in order, for a vetted target. Connects to the resolved address (no second
 * DNS lookup). TLS follows libpq `sslmode=require`: encrypted, SNI = hostname, certificate not
 * verified. Plain TCP only when the URL says `sslmode=disable`. No connection string is passed,
 * because a `sslmode` inside it would override the explicit `ssl` options.
 */
export function buildPostgresPoolConfigs(target: {
  url: string;
  hostname: string;
  address: string;
  port: number;
}): { tls: PoolConfig; plain: PoolConfig; sslDisabled: boolean } {
  const parsed = new URL(target.url);
  const base: PoolConfig = {
    host: target.address,
    port: target.port,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: decodeURIComponent(parsed.pathname.replace(/^\//, "")) || "postgres",
    max: 1,
    connectionTimeoutMillis: 8_000,
  };
  const tlsOptions: { rejectUnauthorized: false; servername?: string } = { rejectUnauthorized: false };
  if (!isIP(target.hostname)) tlsOptions.servername = target.hostname;
  return {
    tls: { ...base, ssl: tlsOptions },
    plain: { ...base, ssl: false },
    sslDisabled: parsed.searchParams.get("sslmode")?.toLowerCase() === "disable",
  };
}

export function isSslUnsupportedError(message: string): boolean {
  return /does not support ssl|ssl.*not (?:supported|enabled)|server does not support/i.test(message);
}

async function trySelectOne(config: PoolConfig): Promise<void> {
  const pool = new Pool(config);
  try {
    await pool.query("SELECT 1");
  } finally {
    await pool.end().catch(() => {});
  }
}

export async function verifyPostgresConnection(connectionString: string): Promise<void> {
  const target = await resolveSafePostgresTarget(connectionString);
  const configs = buildPostgresPoolConfigs(target);
  try {
    if (configs.sslDisabled) {
      await trySelectOne(configs.plain);
      return;
    }
    try {
      await trySelectOne(configs.tls);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!isSslUnsupportedError(msg)) throw err;
      await trySelectOne(configs.plain);
    }
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    throw new Error(
      `PostgreSQL connection check failed (${redactConnectionSecrets(raw)}). Verify your Supabase database password.`,
    );
  }
}

export async function ensureSupabaseStorageBucket(
  supabaseUrl: string,
  serviceRoleKey: string,
  bucketName: string,
  isPublic = true,
): Promise<void> {
  if (!supabaseUrl || !serviceRoleKey || !bucketName.trim()) return;
  const baseUrl = supabaseUrl.trim().replace(/\/+$/, "");
  const safeBucket = bucketName.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "-");
  const headers = {
    Authorization: `Bearer ${serviceRoleKey}`,
    apikey: serviceRoleKey,
    "Content-Type": "application/json",
  };
  const payload = JSON.stringify({
    id: safeBucket,
    name: safeBucket,
    public: isPublic,
  });

  const res = await fetch(`${baseUrl}/storage/v1/bucket`, {
    method: "POST",
    headers,
    body: payload,
    signal: AbortSignal.timeout(15_000),
  });

  if (res.ok) return;
  const body = res.status === 409 ? "" : await res.text().catch(() => "");
  if (res.status === 409 || body.toLowerCase().includes("already exists")) {
    // A bucket pre-created as private returns 404 NoSuchBucket on /object/public/*.
    // Upgrade existing buckets to public whenever a caller explicitly needs public access.
    if (isPublic) {
      const upd = await fetch(`${baseUrl}/storage/v1/bucket/${encodeURIComponent(safeBucket)}`, {
        method: "PUT",
        headers,
        body: payload,
        signal: AbortSignal.timeout(15_000),
      });
      if (!upd.ok) {
        const updBody = await upd.text().catch(() => "");
        throw new Error(`Supabase Storage bucket "${safeBucket}" update failed (${upd.status}): ${updBody.slice(0, 200)}`);
      }
    }
    return;
  }
  throw new Error(`Supabase Storage bucket "${safeBucket}" failed (${res.status}): ${body.slice(0, 200)}`);
}

export interface SupabaseAuthProvidersStatus {
  email: boolean;
  google: boolean;
  github: boolean;
}

/**
 * Enables and configures Google OAuth on a linked Supabase project via the
 * Supabase Management API (`PATCH /v1/projects/{ref}/config/auth`).
 * Credentials stay strictly server-side here and must not be written into sandbox `.env.local`.
 */
export async function configureSupabaseGoogleOAuth(params: {
  token: string;
  projectRef: string;
  clientId: string;
  clientSecret: string;
}): Promise<void> {
  const safeRef = assertProjectRef(params.projectRef);
  const clientId = params.clientId.trim();
  const clientSecret = params.clientSecret.trim();
  if (!clientId || !clientSecret) {
    throw new Error("Both SUPABASE_GOOGLE_CLIENT_ID and SUPABASE_GOOGLE_CLIENT_SECRET are required.");
  }
  await supaFetch<unknown>(params.token, `/projects/${safeRef}/config/auth`, {
    method: "PATCH",
    body: JSON.stringify({
      external_google_enabled: true,
      external_google_client_id: clientId,
      external_google_secret: clientSecret,
    }),
  });
}

/**
 * Queries the Supabase GoTrue public settings endpoint (`/auth/v1/settings`)
 * to inspect which auth providers are actually enabled live on the project.
 * Returns `null` when URL/anon key are missing or the endpoint cannot be reached.
 */
export async function fetchSupabaseAuthProviders(
  supabaseUrl?: string,
  anonKey?: string,
): Promise<SupabaseAuthProvidersStatus | null> {
  const baseUrl = supabaseUrl?.trim().replace(/\/+$/, "");
  const key = anonKey?.trim();
  if (!baseUrl || !key) return null;
  try {
    const res = await fetch(`${baseUrl}/auth/v1/settings`, {
      method: "GET",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
      },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as {
      external?: Record<string, unknown>;
    } | null;
    const ext = data?.external;
    if (!ext || typeof ext !== "object") return null;
    return {
      email: ext.email !== false,
      google: ext.google === true,
      github: ext.github === true,
    };
  } catch {
    return null;
  }
}

/**
 * Ensures `bucketName` exists as a public Supabase Storage bucket, uploads binary
 * bytes to `objectPath`, and returns the permanent public object URL.
 */
export async function uploadSupabaseStorageObject(params: {
  supabaseUrl: string;
  serviceRoleKey: string;
  bucketName: string;
  objectPath: string;
  data: Buffer;
  contentType: string;
}): Promise<string> {
  const baseUrl = params.supabaseUrl.trim().replace(/\/+$/, "");
  const safeBucket = params.bucketName.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "-");
  if (!baseUrl || !params.serviceRoleKey || !safeBucket) {
    throw new Error("Supabase URL, service role key, and bucket name are required for Storage upload.");
  }

  await ensureSupabaseStorageBucket(baseUrl, params.serviceRoleKey, safeBucket, true);

  const normalizedSegments = params.objectPath
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter((s) => s && s !== "." && s !== "..");
  if (normalizedSegments.length === 0) {
    throw new Error("Invalid Supabase Storage object path.");
  }
  const encodedPath = normalizedSegments.map((s) => encodeURIComponent(s)).join("/");

  const res = await fetch(`${baseUrl}/storage/v1/object/${safeBucket}/${encodedPath}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.serviceRoleKey}`,
      apikey: params.serviceRoleKey,
      "Content-Type": params.contentType,
      "x-upsert": "true",
    },
    body: new Uint8Array(params.data),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`Supabase Storage upload failed (${res.status}): ${errBody.slice(0, 240)}`);
  }

  return `${baseUrl}/storage/v1/object/public/${safeBucket}/${normalizedSegments.join("/")}`;
}

export interface SupabaseOAuthTokens {
  supabaseToken?: string;
  supabaseRefreshToken?: string;
  supabaseExpiresAt?: number;
}

/**
 * Refreshes an expiring Supabase Management API OAuth token.
 * Returns updated tokens when refreshed, or null when refresh is unneeded or fails.
 */
export async function refreshSupabaseOAuthToken(
  tokens: SupabaseOAuthTokens,
): Promise<SupabaseOAuthTokens | null> {
  if (!tokens.supabaseToken || !tokens.supabaseRefreshToken) return null;
  const nearExpiry =
    tokens.supabaseExpiresAt !== undefined && Date.now() >= tokens.supabaseExpiresAt - 60_000;
  if (!nearExpiry) return null;

  const clientId = process.env.SUPABASE_CLIENT_ID;
  const clientSecret = process.env.SUPABASE_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;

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
        refresh_token: tokens.supabaseRefreshToken,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;

    const json = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!json.access_token) return null;

    return {
      supabaseToken: json.access_token,
      supabaseRefreshToken: json.refresh_token ?? tokens.supabaseRefreshToken,
      supabaseExpiresAt: json.expires_in ? Date.now() + json.expires_in * 1000 : undefined,
    };
  } catch {
    return null;
  }
}
