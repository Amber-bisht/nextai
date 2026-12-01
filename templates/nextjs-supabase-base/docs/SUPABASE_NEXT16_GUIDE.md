# Offline Reference: Next.js 16 + React 19 + Tailwind v4 + Supabase SSR (v0.6.1)

Use this offline guide whenever internet search is unavailable.

## 1. Pre-Wired Template Files
- `src/lib/supabase/client.ts` — Browser client (`createBrowserClient` from `@supabase/ssr`)
- `src/lib/supabase/server.ts` — Server Component / Route Handler / Server Action client (`await cookies()` + `getAll`/`setAll`)
- `src/lib/supabase/proxy.ts` + `src/proxy.ts` — Next.js 16 request proxy (replaces `middleware.ts`)
- `src/lib/env.ts` — `hasSupabaseEnv()`, `getRequiredEnv()`, `getOptionalEnv()`
- `src/app/globals.css` — Tailwind v4 `@import "tailwindcss";` + `@theme inline` CSS tokens (`--app-bg`, `--app-surface`, `--app-fg`, `--app-muted`, `--app-primary`, `--app-accent`, `--app-border`)

## 2. Next.js 16 + React 19 Rules
- `params` and `searchParams` in `page.tsx`, `layout.tsx`, and `route.ts` are Promises:
  ```tsx
  export default async function Page({ params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
  }
  ```
- `cookies()` and `headers()` from `next/headers` are async: `const cookieStore = await cookies();`
- Client navigation comes from `next/navigation` (`useRouter`, `usePathname`, `useSearchParams`), NEVER `next/router`.
- React 19 forms use `useActionState` from `"react"` (not `useFormState` from `"react-dom"`).
- `src/proxy.ts` exports `export async function proxy(request: NextRequest)` (NEVER `middleware.ts`).

## 3. Supabase SSR & RLS Patterns (`@supabase/ssr@^0.6.1`)
- Always authenticate server requests using `const { data: { user } } = await supabase.auth.getUser()` (NEVER trust `getSession()` on the server).
- Never use `SUPABASE_SERVICE_ROLE_KEY` in `'use client'` files. Only use it in server-side admin Route Handlers when bypassing RLS is strictly intentional.
- Always write idempotent SQL migrations in `supabase/migrations/001_init.sql` with:
  - `CREATE TABLE IF NOT EXISTS ...`
  - `ALTER TABLE ... ENABLE ROW LEVEL SECURITY;`
  - Explicit `CREATE POLICY` rules (drop/replace with `DROP POLICY IF EXISTS ...` before `CREATE POLICY ...` so reruns stay idempotent).

## 4. Assets, Uploads & Storage (`public/assets/`, Supabase Storage, AWS S3)
- Static logos, icons, and illustrations belong in `public/assets/` (reference via `/assets/filename.svg` or `<img />` / `next/image`).
- `next.config.ts` already allows HTTPS `remotePatterns` for `next/image`.
- For user file uploads:
  - **Supabase Storage:** Upload from client or Route Handler via `supabase.storage.from("<bucket>").upload(path, file)` and store the public or signed URL in Postgres.
  - **AWS S3:** Only use `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` server-side if `AWS_S3_BUCKET`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` are listed in the available env keys manifest. Read env vars via `process.env.AWS_S3_BUCKET` in Route Handlers — never in `'use client'` files.

## 5. Offline Next.js 16 Docs Index (`node_modules/next/dist/docs/`)
Call `listDocs` (with an optional `filter`) or `readFile` on:
- `node_modules/next/dist/docs/01-app/01-getting-started/05-server-and-client-components.md`
- `node_modules/next/dist/docs/01-app/01-getting-started/06-fetching-data.md`
- `node_modules/next/dist/docs/01-app/01-getting-started/07-mutating-data.md`
- `node_modules/next/dist/docs/01-app/01-getting-started/15-route-handlers.md`
- `node_modules/next/dist/docs/01-app/01-getting-started/16-proxy.md`
- `node_modules/next/dist/docs/01-app/02-guides/authentication.md`
