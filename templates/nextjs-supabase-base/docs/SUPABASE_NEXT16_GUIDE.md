# Offline Reference: Next.js 16 + Prisma 7 + Supabase Auth & Storage

Use this offline guide whenever internet search is unavailable.

## 1. Pre-Wired Template Files
- `src/lib/prisma.ts` — `getPrisma()` singleton (Prisma 7 + `@prisma/adapter-pg` + `pg`)
- `prisma/schema.prisma` — Prisma 7 models (`generator client` -> `src/generated/prisma`, `datasource db { provider = "postgresql" }`)
- `prisma.config.ts` — Prisma 7 CLI datasource config (`DIRECT_URL ?? DATABASE_URL`)
- `src/lib/supabase/client.ts` — Browser Supabase client (Auth + Storage ONLY)
- `src/lib/supabase/server.ts` — Server Supabase client (`await cookies()` + `getAll`/`setAll`)
- `src/lib/supabase/proxy.ts` + `src/proxy.ts` — Next.js 16 request proxy (replaces `middleware.ts`)
- `src/lib/env.ts` — zod v4 env schemas: `getServerEnv()` (server only), `getPublicEnv()`, `hasSupabaseEnv()`, `getRequiredEnv()`, `getOptionalEnv()` (validated lazily, never throws on import)
- `src/lib/validation.ts` — `parseBody(schema, request)` for Route Handlers (typed data or a ready 400 response)
- `src/app/error.tsx`, `src/app/not-found.tsx`, `src/app/loading.tsx` — default error, 404 and loading UI (theme tokens only)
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

### Validating input (zod v4)
```ts
import { NextResponse } from "next/server";
import { z } from "zod";
import { parseBody } from "@/lib/validation";
import { createClient } from "@/lib/supabase/server";
import { getPrisma } from "@/lib/prisma";

const CreateItem = z.object({
  title: z.string().trim().min(1).max(200),
  done: z.boolean().default(false),
});

export async function POST(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const parsed = await parseBody(CreateItem, request);
  if (!parsed.ok) return parsed.response; // 400 { error, issues }

  const item = await getPrisma().item.create({ data: { ...parsed.data, userId: user.id } });
  return NextResponse.json({ item }, { status: 201 });
}
```
- Env: add new variables to the schemas in `src/lib/env.ts`, then read them with `getServerEnv()` (server) or `getPublicEnv()` (`NEXT_PUBLIC_*` only). zod v4 errors are in `error.issues` (not `error.errors`).

### Protecting routes & Social OAuth (`/auth/callback`)
- `src/proxy.ts` contains a commented route-guard example (optimistic cookie check that redirects to `/login`). Always confirm the user with `supabase.auth.getUser()` in the page or Route Handler as well.
- `/login` must ALWAYS use Email + Password Sign In & Sign Up (`supabase.auth.signInWithPassword` / `supabase.auth.signUp`) as the primary auth method. Only render an optional social OAuth button (e.g. Google) if the user requested social login AND after checking `${process.env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1/settings` (with `apikey: NEXT_PUBLIC_SUPABASE_ANON_KEY`) that `external?.google === true` — never let clicking OAuth redirect to `supabase.co/auth/v1/authorize?provider=google` when `external.google` is false (otherwise Supabase renders raw 400 JSON `Unsupported provider: provider is not enabled`). Passing `redirectTo: `${window.location.origin}/auth/callback`` (NEVER `NEXT_PUBLIC_SUPABASE_URL`).
- Create `src/app/auth/callback/route.ts` with `GET(request)` exchanging `?code=` via `await supabase.auth.exchangeCodeForSession(code)` and redirecting cleanly to `next ?? "/"`.

### Remote images
- `next/image` only allows Supabase Storage (`*.supabase.co`, `*.supabase.in`). For any other remote image use a plain `<img>` or `<Image unoptimized />`.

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
