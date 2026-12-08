import { describe, expect, test } from "bun:test";
import {
  assertSafeExternalPostgresUrl,
  isValidSupabaseProjectRef,
  MAX_ENV_VALUE_CHARS,
  MAX_ENV_VARS,
  resolveSafePostgresTarget,
  sanitizeEnvVars,
} from "../harness/guardrails";

describe("sanitizeEnvVars limits (E5)", () => {
  test("accepts up to 100 keys and values up to 8192 chars", () => {
    const env: Record<string, string> = {};
    for (let i = 0; i < MAX_ENV_VARS; i++) env[`KEY_${i}`] = "v";
    env.KEY_0 = "x".repeat(MAX_ENV_VALUE_CHARS);
    const clean = sanitizeEnvVars(env);
    expect(Object.keys(clean).length).toBe(100);
    expect(clean.KEY_0?.length).toBe(8192);
  });

  test("rejects more than 100 keys", () => {
    const env: Record<string, string> = {};
    for (let i = 0; i <= MAX_ENV_VARS; i++) env[`KEY_${i}`] = "v";
    expect(() => sanitizeEnvVars(env)).toThrow("Guardrail: too many environment variables");
  });

  test("rejects a value longer than 8192 chars", () => {
    expect(() => sanitizeEnvVars({ BIG_VALUE: "x".repeat(MAX_ENV_VALUE_CHARS + 1) })).toThrow(
      'Guardrail: value of "BIG_VALUE" is too long',
    );
  });

  test("keeps existing behaviour: strips newlines, drops empty values, validates keys", () => {
    expect(sanitizeEnvVars({ A_KEY: "a\nb\r", EMPTY_ONE: "" })).toEqual({ A_KEY: "ab" });
    expect(() => sanitizeEnvVars({ "bad key": "x" })).toThrow("Guardrail: invalid env var key");
    expect(sanitizeEnvVars(undefined)).toEqual({});
  });
});

describe("isValidSupabaseProjectRef (E6)", () => {
  test("accepts 20 lowercase alphanumerics only", () => {
    expect(isValidSupabaseProjectRef("abcdefghijklmnop1234")).toBe(true);
    expect(isValidSupabaseProjectRef("ABCDEFGHIJKLMNOP1234")).toBe(false);
    expect(isValidSupabaseProjectRef("abcdefghijklmnop123")).toBe(false);
    expect(isValidSupabaseProjectRef("abcdefghijklmnop12345")).toBe(false);
    expect(isValidSupabaseProjectRef("../../v1/projects/abc")).toBe(false);
    expect(isValidSupabaseProjectRef("abcdefghijklmnop123/")).toBe(false);
    expect(isValidSupabaseProjectRef("")).toBe(false);
  });
});

describe("resolveSafePostgresTarget (S14) — literal IPs only, no network", () => {
  const blocked = [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.10",
    "169.254.169.254",
    "0.0.0.0",
    "100.64.0.1",
    "100.127.255.254",
    "198.18.0.1",
    "198.19.255.255",
    "192.0.0.8",
    "224.0.0.1",
    "[::1]",
    "[::]",
    "[fe80::1]",
    "[fd00::1]",
    "[ff02::1]",
    "[::ffff:127.0.0.1]",
    "[::ffff:7f00:1]",
    "[::ffff:a9fe:a9fe]",
    "[::127.0.0.1]",
    "[64:ff9b::10.0.0.1]",
    "[64:ff9b::a00:1]",
    "[64:ff9b:1::1]",
    "[2002:c0a8:0101::1]",
    "[2001:db8::1]",
  ];
  for (const host of blocked) {
    test(`blocks ${host}`, async () => {
      await expect(resolveSafePostgresTarget(`postgresql://u:p@${host}:5432/db`)).rejects.toThrow("Guardrail:");
    });
  }

  test("returns the literal public IPv4 address and port to connect to", async () => {
    const target = await resolveSafePostgresTarget("postgresql://u:p@8.8.8.8:6543/postgres?sslmode=require");
    expect(target).toEqual({
      url: "postgresql://u:p@8.8.8.8:6543/postgres?sslmode=require",
      hostname: "8.8.8.8",
      address: "8.8.8.8",
      port: 6543,
    });
  });

  test("defaults the port to 5432 and accepts public IPv6 / NAT64 of a public IPv4", async () => {
    const v6 = await resolveSafePostgresTarget("postgres://u:p@[2606:4700:4700::1111]/db");
    expect(v6.address).toBe("2606:4700:4700::1111");
    expect(v6.port).toBe(5432);
    const nat64 = await resolveSafePostgresTarget("postgres://u:p@[64:ff9b::808:808]/db");
    expect(nat64.address).toBe("64:ff9b::808:808");
  });

  test("rejects bad schemes and local hostnames before any lookup", async () => {
    await expect(resolveSafePostgresTarget("http://8.8.8.8/db")).rejects.toThrow("scheme");
    await expect(resolveSafePostgresTarget("postgresql://u:p@localhost/db")).rejects.toThrow("Guardrail:");
    await expect(resolveSafePostgresTarget("postgresql://u:p@db.internal/db")).rejects.toThrow("Guardrail:");
    await expect(resolveSafePostgresTarget("not a url")).rejects.toThrow("invalid PostgreSQL URL");
  });

  test("assertSafeExternalPostgresUrl still returns the URL string", async () => {
    expect(await assertSafeExternalPostgresUrl("postgresql://u:p@8.8.4.4:5432/postgres")).toBe(
      "postgresql://u:p@8.8.4.4:5432/postgres",
    );
    await expect(assertSafeExternalPostgresUrl("postgresql://u:p@100.64.1.1/postgres")).rejects.toThrow("Guardrail:");
  });
});
