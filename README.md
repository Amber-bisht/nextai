# next-amber

**Harness-Based Self-Healing Full-Stack Next.js Builder** with **BYOA (Bring Your Own Account)** GitHub + Supabase OAuth and 1-Click Vercel Deployment.

## Architecture

- **Web Studio (`apps/web`):** Next.js 16 App Router + React 19 + Tailwind v4 UI (Vercel Hobby).
- **Harness Backend (`apps/api`):** Dockerized **Bun + Hono** server running a deterministic bounded state machine (`PLAN -> BOOT_SANDBOX -> GENERATE_CODE -> GATE_CHECK -> REPAIR -> READY`).
- **Multi-Model Router:** Unified OpenAI-compatible client routing across **OpenRouter**, **NVIDIA NIM**, and **Groq** (`triage` log compaction).
- **Guardrails & Two-Gate Verification:**
  - **Gate 0.5 (<50ms):** Path-traversal guard, pinned framework protection, anti-legacy scanner (`pages/`, `next/router`, `@supabase/auth-helpers-nextjs`), and client-secret leak scanner.
  - **Gate 1 (Static):** `prisma validate`/`generate` (skipped when the schema is unchanged), `tsc --noEmit`, then `next build` with `NEXT_AMBER_SKIP_BUILD_TYPECHECK=1` so the build does not type-check a second time (a plain `npm run build` of a generated app, e.g. on Vercel, still type-checks).
  - **Gate 2 (Runtime):** Live server `/api/health`, route HTML, and `/_next/static/**` chunk verification (`scripts-dead` detection).
- **App template (`templates/nextjs-supabase-base`):** every generated app starts from this Next.js 16 + Prisma 7 + Supabase SSR template; its `AGENTS.md` is injected into every model prompt.
- **Firecracker VPS agent (`apps/sandbox-vps`):** optional remote sandbox provider (microVMs + one Playwright runner).
- **Git Checkpoints & Rollback:** Auto-commits per phase and rolls back (`git reset --hard && git clean -fd`) if a repair attempt increases error count.

## Quickstart (Local Dev)

```bash
# 1. Install dependencies
cd apps/api && bun install
cd ../web && npm install
cd ../../templates/nextjs-supabase-base && npm ci --include=dev

# 2. Configure API keys
cp apps/api/.env.example apps/api/.env
cp apps/web/.env.example apps/web/.env.local

# 3. Run API + Web Studio
npm run dev:api   # http://localhost:4000
npm run dev:web   # http://localhost:3000
```

## Configuration

All API variables live in `apps/api/.env.example` (copy to `apps/api/.env`). Variables added by the hardening pass:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `ADMIN_EMAILS` | empty | Comma-separated, case-insensitive. Admins see every run in the Session Inspector; everyone else only sees their own runs. |
| `DAILY_CREDIT_CAP` | `300` | Per-user daily credit cap, checked before runs and model calls. `0` or less disables it. |
| `RATE_LIMIT_WRITES_PER_MIN` | `30` | Per-user limit for write routes (create, iterate, replan, ...). Over the limit the API answers 429 `RATE_LIMITED`. |
| `MAX_REQUEST_BODY_BYTES` | `20971520` (20 MiB) | Request body size limit for the API. Over it the API answers 413. |
| `ALLOW_LOCAL_SANDBOX_IN_PRODUCTION` | unset | The local sandbox runs model-written code on the API host; with `NODE_ENV=production` the API refuses to start with it unless this is `1`. |
| `ALLOW_INSECURE_DEV_SECRET` | unset | `SESSION_SECRET` is always required and known placeholders are rejected. Set to `1` for local development only to use a fixed dev secret (also implied by `NODE_ENV=test`). |
| `GITHUB_OAUTH_SCOPES` | `repo read:user` | Scopes requested by the GitHub OAuth app. See "Operating notes". |
| `MODEL_<ROLE>_CHAIN` | built-in chain | Comma-separated `provider:model` list that replaces the whole chain for a role (`PLANNER`, `CODER`, `TRIAGE`, `FIXER`). `MODEL_<ROLE>` still works and accepts a model id or `provider:model`. |
| `ROUTER_DISABLE_FREE_TIER` | unset | `1` drops every `:free` model target from all chains. |

Web Studio (`apps/web/.env.example`): `NEXT_PUBLIC_API_URL`; optionally `API_PROXY_TARGET` at build time to proxy `/api/*` through the web origin (same-origin cookies).

## Operating notes

- **One API replica.** Run state, sandbox handles and busy flags live in the API process. Redis (`REDIS_URL`) only fans out the event and token stream; it does not make the API safe to scale horizontally. Run exactly one API replica. On restart, only runs whose heartbeat is stale are marked failed.
- **The local sandbox is for development.** `SANDBOX_PROVIDER=local` runs generated code (`next build`, `next start`) on the API host as the API user. It is refused when `NODE_ENV=production` (see `ALLOW_LOCAL_SANDBOX_IN_PRODUCTION`). Use the Firecracker provider in production.
- **Firecracker VPS.** The VPS agent must be reached over TLS only (the API sends env values and the shared secret to it), either with the agent's own certificate settings or behind the reverse-proxy example, and the host must apply the firewall rules from `apps/sandbox-vps` (no VM-to-VM or VM-to-host traffic, egress only on DNS, HTTP(S) and Postgres ports). See `apps/sandbox-vps/README.md` and `apps/sandbox-vps/scripts/setup-vps.sh`.
- **GitHub access.** The OAuth app asks for the `repo` scope by default, which grants read/write on every repository of the user, private ones included. Narrow it with `GITHUB_OAUTH_SCOPES` (e.g. `public_repo`) if users only publish public repos. The least-privilege option is a GitHub App installed on selected repositories; that needs to be created and configured by the owner and is not part of this code base. Idle auto-push only pushes to a repo the user already published and never creates one.
- **Model providers and data.** The router rotates several keys per provider and can send user prompts and generated code to free-tier (`:free`) endpoints. Check each provider's terms (key rotation across free accounts) and data policy (free tiers may log or train on inputs) before running this for other people. Set `ROUTER_DISABLE_FREE_TIER=1` to keep user code off free-tier endpoints.
- **Generated apps and TLS.** The template's `src/lib/prisma.ts` connects with TLS to every non-local database host (encrypted, `sslmode=require` semantics without CA verification); the file comment explains how to switch to full verification with the Supabase CA.

## CI

`.github/workflows/ci.yml` installs the workspaces, type-checks `apps/api`, `apps/sandbox-vps` and `apps/web` (`npm run typecheck` from the root does the same locally), and runs `bun test apps/api/src/__tests__`. The test job installs the template with dev dependencies because the suite boots local sandboxes and runs real `next build`s.

## Verification & Benchmarks

```bash
# Milestone 1: Sandbox + Guardrails + Two-Gate Verifier smoke test
bun --cwd apps/api src/scripts/test-m1.ts

# Milestone 2: Self-healing state machine test (mocked LLM, $0)
bun --cwd apps/api src/scripts/test-m2.ts

# Run 15-prompt benchmark (Single-Shot vs Self-Healing Harness)
bun --cwd apps/api src/evals/run-evals.ts
```

| Mode | Pass Rate | Avg Time to Live URL | Avg Tokens |
| :--- | :--- | :--- | :--- |
| Single-Shot (`maxRepairRetries = 0`) | _Run `run-evals.ts`_ | — | — |
| Self-Healing Harness (`maxRepairRetries = 4`) | _Run `run-evals.ts`_ | — | — |
