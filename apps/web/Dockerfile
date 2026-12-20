FROM rust:1-slim-bookworm AS rust-builder
WORKDIR /build
COPY packages/engine-rs packages/engine-rs
RUN cd packages/engine-rs && cargo build --release --locked \
  && ARCH="$(uname -m)" \
  && case "$ARCH" in \
       aarch64|arm64) OUT="ttax-engine.linux-arm64-gnu.node" ;; \
       x86_64|amd64)  OUT="ttax-engine.linux-x64-gnu.node" ;; \
       *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;; \
     esac \
  && cp target/release/libttax_engine.so "/build/${OUT}"

FROM node:24-slim AS base
RUN corepack enable && corepack prepare pnpm@12.9.1 --activate
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc tsconfig.base.json ./
COPY packages/engine-rs/package.json packages/engine-rs/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/mcp/package.json packages/mcp/
COPY packages/ui/package.json packages/ui/
COPY apps/web/package.json apps/web/

RUN pnpm install --frozen-lockfile --filter @t-tax/web...

COPY packages packages
COPY apps/web apps/web
COPY --from=rust-builder /build/*.node packages/engine-rs/

RUN pnpm --filter @t-tax/core build \
  && pnpm --filter @t-tax/db build \
  && pnpm --filter @t-tax/mcp build \
  && pnpm --filter @t-tax/ui build \
  && pnpm --filter @t-tax/web build

ENV NODE_ENV=production
ENV PORT=7331
ENV TTAX_DATA_DIR=/app/data
VOLUME ["/app/data"]
EXPOSE 7331

CMD ["node", "apps/web/dist/server.js"]
