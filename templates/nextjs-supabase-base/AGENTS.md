# AGENTS.md — Modern Next.js 16 + Prisma 7 + Supabase Auth/Storage Contract

<!-- BEGIN:nextjs-agent-rules -->
## This is NOT the Next.js you know
This project uses **Next.js 16** (App Router, Turbopack), React 19, Tailwind CSS v4, **Prisma 7** (`@prisma/adapter-pg`), and **Supabase** (`@supabase/ssr` for Auth + Storage).
You operate offline: read `docs/SUPABASE_NEXT16_GUIDE.md` or use `listDocs` + `readFile` on `node_modules/next/dist/docs/` before writing unfamiliar APIs.
<!-- END:nextjs-agent-rules -->

## Hard Rules
1. **App Router only**: Use `src/app/**/page.tsx`, `layout.tsx`, and `route.ts`. Never create `pages/`.
2. **Network Boundary (`proxy.ts`)**: In Next.js 16, `middleware.ts` is replaced by `src/proxy.ts` (`export async function proxy(request: NextRequest)`). `src/proxy.ts` is already pre-wired — customize it instead of creating `middleware.ts`.
3. **Async Request APIs**: `params`, `searchParams`, `cookies()`, and `headers()` are strictly async (`await params`, `await cookies()`).
4. **Navigation**: Import `useRouter`, `usePathname`, `useSearchParams` from `next/navigation` (never `next/router`).
5. **Server-Only Database via Prisma 7 & Starter Seed / RBAC Bootstrap**:
   - **All Postgres database reads/writes MUST run on the server** (`/api/*` Route Handlers, Server Components, Server Actions) via `getPrisma()` in `src/lib/prisma.ts`.
   - **NEVER call `supabase.from(...)` or import `@/lib/prisma` inside `'use client'` files.**
   - Edit `prisma/schema.prisma` models only using multi-line blocks — NEVER put `url = env(...)` in `schema.prisma` (Prisma 7 uses `prisma.config.ts`). Store `userId String` as a plain string column (do not declare Prisma `@relation` across schemas to `auth.users`).
   - **No Empty Starter Catalogs or Locked Admin Panels**: For catalog/storefront apps, add an idempotent helper (`ensureSeedData()` when table count is `0`) so `/` and listings show realistic initial items immediately. For RBAC (`UserRole` / admin panels), automatically grant `"ADMIN"` to the first signed-up/signed-in user (`count === 0`) so the owner can immediately log in and manage content.
6. **Supabase Auth & Storage Only (Email + Password Always Included)**:
   - Use `src/lib/supabase/client.ts` (`createBrowserClient`) for Auth (`signInWithPassword`, `signUp`, `signInWithOAuth`, `signOut`) and Storage uploads (`supabase.storage.from(bucket).upload(...)`).
   - **Always include working Email + Password Sign In / Sign Up on `/login` as primary auth.** Do NOT render Google/GitHub OAuth buttons blindly — check `${NEXT_PUBLIC_SUPABASE_URL}/auth/v1/settings` (`headers: { apikey: NEXT_PUBLIC_SUPABASE_ANON_KEY }`) on the client and only enable/render Google OAuth when `external?.google === true` (if clicked when unconfigured, show an inline notice instead of redirecting to `supabase.co/auth/v1/authorize` where disabled providers return raw 400 JSON).
   - For Supabase OAuth: set `redirectTo` to `${window.location.origin}/auth/callback` (NEVER `NEXT_PUBLIC_SUPABASE_URL`) and add `src/app/auth/callback/route.ts` using `supabase.auth.exchangeCodeForSession(code)`. NEVER invent custom `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` env vars or `/api/auth/google` OAuth endpoints.
   - Use `src/lib/supabase/server.ts` (`createServerClient`) and `supabase.auth.getUser()` inside `/api/*` and Server Components to verify the authenticated user before calling `getPrisma()`.
7. **Client vs Server Secrets**: Never reference a non-`NEXT_PUBLIC_*` env var (`DATABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY`, ...) inside `'use client'` files.
8. **Pre-Installed `lucide-react` & zod v4 + Custom Packages**:
   - `lucide-react` and zod v4 are ALREADY installed — import directly (`import { z } from "zod"`; zod v4 uses `err.issues` and `z.record(z.string(), ...)`). Never reinstall or downgrade pre-installed packages.
   - Do not run CLI scaffolders like `npx shadcn`. For headless UI primitives install exact packages (`@radix-ui/react-dialog`, `clsx`, `tailwind-merge`) via `installPackage` / `appSpec.packages` and write components in `src/components/ui/` (never pass `className` to `DialogPrimitive.Portal` / Radix `Portal`).
   - Validate input with zod: in Route Handlers use `parseBody(schema, request)` from `src/lib/validation.ts` (`if (!parsed.ok) return parsed.response;`); read env via `getServerEnv()` / `getPublicEnv()` from `src/lib/env.ts`.
9. **No Emojis in Code or UI**: Never write Unicode emojis anywhere in JSX, UI labels, headings, placeholders, seed data, or comments. Always use `lucide-react` icons or clean custom inline SVGs.
10. **Tailwind v4, Theme Tokens & Anti-Purple-Gradient Rule**: `src/app/globals.css` uses `@import "tailwindcss";` and defines CSS variables (`--app-bg`, `--app-surface`, `--app-fg`, `--app-muted`, `--app-primary`, `--app-accent`, `--app-border`). Build crisp flat/layered solid surfaces with subtle 1px borders. NEVER default to purple/violet/indigo/fuchsia colors or multi-color gradients unless the user explicitly asked for them.
11. **Assets & Images**: Place static SVGs/assets in `public/assets/`. Never hardcode secrets or raw binary bytes in TS files. `next/image` only allows Supabase Storage hosts; for any other remote image use a plain `<img>` (or `unoptimized`).
12. **User-Facing Copy vs. Build Instructions**: Never echo developer/build instructions (palette names, "light/dark theme", "SVG logo", CSS tokens, or AppSpec meta-summaries) into rendered JSX headings or subtitles; always write realistic end-user product copy.
13. **Modular UI & Interactive States**: Split complex pages into focused components under `src/components/` (keep files readable and under ~400 lines). Always render clear loading, empty, and inline/toast error or success states for every form and async action, and avoid `scrollIntoView()` layout jumps inside embedded views.
