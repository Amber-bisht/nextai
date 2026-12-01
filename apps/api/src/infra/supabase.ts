const SUPABASE_API = "https://api.supabase.com/v1";

const DESTRUCTIVE_SQL_CHECK_RE =
  /\b(DROP\s+(?:DATABASE|SCHEMA|TABLE)\b|TRUNCATE\s+(?:TABLE\s+)?[A-Za-z0-9_."]+|DELETE\s+FROM\s+[A-Za-z0-9_."]+\s*(?:;|$))/i;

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

export function getSupabaseProject(token: string, projectRef: string): Promise<SupabaseProject> {
  return supaFetch<SupabaseProject>(token, `/projects/${projectRef}`);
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
  const trimmed = sql.trim();
  if (!trimmed) return { skipped: true };

  if (!opts.allowDestructive && DESTRUCTIVE_SQL_CHECK_RE.test(trimmed)) {
    throw new Error(
      "Guardrail: Destructive SQL (DROP/TRUNCATE/unguarded DELETE) requires explicit user confirmation before executing against Supabase.",
    );
  }

  return supaFetch<unknown>(token, `/projects/${projectRef}/database/query`, {
    method: "POST",
    body: JSON.stringify({ query: trimmed }),
  });
}
