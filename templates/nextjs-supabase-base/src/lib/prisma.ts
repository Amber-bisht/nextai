import { Pool, type PoolConfig } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  pgPool?: Pool;
};

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

// `pg` lets options parsed from the connection string override explicit ones, and it
// treats `sslmode=require` as full certificate verification, which rejects Supabase's
// own CA. So `sslmode` is removed from the string and TLS is configured here instead:
// no TLS for local hosts or `sslmode=disable`, otherwise encrypted without CA
// verification (libpq `require` semantics). For full verification, download the
// project's CA certificate and use `ssl: { ca: <PEM string>, rejectUnauthorized: true }`.
export function getPoolConfig(databaseUrl: string): PoolConfig {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return { connectionString: databaseUrl };
  }

  const sslmode = url.searchParams.get("sslmode")?.toLowerCase();
  url.searchParams.delete("sslmode");
  const isLocal = LOCAL_HOSTS.has(url.hostname.toLowerCase());
  const ssl = isLocal || sslmode === "disable" ? false : { rejectUnauthorized: false };

  return { connectionString: url.toString(), ssl };
}

export function hasDatabaseUrl(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

export function getPrisma(): PrismaClient {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not configured in environment.");
  }

  if (!globalForPrisma.prisma) {
    const pool = new Pool({
      ...getPoolConfig(process.env.DATABASE_URL),
      max: 10,
    });
    const adapter = new PrismaPg(pool);
    globalForPrisma.pgPool = pool;
    globalForPrisma.prisma = new PrismaClient({ adapter });
  }

  return globalForPrisma.prisma;
}
