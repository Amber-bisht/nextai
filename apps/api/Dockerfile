FROM oven/bun:1.3-alpine AS base
WORKDIR /app

RUN apk add --no-cache git nodejs npm

COPY apps/api/package.json ./apps/api/package.json
RUN cd apps/api && bun install --production

COPY apps/api ./apps/api
COPY templates ./templates

EXPOSE 4000
CMD ["bun", "apps/api/src/index.ts"]
