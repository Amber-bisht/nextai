# Offline Reference: Next.js 16 + Prisma 7 + Supabase Auth & Storage

Use this offline guide whenever internet search is unavailable.

## 1. Pre-Wired Template Files
- `src/lib/prisma.ts` — `getPrisma()` singleton (Prisma 7 + `@prisma/adapter-pg` + `pg`)
- `prisma/schema.prisma` — Prisma 7 models (`generator client` -> `src/generated/prisma`, `datasource db { provider = "postgresql" }`)
- `prisma.config.ts` — Prisma 7 CLI datasource config (`DIRECT_URL ?? DATABASE_URL`)
- `src/lib/supabase/client.ts` — Browser Supabase client (Auth + Storage ONLY)
- `src/lib/supabase/server.ts` — Server Supabase client (`await cookies()` + `getAll`/`setAll`)
- `src/lib/supabase/proxy.ts` + `src/proxy.ts` — Next.js 16 request proxy (replaces `middleware.ts`)
- `src/lib/env.ts` — `hasSupabaseEnv()`, `getRequiredEnv()`, `getOptionalEnv()`
- `src/app/globals.css` — Tailwind v4 `@import "tailwindcss";` + `@theme inline` CSS tokens

## 2. Clean Architecture Split (No Client DB Calls / No RLS Bugs)
- **Browser (`'use client'`):**
  - Login/Signup/Logout via `createClient()` from `@/lib/supabase/client`.
  - File uploads via `supabase.storage.from("<bucket>").upload(...)` (or signed upload URL returned by `/api/storage/sign`).
  - Data fetch/mutations via `fetch("/api/...")` calling Next.js Route Handlers.
  - **Forbidden on client:** `supabase.from(...)` and `@/lib/prisma`.
- **Next.js Server (`/api/*` Route Handlers, Server Actions, Server Components):**
  ```ts
  import { NextResponse } from "next/server";
  import { createClient } from "@/lib/supabase/server";
  import { getPrisma } from "@/lib/prisma";

  export async function GET() {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const items = await getPrisma().item.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: "desc" },
    });
    return NextResponse.json({ items });
  }
  ```

## 3. Prisma 7 Rules (Do NOT Use Prisma 6 Syntax)
- Keep the top of `prisma/schema.prisma` exact:
  ```prisma
  generator client {
    provider = "prisma-client"
    output   = "../src/generated/prisma"
  }

  datasource db {
    provider = "postgresql"
  }
  ```
- **Never** add `url = env("DATABASE_URL")` inside `prisma/schema.prisma` (handled by `prisma.config.ts`).
- **Never** create Prisma relations to `auth.users` — use `userId String` on your models and enforce `where: { userId: user.id }` in Route Handlers.
- For millisecond timestamps use `Float` (not `BigInt`, which breaks `JSON.stringify`), or `DateTime @default(now())`.

## 4. Next.js 16 + React 19 Rules
- `params`, `searchParams`, `cookies()`, and `headers()` are async Promises (`await params`, `await cookies()`).
- Import `useRouter`, `usePathname`, `useSearchParams` from `next/navigation` (never `next/router`).
- React 19 forms use `useActionState` from `"react"`.
- `src/proxy.ts` exports `export async function proxy(request: NextRequest)` (never `middleware.ts`).

## 5. Offline Next.js 16 Docs Index (`node_modules/next/dist/docs/`)
Call `listDocs` (with optional `filter`) or `readFile` on:
- `node_modules/next/dist/docs/01-app/01-getting-started/05-server-and-client-components.md`
- `node_modules/next/dist/docs/01-app/01-getting-started/06-fetching-data.md`
- `node_modules/next/dist/docs/01-app/01-getting-started/07-mutating-data.md`
- `node_modules/next/dist/docs/01-app/01-getting-started/15-route-handlers.md`
- `node_modules/next/dist/docs/01-app/01-getting-started/16-proxy.md`
- `node_modules/next/dist/docs/01-app/02-guides/authentication.md`
