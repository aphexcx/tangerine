# syntax=docker/dockerfile:1.7
# Litestream replicates the database file to S3-compatible storage. Pinned like the Node base.
FROM litestream/litestream:0.5.18@sha256:513bff62a88fc0c86c73d27333c41c54c89fe890a7c32a551600adff9309b11b AS litestream

FROM node:24-alpine@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 AS base
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

FROM base AS prod-deps
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prod

FROM node:24-alpine@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 AS runtime
LABEL org.opencontainers.image.title="tangerine" \
      org.opencontainers.image.description="Open-source voice AI for property management" \
      org.opencontainers.image.source="https://github.com/madebywelch/tangerine"
ENV NODE_ENV=production
# The one data directory, in the container's environment so `docker exec` and Litestream's config
# expansion see the same path the entrypoint uses.
ENV TANGERINE_DB_PATH=/data/tangerine.db
WORKDIR /app
RUN apk add --no-cache wget && addgroup -S app && adduser -S app -G app && \
    mkdir -p /data && chown app:app /data
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY docker/litestream.yml /etc/litestream.yml
RUN chmod 755 /usr/local/bin/entrypoint.sh
COPY --from=prod-deps /app/node_modules ./node_modules
COPY drizzle ./drizzle
COPY package.json ./
COPY --from=build /app/dist ./dist
ARG GIT_COMMIT=unknown
ARG BUILT_AT=
ENV GIT_COMMIT=$GIT_COMMIT \
    BUILT_AT=$BUILT_AT
USER app
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
