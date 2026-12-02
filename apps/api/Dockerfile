FROM oven/bun:1.3-alpine AS base
WORKDIR /app

ENV NODE_ENV=production

RUN apk add --no-cache git nodejs npm

COPY apps/api/package.json ./apps/api/package.json
COPY apps/api/prisma ./apps/api/prisma
COPY apps/api/prisma.config.ts ./apps/api/prisma.config.ts
RUN cd apps/api && bun install --production

COPY apps/api ./apps/api
RUN cd apps/api && bunx prisma@7.10.1 generate

COPY templates ./templates
RUN cd templates/nextjs-supabase-base && npm ci && npx prisma generate

RUN addgroup -S nextamber && adduser -S nextamber -G nextamber \
    && chown -R nextamber:nextamber /app
USER nextamber

EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4000/health || exit 1

CMD ["bun", "apps/api/src/index.ts"]
