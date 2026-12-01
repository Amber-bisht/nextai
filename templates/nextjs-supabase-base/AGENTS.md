# AGENTS.md — Modern Next.js 16 + Supabase Stack Contract

<!-- BEGIN:nextjs-agent-rules -->
## This is NOT the Next.js you know
This project uses **Next.js 16** (App Router, Turbopack), React 19, Tailwind CSS v4, and `@supabase/ssr` (`^0.6.1`).
You operate offline: read `docs/SUPABASE_NEXT16_GUIDE.md` or use `listDocs` + `readFile` on `node_modules/next/dist/docs/` before writing unfamiliar APIs.
<!-- END:nextjs-agent-rules -->

## Hard Rules
1. **App Router only**: Use `src/app/**/page.tsx`, `layout.tsx`, and `route.ts`. Never create `pages/`.
2. **Network Boundary (`proxy.ts`)**: In Next.js 16, `middleware.ts` is replaced by `src/proxy.ts` (`export async function proxy(request: NextRequest)`). `src/proxy.ts` is already pre-wired — customize it instead of creating `middleware.ts`.
3. **Async Request APIs**: `params`, `searchParams`, `cookies()`, and `headers()` are strictly async (`await params`, `await cookies()`).
4. **Navigation**: Import `useRouter`, `usePathname`, `useSearchParams` from `next/navigation` (never `next/router`).
5. **Supabase SSR**: Reuse `src/lib/supabase/client.ts` and `src/lib/supabase/server.ts`. Always use `supabase.auth.getUser()` on the server (never `getSession()` for auth checks, never `@supabase/auth-helpers-nextjs`).
6. **Client vs Server Secrets**: Never reference `SUPABASE_SERVICE_ROLE_KEY`, `AWS_*`, `STRIPE_SECRET_KEY`, or any non-`NEXT_PUBLIC_*` env var inside `'use client'` files.
7. **Tailwind v4 & Theme Tokens**: `src/app/globals.css` uses `@import "tailwindcss";` and defines CSS variables (`--app-bg`, `--app-surface`, `--app-fg`, `--app-muted`, `--app-primary`, `--app-accent`, `--app-border`). Respect the user's selected theme/palette tokens.
8. **Database Migrations & Destructive SQL**: Write idempotent schema + RLS SQL into `supabase/migrations/001_init.sql`. Never write `DROP DATABASE`, `DROP TABLE`, `TRUNCATE`, or unguarded `DELETE` statements unless explicitly confirmed.
9. **Assets**: Place custom SVGs/static assets in `public/assets/`. Never hardcode real secrets or unreadable binary blobs in TS files.
