import { z } from "zod";

// Validated lazily: importing this module never throws, so the app still runs
// without a database or Supabase project. Extend the schemas when you add env vars.
const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v : undefined));

export const publicEnvSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: optionalString.pipe(z.url().optional()),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: optionalString,
});

export const serverEnvSchema = publicEnvSchema.extend({
  SUPABASE_SERVICE_ROLE_KEY: optionalString,
  DATABASE_URL: optionalString,
  DIRECT_URL: optionalString,
});

export type PublicEnv = z.infer<typeof publicEnvSchema>;
export type ServerEnv = z.infer<typeof serverEnvSchema>;

function formatIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "env"}: ${i.message}`).join("; ");
}

// NEXT_PUBLIC_* vars must be read by their literal names so Next.js can inline them in client bundles.
export function getPublicEnv(): PublicEnv {
  const result = publicEnvSchema.safeParse({
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  });
  if (!result.success) {
    throw new Error(`Invalid public environment: ${formatIssues(result.error)}`);
  }
  return result.data;
}

// Server only: never call from a 'use client' file.
export function getServerEnv(): ServerEnv {
  const result = serverEnvSchema.safeParse(process.env);
  if (!result.success) {
    throw new Error(`Invalid server environment: ${formatIssues(result.error)}`);
  }
  return result.data;
}

export function hasSupabaseEnv(): boolean {
  const result = publicEnvSchema.safeParse({
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  });
  return Boolean(
    result.success &&
      result.data.NEXT_PUBLIC_SUPABASE_URL &&
      result.data.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  );
}

export function getRequiredEnv(name: string): string {
  const val = z.string().trim().min(1).safeParse(process.env[name]);
  if (!val.success) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return process.env[name] as string;
}

export function getOptionalEnv(name: string): string | undefined {
  return optionalString.parse(process.env[name]);
}
