import { afterEach, describe, expect, test } from "bun:test";
import { computeRemoteDeletions, createRepoAndPush, pushFilesToExistingRepoUrl } from "../infra/github";
import {
  buildPostgresPoolConfigs,
  buildSupabasePostgresUrls,
  configureSupabaseGoogleOAuth,
  fetchSupabaseAuthProviders,
  fetchSupabaseRuntimeEnv,
  getSupabaseProject,
  isSslUnsupportedError,
  runSupabaseSql,
} from "../infra/supabase";

const REF = "abcdefghijklmnopqrst";
const originalFetch = globalThis.fetch;

interface Recorded {
  method: string;
  url: string;
  body?: unknown;
}

function stubFetch(handler: (req: Recorded) => unknown): Recorded[] {
  const calls: Recorded[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rec: Recorded = {
      method: init?.method ?? "GET",
      url,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(rec);
    const out = handler(rec);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out ?? {}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return calls;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("infra/github", () => {
  test("computeRemoteDeletions only removes generator-managed files missing from the push", () => {
    const remote = [
      { path: "README.md", mode: "100644", type: "blob" },
      { path: "LICENSE", mode: "100644", type: "blob" },
      { path: ".github/workflows/ci.yml", mode: "100644", type: "blob" },
      { path: "src", mode: "040000", type: "tree" },
      { path: "src/app/page.tsx", mode: "100644", type: "blob" },
      { path: "src/app/removed.tsx", mode: "100644", type: "blob" },
      { path: "prisma/old.prisma", mode: "100644", type: "blob" },
      { path: "public/old.png", mode: "100644", type: "blob" },
      { path: "supabase/migrations/001_init.sql", mode: "100644", type: "blob" },
      { path: "srcfoo.txt", mode: "100644", type: "blob" },
    ];
    const pushed = ["src/app/page.tsx", "supabase/migrations/001_init.sql", "package.json"];
    expect(computeRemoteDeletions(remote, pushed).map((e) => e.path)).toEqual([
      "src/app/removed.tsx",
      "prisma/old.prisma",
      "public/old.png",
    ]);
  });

  test("push sends explicit deletions on top of base_tree and creates private repos by default", async () => {
    const calls = stubFetch((req) => {
      if (req.url.endsWith("/user/repos")) {
        return { full_name: "me/app", html_url: "https://github.com/me/app", default_branch: "main" };
      }
      if (req.url.includes("/git/ref/heads/main")) return { object: { sha: "parent-sha" } };
      if (req.url.includes("/git/commits/parent-sha")) return { tree: { sha: "tree-sha" } };
      if (req.url.includes("/git/trees/tree-sha?recursive=1")) {
        return {
          tree: [
            { path: "README.md", mode: "100644", type: "blob", sha: "r" },
            { path: "src/app/page.tsx", mode: "100644", type: "blob", sha: "p" },
            { path: "src/app/deleted.tsx", mode: "100644", type: "blob", sha: "d" },
          ],
        };
      }
      if (req.url.endsWith("/git/blobs")) return { sha: "blob-sha" };
      if (req.url.endsWith("/git/trees")) return { sha: "new-tree" };
      if (req.url.endsWith("/git/commits")) return { sha: "new-commit" };
      return {};
    });

    const res = await createRepoAndPush({
      token: "gh-token",
      repoName: "app",
      files: [
        { path: "src/app/page.tsx", content: "export default 1;" },
        { path: "public/logo.png", content: "iVBORw0KGgo=", encoding: "base64" },
      ],
    });
    expect(res.fullName).toBe("me/app");

    const create = calls.find((c) => c.url.endsWith("/user/repos"))!;
    expect((create.body as { private: boolean }).private).toBe(true);

    const treePost = calls.find((c) => c.method === "POST" && c.url.endsWith("/git/trees"))!;
    const body = treePost.body as { base_tree: string; tree: Array<{ path: string; mode?: string; type?: string; sha?: string | null }> };
    expect(body.base_tree).toBe("tree-sha");
    expect(body.tree).toContainEqual({ path: "src/app/deleted.tsx", mode: "100644", type: "blob", sha: null });
    expect(body.tree.some((e) => e.path === "README.md")).toBe(false);
    expect(body.tree.find((e) => e.path === "public/logo.png")?.sha).toBe("blob-sha");

    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.url).toContain("/git/refs/heads/main");
  });

  test("pushFilesToExistingRepoUrl also deletes stale managed files", async () => {
    const calls = stubFetch((req) => {
      if (req.url.endsWith("/repos/me/app")) {
        return { default_branch: "main", html_url: "https://github.com/me/app" };
      }
      if (req.url.includes("/git/ref/heads/main")) return { object: { sha: "p1" } };
      if (req.url.includes("/git/commits/p1")) return { tree: { sha: "t1" } };
      if (req.url.includes("/git/trees/t1?recursive=1")) {
        return { tree: [{ path: "prisma/schema.prisma", mode: "100644", type: "blob" }] };
      }
      return { sha: "x" };
    });
    await pushFilesToExistingRepoUrl({
      token: "t",
      repoUrl: "https://github.com/me/app",
      files: [{ path: "src/app/page.tsx", content: "x" }],
    });
    const treePost = calls.find((c) => c.method === "POST" && c.url.endsWith("/git/trees"))!;
    expect((treePost.body as { tree: Array<{ path: string; mode?: string; type?: string; sha?: null }> }).tree).toContainEqual({
      path: "prisma/schema.prisma",
      mode: "100644",
      type: "blob",
      sha: null,
    });
  });
});

describe("infra/supabase", () => {
  test("generated database URLs require TLS and keep pgbouncer on the pooled URL", async () => {
    stubFetch((req) => {
      if (req.url.endsWith(`/projects/${REF}/config/database/pooler`)) {
        return [{ db_host: "aws-1-eu-west-1.pooler.supabase.com", db_name: "postgres" }];
      }
      return {};
    });
    const urls = await buildSupabasePostgresUrls({ token: "t", projectRef: REF, dbPassword: "p@ss word" });
    expect(urls.DATABASE_URL).toBe(
      `postgresql://postgres.${REF}:p%40ss%20word@aws-1-eu-west-1.pooler.supabase.com:6543/postgres?pgbouncer=true&sslmode=require`,
    );
    expect(urls.DIRECT_URL).toBe(
      `postgresql://postgres.${REF}:p%40ss%20word@aws-1-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=require`,
    );
  });

  test("pooler host from the API is validated; fallback uses the project region", async () => {
    stubFetch((req) => {
      if (req.url.endsWith("/config/database/pooler")) return [{ db_host: "evil.com/x?y=@" }];
      if (req.url.endsWith(`/projects/${REF}`)) return { id: REF, region: "ap-south-1" };
      return {};
    });
    const urls = await buildSupabasePostgresUrls({ token: "t", projectRef: REF, dbPassword: "pw" });
    expect(urls.DIRECT_URL).toContain("@aws-0-ap-south-1.pooler.supabase.com:5432/");
  });

  test("fetchSupabaseRuntimeEnv returns API keys and, with a password, both database URLs", async () => {
    stubFetch((req) => {
      if (req.url.endsWith(`/projects/${REF}/api-keys`)) {
        return [
          { name: "anon", api_key: "anon-key" },
          { name: "service_role", api_key: "service-key" },
        ];
      }
      if (req.url.endsWith("/config/database/pooler")) return [{ db_host: "aws-0-us-east-1.pooler.supabase.com" }];
      return {};
    });
    const withoutDb = await fetchSupabaseRuntimeEnv({ token: "t", projectRef: REF });
    expect(withoutDb).toEqual({
      NEXT_PUBLIC_SUPABASE_URL: `https://${REF}.supabase.co`,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-key",
      SUPABASE_SERVICE_ROLE_KEY: "service-key",
    });
    const withDb = await fetchSupabaseRuntimeEnv({ token: "t", projectRef: REF, dbPassword: "pw" });
    expect(withDb.DATABASE_URL).toContain("sslmode=require");
    expect(withDb.DATABASE_URL).toContain("pgbouncer=true");
    expect(withDb.DIRECT_URL).toContain(":5432/postgres?sslmode=require");
  });

  test("invalid project refs never reach a URL", async () => {
    const calls = stubFetch(() => ({}));
    for (const bad of ["../../v1/organizations", "ABCDEFGHIJKLMNOPQRST", "short", `${REF}/x`]) {
      await expect(getSupabaseProject("t", bad)).rejects.toThrow(/project ref/);
      await expect(runSupabaseSql("t", bad, "select 1")).rejects.toThrow(/project ref/);
      await expect(fetchSupabaseRuntimeEnv({ token: "t", projectRef: bad })).rejects.toThrow(/project ref/);
      await expect(
        buildSupabasePostgresUrls({ token: "t", projectRef: bad, dbPassword: "pw" }),
      ).rejects.toThrow(/project ref/);
    }
    expect(calls.length).toBe(0);
  });

  test("runSupabaseSql blocks what the statement-level analyzer flags unless confirmed", async () => {
    const calls = stubFetch(() => ({ ok: true }));
    for (const sql of [
      "ALTER TABLE todos DROP COLUMN title;",
      "DROP/**/TABLE todos;",
      "DELETE FROM todos WHERE true;",
      "GRANT ALL ON todos TO anon;",
    ]) {
      await expect(runSupabaseSql("t", REF, sql)).rejects.toThrow(/confirmation/);
    }
    expect(calls.length).toBe(0);

    await runSupabaseSql("t", REF, "CREATE TABLE IF NOT EXISTS todos (id uuid primary key);");
    await runSupabaseSql("t", REF, "DROP TABLE todos;", { allowDestructive: true });
    expect(calls.length).toBe(2);
    expect(calls[0]!.url).toBe(`https://api.supabase.com/v1/projects/${REF}/database/query`);
  });

  test("pool configs connect to the resolved address with TLS + SNI and no connection string", () => {
    const configs = buildPostgresPoolConfigs({
      url: "postgresql://postgres.x:p%40w@db.example.com:6543/app?sslmode=require&pgbouncer=true",
      hostname: "db.example.com",
      address: "203.0.113.10",
      port: 6543,
    });
    expect(configs.sslDisabled).toBe(false);
    expect(configs.tls).toMatchObject({
      host: "203.0.113.10",
      port: 6543,
      user: "postgres.x",
      password: "p@w",
      database: "app",
      ssl: { rejectUnauthorized: false, servername: "db.example.com" },
    });
    expect((configs.tls as { connectionString?: string }).connectionString).toBeUndefined();
    expect(configs.plain.ssl).toBe(false);

    const ipTarget = buildPostgresPoolConfigs({
      url: "postgresql://u:p@203.0.113.5/postgres?sslmode=disable",
      hostname: "203.0.113.5",
      address: "203.0.113.5",
      port: 5432,
    });
    expect(ipTarget.sslDisabled).toBe(true);
    expect((ipTarget.tls.ssl as { servername?: string }).servername).toBeUndefined();

    expect(isSslUnsupportedError("The server does not support SSL connections")).toBe(true);
    expect(isSslUnsupportedError("password authentication failed for user")).toBe(false);
  });

  test("configureSupabaseGoogleOAuth sends PATCH /projects/:ref/config/auth", async () => {
    const calls = stubFetch(() => ({ external_google_enabled: true }));
    await configureSupabaseGoogleOAuth({
      token: "sbp_tok",
      projectRef: REF,
      clientId: "123.apps.googleusercontent.com",
      clientSecret: "GOCSPX-secret",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("PATCH");
    expect(calls[0]!.url).toBe(`https://api.supabase.com/v1/projects/${REF}/config/auth`);
    expect(calls[0]!.body).toEqual({
      external_google_enabled: true,
      external_google_client_id: "123.apps.googleusercontent.com",
      external_google_secret: "GOCSPX-secret",
    });
  });

  test("fetchSupabaseAuthProviders resolves live enabled providers and handles failures cleanly", async () => {
    stubFetch((req) => {
      expect(req.url).toBe(`https://${REF}.supabase.co/auth/v1/settings`);
      return { external: { email: true, google: false, github: true } };
    });
    expect(await fetchSupabaseAuthProviders(`https://${REF}.supabase.co/`, "anon-k")).toEqual({
      email: true,
      google: false,
      github: true,
    });

    stubFetch(() => new Response("error", { status: 500 }));
    expect(await fetchSupabaseAuthProviders(`https://${REF}.supabase.co`, "anon-k")).toBeNull();
    expect(await fetchSupabaseAuthProviders("", "anon-k")).toBeNull();
  });
});
