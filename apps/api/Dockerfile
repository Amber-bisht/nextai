FROM oven/bun:1.3-alpine AS base
WORKDIR /app

# NODE_ENV=production applies to the API process only. The sandbox never inherits it
# (infra/sandbox.ts), and with it set the API refuses SANDBOX_PROVIDER=local at startup
# unless ALLOW_LOCAL_SANDBOX_IN_PRODUCTION=1: the local sandbox runs generated code on
# this host as the API user. Use SANDBOX_PROVIDER=firecracker in production.
ENV NODE_ENV=production

RUN apk add --no-cache git nodejs npm

COPY apps/api/package.json ./apps/api/package.json
COPY apps/api/prisma ./apps/api/prisma
COPY apps/api/prisma.config.ts ./apps/api/prisma.config.ts
RUN cd apps/api && bun install --production

COPY apps/api ./apps/api
RUN cd apps/api && bunx prisma@7.10.1 generate

# The template is only used by the local sandbox. --include=dev: NODE_ENV=production would
# otherwise skip typescript, tailwindcss, @tailwindcss/postcss and prisma, which every build needs.
# Each local sandbox clones this node_modules; on overlayfs/ext4 (no reflink) that is a full
# copy per run, so mount .sandboxes and the template on a reflink-capable volume (XFS/Btrfs).
COPY templates ./templates
RUN cd templates/nextjs-supabase-base && npm ci --include=dev && npx prisma generate

RUN addgroup -S nextamber && adduser -S nextamber -G nextamber \
    && chown -R nextamber:nextamber /app
USER nextamber

EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4000/health || exit 1

CMD ["bun", "apps/api/src/index.ts"]
