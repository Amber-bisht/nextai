import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { Hono } from "hono";
import {
  assertSessionSecretConfigured,
  decryptJson,
  encryptJson,
  isPlaceholderSecret,
} from "../infra/crypto";
import { setPrismaClientForTests } from "../infra/db";
import {
  clearSession,
  getSession,
  getValidSupabaseToken,
  isAdminEmail,
  saveSession,
} from "../infra/session";

const STRONG_SECRET = "k9V2xQ7mT4pL8sW1zR6yN3bH5jF0cD2aG7eU9iO4tY1q";

function withEnv(vars: Record<string, string | undefined>): () => void {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

function legacyEncrypt(data: unknown, secret: string): string {
  const key = createHash("sha256").update(secret, "utf8").digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(data), "utf8")), cipher.final()]);
  return `${iv.toString("base64")}.${Buffer.concat([enc, cipher.getAuthTag()]).toString("base64")}`;
}

describe("infra/crypto", () => {
  let restore: () => void = () => {};
  afterEach(() => restore());

  test("v2 round trip per purpose; purpose mismatch and tampering fail", async () => {
    restore = withEnv({ SESSION_SECRET: STRONG_SECRET });
    for (const purpose of ["session-cookie", "session-data", "run-secrets", "data"] as const) {
      const token = await encryptJson({ hello: purpose, n: 1 }, purpose);
      expect(token.startsWith(`v2.${purpose}.`)).toBe(true);
      expect(token.split(".").length).toBe(4);
      expect(await decryptJson(token)).toEqual({ hello: purpose, n: 1 });
      expect(await decryptJson(token, purpose)).toEqual({ hello: purpose, n: 1 });
    }

    const cookie = await encryptJson({ a: 1 }, "session-cookie");
    expect(await decryptJson(cookie, "run-secrets")).toBeNull();
    // Relabelling the purpose does not work: the key and the AAD differ.
    expect(await decryptJson(cookie.replace("v2.session-cookie.", "v2.run-secrets."))).toBeNull();

    const parts = cookie.split(".");
    const data = Buffer.from(parts[3]!, "base64url");
    data[0] = data[0]! ^ 0xff;
    parts[3] = data.toString("base64url");
    expect(await decryptJson(parts.join("."))).toBeNull();

    // One-argument form keeps working for callers that do not pass a purpose.
    const generic = await encryptJson({ x: true });
    expect(generic.startsWith("v2.data.")).toBe(true);
    expect(await decryptJson<{ x: boolean }>(generic)).toEqual({ x: true });
  });

  test("different secrets cannot read each other's tokens", async () => {
    restore = withEnv({ SESSION_SECRET: STRONG_SECRET });
    const token = await encryptJson({ v: 1 }, "session-data");
    const restoreInner = withEnv({ SESSION_SECRET: `${STRONG_SECRET}-other` });
    try {
      expect(await decryptJson(token)).toBeNull();
    } finally {
      restoreInner();
    }
  });

  test("legacy two-part tokens still decrypt (strong secret and old dev fallback)", async () => {
    restore = withEnv({ SESSION_SECRET: STRONG_SECRET });
    const legacy = legacyEncrypt({ sid: "sess-1", exp: 123 }, STRONG_SECRET);
    expect(await decryptJson(legacy)).toEqual({ sid: "sess-1", exp: 123 });
    expect(await decryptJson(legacy, "session-cookie")).toEqual({ sid: "sess-1", exp: 123 });
    expect(await decryptJson(legacyEncrypt({ a: 1 }, "wrong-secret-wrong-secret-wrong-secret"))).toBeNull();

    restore();
    restore = withEnv({ SESSION_SECRET: undefined });
    const devLegacy = legacyEncrypt({ dev: true }, "dev-only-insecure-secret-change-me");
    expect(await decryptJson(devLegacy)).toEqual({ dev: true });
  });

  test("placeholder or short secrets are rejected outside test/dev opt-in", async () => {
    expect(isPlaceholderSecret("change-me-to-32-char-random-string")).toBe(true);
    expect(isPlaceholderSecret("dev-only-insecure-secret-change-me")).toBe(true);
    expect(isPlaceholderSecret(STRONG_SECRET)).toBe(false);

    for (const secret of [undefined, "short", "change-me-to-32-char-random-string"]) {
      const r = withEnv({
        NODE_ENV: "production",
        ALLOW_INSECURE_DEV_SECRET: undefined,
        SESSION_SECRET: secret,
      });
      try {
        expect(() => assertSessionSecretConfigured()).toThrow(/SESSION_SECRET/);
        await expect(encryptJson({ a: 1 })).rejects.toThrow(/SESSION_SECRET/);
      } finally {
        r();
      }
    }

    // Development is not an exception by itself...
    const dev = withEnv({ NODE_ENV: "development", ALLOW_INSECURE_DEV_SECRET: undefined, SESSION_SECRET: undefined });
    try {
      expect(() => assertSessionSecretConfigured()).toThrow(/SESSION_SECRET/);
    } finally {
      dev();
    }
    // ...only the explicit opt-in or NODE_ENV=test.
    const optIn = withEnv({ NODE_ENV: "development", ALLOW_INSECURE_DEV_SECRET: "1", SESSION_SECRET: undefined });
    try {
      expect(() => assertSessionSecretConfigured()).not.toThrow();
      expect(await decryptJson(await encryptJson({ ok: 1 }))).toEqual({ ok: 1 });
    } finally {
      optIn();
    }

    const prod = withEnv({ NODE_ENV: "production", SESSION_SECRET: STRONG_SECRET });
    try {
      expect(() => assertSessionSecretConfigured()).not.toThrow();
    } finally {
      prod();
    }
  });
});

interface FakeSessionRow {
  id: string;
  email: string | null;
  data: string;
  expiresAt: Date;
}

function createFakeSessionPrisma() {
  const rows = new Map<string, FakeSessionRow>();
  const calls = { findUnique: 0, upsert: 0, deleteMany: 0 };
  let failReads = false;
  const client = {
    userSession: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        calls.findUnique += 1;
        if (failReads) throw new Error("db down");
        return rows.get(where.id) ?? null;
      },
      upsert: async (args: {
        where: { id: string };
        create: FakeSessionRow;
        update: Omit<FakeSessionRow, "id">;
      }) => {
        calls.upsert += 1;
        const existing = rows.get(args.where.id);
        const row = existing ? { ...existing, ...args.update } : { ...args.create };
        rows.set(args.where.id, row);
        return row;
      },
      deleteMany: async ({ where }: { where: { id: string } }) => {
        calls.deleteMany += 1;
        rows.delete(where.id);
        return { count: 1 };
      },
    },
  };
  return {
    client,
    rows,
    calls,
    setFailReads(v: boolean) {
      failReads = v;
    },
  };
}

describe("infra/session", () => {
  let restore: () => void = () => {};
  beforeEach(() => {
    restore = withEnv({ DATABASE_URL: "postgresql://fake:fake@db.invalid:5432/fake", SESSION_SECRET: undefined });
  });
  afterEach(() => {
    setPrismaClientForTests(undefined);
    restore();
  });

  function buildApp() {
    const app = new Hono();
    app.get("/login", async (c) => {
      await saveSession(c, { googleUser: { id: "u1", email: "owner@example.com", name: "Owner" } });
      return c.json({ ok: true });
    });
    app.get("/me", async (c) => {
      const a = await getSession(c);
      const b = await getSession(c);
      const token = await getValidSupabaseToken(c);
      return c.json({ email: a.googleUser?.email ?? null, same: a === b, token: token ?? null });
    });
    app.get("/save-then-read", async (c) => {
      await getSession(c);
      await saveSession(c, {
        googleUser: { id: "u1", email: "owner@example.com", name: "Renamed" },
        supabaseToken: "sb-token",
      });
      const after = await getSession(c);
      return c.json({ name: after.googleUser?.name, token: after.supabaseToken ?? null });
    });
    app.get("/logout", async (c) => {
      await getSession(c);
      await clearSession(c);
      const after = await getSession(c);
      return c.json({ email: after.googleUser?.email ?? null });
    });
    return app;
  }

  test("a forged cookie carrying fallbackData is not a session when the database is configured", async () => {
    const fake = createFakeSessionPrisma();
    setPrismaClientForTests(fake.client);
    const app = buildApp();

    const forged = await encryptJson(
      {
        exp: Date.now() + 60_000,
        fallbackData: { googleUser: { id: "x", email: "victim@example.com", name: "Victim" } },
      },
      "session-cookie",
    );
    const res = await app.request("/me", { headers: { Cookie: `next_amber_session=${forged}` } });
    expect(((await res.json()) as { email: string | null }).email).toBeNull();

    // sid + fallbackData together is rejected as well.
    const mixed = await encryptJson(
      {
        sid: "sess-missing",
        exp: Date.now() + 60_000,
        fallbackData: { googleUser: { id: "x", email: "victim@example.com", name: "Victim" } },
      },
      "session-cookie",
    );
    const res2 = await app.request("/me", { headers: { Cookie: `next_amber_session=${mixed}` } });
    expect(((await res2.json()) as { email: string | null }).email).toBeNull();
    expect(fake.calls.findUnique).toBe(0);
  });

  test("database session works, is read once per request, and a DB error does not fall back to the cookie", async () => {
    const fake = createFakeSessionPrisma();
    setPrismaClientForTests(fake.client);
    const app = buildApp();

    const login = await app.request("/login");
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    expect(fake.calls.upsert).toBe(1);
    const storedRow = Array.from(fake.rows.values())[0]!;
    expect(storedRow.data.startsWith("v2.session-data.")).toBe(true);
    expect(cookie).toContain("v2.session-cookie.");

    const me = await app.request("/me", { headers: { Cookie: cookie } });
    const meJson = (await me.json()) as { email: string | null; same: boolean };
    expect(meJson.email).toBe("owner@example.com");
    expect(meJson.same).toBe(true);
    // getSession twice + getValidSupabaseToken = one database read
    expect(fake.calls.findUnique).toBe(1);

    const saved = await app.request("/save-then-read", { headers: { Cookie: cookie } });
    expect(await saved.json()).toEqual({ name: "Renamed", token: "sb-token" });
    expect(fake.rows.size).toBe(1);

    fake.setFailReads(true);
    const broken = await app.request("/me", { headers: { Cookie: cookie } });
    expect(((await broken.json()) as { email: string | null }).email).toBeNull();
    fake.setFailReads(false);

    const out = await app.request("/logout", { headers: { Cookie: cookie } });
    expect(((await out.json()) as { email: string | null }).email).toBeNull();
    expect(fake.rows.size).toBe(0);
  });

  test("fallbackData cookies are honoured only without a database", async () => {
    delete process.env.DATABASE_URL;
    const app = buildApp();
    const login = await app.request("/login");
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const me = await app.request("/me", { headers: { Cookie: cookie } });
    expect(((await me.json()) as { email: string | null }).email).toBe("owner@example.com");
  });

  test("isAdminEmail reads ADMIN_EMAILS case-insensitively", () => {
    const r = withEnv({ ADMIN_EMAILS: " Admin@Example.com , ops@example.com ,," });
    try {
      expect(isAdminEmail("admin@example.com")).toBe(true);
      expect(isAdminEmail("OPS@example.com ")).toBe(true);
      expect(isAdminEmail("user@example.com")).toBe(false);
      expect(isAdminEmail("")).toBe(false);
      expect(isAdminEmail(undefined)).toBe(false);
    } finally {
      r();
    }
    const none = withEnv({ ADMIN_EMAILS: undefined });
    try {
      expect(isAdminEmail("admin@example.com")).toBe(false);
    } finally {
      none();
    }
  });
});
