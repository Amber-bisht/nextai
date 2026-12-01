# next-amber

**Harness-Based Self-Healing Full-Stack Next.js Builder** with **BYOA (Bring Your Own Account)** GitHub + Supabase OAuth and 1-Click Vercel Deployment.

## Architecture

- **Web Studio (`apps/web`):** Next.js 15 App Router + Tailwind v4 UI (Vercel Hobby).
- **Harness Backend (`apps/api`):** Dockerized **Bun + Hono** server running a deterministic bounded state machine (`PLAN -> BOOT_SANDBOX -> GENERATE_CODE -> GATE_CHECK -> REPAIR -> READY`).
- **Multi-Model Router:** Unified OpenAI-compatible client routing across **OpenRouter**, **NVIDIA NIM**, and **Groq** (`triage` log compaction).
- **Guardrails & Two-Gate Verification:**
  - **Gate 0.5 (<50ms):** Path-traversal guard, pinned framework protection, anti-legacy scanner (`pages/`, `next/router`, `@supabase/auth-helpers-nextjs`), and client-secret leak scanner.
  - **Gate 1 (Static):** `npx tsc --noEmit` + `npm run build`.
  - **Gate 2 (Runtime):** Live server `/api/health`, route HTML, and `/_next/static/**` chunk verification (`scripts-dead` detection).
- **Git Checkpoints & Rollback:** Auto-commits per phase and rolls back (`git reset --hard && git clean -fd`) if a repair attempt increases error count.

## Quickstart (Local Dev)

```bash
# 1. Install dependencies
cd apps/api && bun install
cd ../web && npm install
cd ../../templates/nextjs-supabase-base && npm install

# 2. Configure API keys
cp apps/api/.env.example apps/api/.env
cp apps/web/.env.example apps/web/.env.local

# 3. Run API + Web Studio
npm run dev:api   # http://localhost:4000
npm run dev:web   # http://localhost:3000
```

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
