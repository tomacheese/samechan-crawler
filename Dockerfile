FROM ghcr.io/pnpm/pnpm:12.28.0 AS pnpm

FROM node:26-slim AS base

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME/bin:$PATH"

COPY --from=pnpm /opt/pnpm /opt/pnpm
RUN ln -s /opt/pnpm/pnpm /usr/local/bin/pnpm

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM base AS prod-deps

RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm fetch --prod && \
  pnpm install --prod --frozen-lockfile --offline

FROM base AS builder

RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm fetch

COPY tsconfig.json tsconfig.build.json ./
COPY src src

RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --offline && \
  pnpm run build

FROM node:26-slim AS runner

RUN apt-get update && \
  apt-get install -y --no-install-recommends tzdata ca-certificates && \
  apt-get clean && \
  rm -rf /var/lib/apt/lists/*

ENV TZ=Asia/Tokyo

WORKDIR /app

COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --chmod=755 entrypoint.sh ./

ENV NODE_ENV=production
ENV LOG_DIR=/data/logs/
ENV CONFIG_PATH=/data/config.json
ENV NOTIFIED_PATH=/data/notified.json
ENV COOKIE_CACHE_PATH=/data/twitter-cookies.json

VOLUME [ "/data" ]

ENTRYPOINT ["/app/entrypoint.sh"]
