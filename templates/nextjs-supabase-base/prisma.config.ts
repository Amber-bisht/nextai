import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "prisma/config";

function getEnvValue(key: string): string | undefined {
  if (process.env[key]) return process.env[key];
  for (const name of [".env.local", ".env"]) {
    const envFile = resolve(import.meta.dirname, name);
    if (!existsSync(envFile)) continue;
    for (const rawLine of readFileSync(envFile, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      if (line.slice(0, eq).trim() !== key) continue;
      let v = line.slice(eq + 1).trim();
      if (
        (v.startsWith('"') && v.endsWith('"')) ||
        (v.startsWith("'") && v.endsWith("'"))
      ) {
        v = v.slice(1, -1);
      }
      return v;
    }
  }
  return undefined;
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: getEnvValue("DIRECT_URL") ?? getEnvValue("DATABASE_URL") ?? "",
  },
});
