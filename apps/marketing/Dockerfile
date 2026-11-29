FROM oven/bun:1.4.4 AS base
WORKDIR /app

FROM base AS deps
COPY package.json bun.lock ./
COPY apps/app/package.json ./apps/app/
COPY apps/marketing/package.json ./apps/marketing/
# --ignore-scripts: the workspace's only native module (better-sqlite3, a
# dev-only dependency of the app for `db:gen`) isn't needed here and doesn't
# compile against newer Node headers.
RUN bun install --frozen-lockfile --ignore-scripts

FROM base AS openapi-gen
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/app/node_modules ./apps/app/node_modules
COPY apps/app/src/contracts ./apps/app/src/contracts
COPY apps/app/src/lib/db-schemas.ts ./apps/app/src/lib/db-schemas.ts
COPY apps/app/src/lib/deployment-statuses.ts ./apps/app/src/lib/deployment-statuses.ts
COPY apps/app/src/lib/domain-validation.ts ./apps/app/src/lib/domain-validation.ts
COPY apps/app/src/lib/scale-to-zero-config.ts ./apps/app/src/lib/scale-to-zero-config.ts
COPY apps/app/scripts/generate-openapi.ts ./apps/app/scripts/
COPY apps/app/tsconfig.json ./apps/app/
WORKDIR /app/apps/app
RUN bun run scripts/generate-openapi.ts /tmp/openapi.json

FROM base AS builder
ARG NEXT_PUBLIC_DEMO_URL
ARG NEXT_PUBLIC_DEMO_PASSWORD
ENV NEXT_PUBLIC_DEMO_URL=$NEXT_PUBLIC_DEMO_URL
ENV NEXT_PUBLIC_DEMO_PASSWORD=$NEXT_PUBLIC_DEMO_PASSWORD
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/marketing/node_modules ./apps/marketing/node_modules
COPY apps/marketing ./apps/marketing
COPY install.sh INSTALL.md ./
COPY --from=openapi-gen /tmp/openapi.json ./apps/marketing/public/openapi.json
WORKDIR /app/apps/marketing
RUN bun run build

FROM base AS runner
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"
COPY --from=builder /app/apps/marketing/.next/standalone ./
COPY --from=builder /app/apps/marketing/.next/static ./apps/marketing/.next/static
COPY --from=builder /app/apps/marketing/public ./apps/marketing/public
EXPOSE 3000
CMD ["bun", "run", "apps/marketing/server.js"]
