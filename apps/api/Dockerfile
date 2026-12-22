# Production API image (Debian glibc so Antigravity CLI `agy` runs cleanly via volume mount).
# Sandboxes run on AWS ECS Fargate (SANDBOX_PROVIDER=fargate), so the heavy Next.js template
# is intentionally NOT baked into this image to keep deploys tiny and fast.
FROM oven/bun:1.3-slim AS base
WORKDIR /app

ENV NODE_ENV=production

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git \
  && rm -rf /var/lib/apt/lists/*

# Install API dependencies from workspace manifests
COPY apps/api/package.json ./apps/api/package.json
COPY apps/api/prisma ./apps/api/prisma
COPY apps/api/prisma.config.ts ./apps/api/prisma.config.ts
RUN cd apps/api && bun install --production

# Copy API source + shared pure UI audit module imported by verifier.ts
COPY apps/api ./apps/api
COPY apps/sandbox-vps/src/ui-layout-audit.ts ./apps/sandbox-vps/src/ui-layout-audit.ts
RUN cd apps/api && bunx prisma@7.10.1 generate

EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:4000/health >/dev/null || exit 1

CMD ["bun", "apps/api/src/index.ts"]
