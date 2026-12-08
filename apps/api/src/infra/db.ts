import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  pgPool?: Pool;
};

export function isDatabaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

export function getPrisma(): PrismaClient {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required to connect to PostgreSQL.");
  }

  if (!globalForPrisma.prisma) {
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 10,
    });
    const adapter = new PrismaPg(pool);
    globalForPrisma.pgPool = pool;
    globalForPrisma.prisma = new PrismaClient({ adapter });
  }

  return globalForPrisma.prisma;
}

/**
 * Tests only: installs a stand-in client (pair with a dummy DATABASE_URL) or removes it with undefined.
 */
export function setPrismaClientForTests(client: unknown): void {
  globalForPrisma.prisma = client as PrismaClient | undefined;
  globalForPrisma.pgPool = undefined;
}

export async function closePrisma(): Promise<void> {
  await globalForPrisma.prisma?.$disconnect().catch(() => {});
  await globalForPrisma.pgPool?.end().catch(() => {});
  globalForPrisma.prisma = undefined;
  globalForPrisma.pgPool = undefined;
}
