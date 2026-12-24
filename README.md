# nextai

**Harness-Based Self-Healing Full-Stack App Builder** with **BYOA (Bring Your Own Account)** GitHub + Supabase OAuth, ephemeral **AWS ECS Fargate** sandboxes, live previews, and 1-click export.

- **Web Studio:** `https://nextai.amberbisht.me` (Vercel)
- **API & Preview Proxy:** `https://api-nextai.amberbisht.me` & `https://<runId>.amberbisht.me` (VPS + Nginx + Docker/GHCR)

---

## Architecture

- **Web Studio (`apps/web`):** Next.js 16 App Router + React 19 + Tailwind v4 UI deployed on Vercel.
- **Harness Backend (`apps/api`):** Dockerized **Bun + Hono** API running a bounded state machine:
  `PREFLIGHT -> PLAN -> (HITL Approvals) -> PROVISION_DB -> BOOT_SANDBOX -> GENERATE_CODE -> GATE_CHECK -> REPAIR -> READY`
- **Ephemeral Sandboxes (`SANDBOX_PROVIDER`):**
  - **`fargate` (Production, near-$0 idle):** Launches isolated **AWS ECS Fargate Spot** tasks (`2 vCPU / 4 GB`, fallback to `FARGATE`) with a 15-minute inactivity watchdog, per-run bearer auth, automatic snapshot restore & missing-dependency sync, and manual **Wake Preview (15 min)** support.
  - **`firecracker` (Optional VPS mode):** Remote KVM microVMs via `apps/sandbox-vps`.
  - **`local` (Dev mode):** Runs locally on the dev machine (refused under `NODE_ENV=production` unless opted in).
- **Guardrails & Multi-Gate Verification:**
  - **Gate 0.5 (Static Guard):** Path-traversal protection, pinned framework protection, anti-legacy checks (`pages/`, `next/router`, deprecated auth helpers), UI policy rules, and client-secret leak scanning.
  - **Gate 1 (Build):** `prisma validate`/`generate` (skipped when schema is unchanged), `tsc --noEmit`, then `next build` with `NEXTAI_SKIP_BUILD_TYPECHECK=1`.
  - **Gate 2 (Runtime & Responsive Playwright QA):** Runs headless Chromium inside the sandbox on **desktop (`1280×800`)** and **mobile (`390×844`)** viewports with animations frozen — checking HTTP status, console/hydration errors, blank pages, broken images (`naturalWidth === 0` or image HTTP `>= 400`), horizontal overflow with culprit selector, overlapping interactive controls, and optional full-page PNG screenshots.
- **Developer & Admin Features:**
  - Live SSE token streaming, Trace Span Waterfall (`PHASE`, `LLM_CALL`, `TOOL_CALL`, `SANDBOX`), latency/TTFT & credit metering.
  - Git checkpoints, unified diffs, and safe rollback.
  - 1-click **Export `.env`** (owner-scoped `GET /api/runs/:id/env-export`, stripping platform-only OAuth provisioning keys and raw DB password).
  - Admin-only **`/ec2`** console (`GET /api/admin/fargate-tasks`, stop single task, emergency stop-all).
- **App Template (`templates/nextjs-supabase-base`):** Every generated app starts from this template with pre-baked `node_modules` inside the Fargate image.

---

## Quickstart (Local Dev)

```bash
# 1. Install dependencies
bun install
cd apps/web && npm install
cd ../../templates/nextjs-supabase-base && npm ci --include=dev

# 2. Configure environment
cp apps/api/.env.example apps/api/.env
cp apps/web/.env.example apps/web/.env.local

# 3. Run API + Web Studio
npm run dev:api   # http://localhost:4000
npm run dev:web   # http://localhost:3000
```

---

## Key Configuration

### API (`apps/api/.env`)
| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `WEB_ORIGIN` | `http://localhost:3000` | Allowed Studio frontend origin (CORS + OAuth redirect). |
| `API_ORIGIN` | `http://localhost:4000` | Public API origin (OAuth callback base URL). |
| `SESSION_SECRET` | _required_ | Strong secret (`openssl rand -hex 32`) encrypting sessions & run secrets. |
| `DATABASE_URL` / `DIRECT_URL` | _required_ | PostgreSQL URL (use IPv4 Supabase Session Pooler in Docker/cloud). |
| `ADMIN_EMAILS` | empty | Comma-separated emails allowed to access `/ec2` and Session Inspector. |
| `DAILY_CREDIT_CAP` | `300` | Per-user daily credit cap (`0` disables it). |
| `RATE_LIMIT_WRITES_PER_MIN` | `30` | Per-user write rate limit. |
| `SANDBOX_PROVIDER` | `local` | `local`, `firecracker`, or `fargate`. |
| `AWS_REGION` | `ap-southeast-2` | AWS region for ECS Fargate tasks. |
| `ECS_CLUSTER` | `nextai-sandbox-cluster` | ECS cluster name. |
| `ECS_TASK_DEFINITION` | `nextai-sandbox` | ECS task definition family. |
| `ECS_SUBNET_IDS` | — | Comma-separated public subnet IDs (`assignPublicIp: ENABLED`, no NAT needed). |
| `ECS_SECURITY_GROUP_ID` | — | Security Group allowing ports `9090` and `3000` from the API server IP. |
| `ECS_CAPACITY_PROVIDER` | `FARGATE_SPOT` | `FARGATE_SPOT` (with `FARGATE` fallback) or `FARGATE`. |
| `FARGATE_PREVIEW_DOMAIN` | — | Wildcard preview base domain (e.g. `amberbisht.me` for `<runId>.amberbisht.me`). |

### Web Studio (`apps/web`)
Set in Vercel environment variables:
- `NEXT_PUBLIC_API_URL=https://api-nextai.amberbisht.me`
- *(Optional)* `API_PROXY_TARGET=https://api-nextai.amberbisht.me` at build time for same-origin `/api/*` cookies.

---

## Production Deployment & CI/CD

1. **Web (`apps/web`):** Deployed automatically via **Vercel** (Root Directory: `apps/web`).
2. **Sandbox Image (`.github/workflows/build-sandbox-image.yml`):** Builds `apps/sandbox-vps/Dockerfile.fargate` (`linux/amd64`) on GitHub Actions and pushes to `ghcr.io/amber-bisht/next-amber/nextai-sandbox:latest`. Keep the GHCR package public so ECS pulls without registry secrets.
3. **API (`.github/workflows/deploy-api.yml`):** Builds `apps/api/Dockerfile` (`oven/bun:1.3-slim`) on GitHub Actions, pushes to `ghcr.io/amber-bisht/next-amber/nextai-api:latest`, uploads `docker-compose.prod.yml` to `/opt/nextai` on the VPS, restarts the container on `127.0.0.1:4010:4000`, and verifies `/health`.
   - Required GitHub Secrets: `VPS_HOST`, `VPS_USER`, `VPS_PASSWORD` (optional `VPS_PORT`).
   - Environment file `/opt/nextai/.env` is managed directly on the VPS (not overwritten by CI).
4. **Cloudflare Preview Cache Bypass:** Add a Cache Rule matching `(starts_with(http.host, "run-"))` with **Bypass cache** so ephemeral preview chunks are never pinned across rebuilds (other subdomains stay cached).

---

## Operating Notes

- **One API replica:** Run state, busy flags, and active handles live in memory (persisted to Postgres for restarts and preview discovery). Run exactly one API replica.
- **No ALB / No NAT Gateway:** Fargate tasks run in public subnets with `assignPublicIp: ENABLED` and a Security Group locked strictly to the API server IP. Preview requests to `<runId>.<FARGATE_PREVIEW_DOMAIN>` are reverse-proxied through `apps/api` with `Cache-Control: private, no-store` and safe `content-encoding` handling.
- **Snapshot Rehydration:** On follow-up edits or **Wake Preview**, `ensureLiveSandbox` restores snapshot files, merges Supabase + encrypted user env, installs any missing `package.json` dependencies into `node_modules`, builds, and starts `:3000`.
- **GitHub Access:** Default OAuth scope is `repo read:user`; narrow via `GITHUB_OAUTH_SCOPES` if needed.

---

## Local Verification

```bash
# Typecheck all packages
npm run typecheck

# Run API test suite
bun test apps/api/src/__tests__

# Smoke tests / evals
bun --cwd apps/api src/scripts/test-m1.ts
bun --cwd apps/api src/scripts/test-m2.ts
```
