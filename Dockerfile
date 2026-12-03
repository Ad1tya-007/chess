# syntax=docker/dockerfile:1

ARG STOCKFISH_ARCH=x86-64-sse41-popcnt

FROM alpine:3.21 AS stockfish
ARG STOCKFISH_ARCH
RUN apk add --no-cache git make g++
WORKDIR /src
RUN git clone --branch sf_17.1 --depth 1 https://github.com/official-stockfish/Stockfish.git .
WORKDIR /src/src
RUN make -j"$(nproc)" build ARCH=${STOCKFISH_ARCH} \
 && install -m 755 stockfish /usr/local/bin/stockfish \
 && mkdir -p /usr/share/licenses/stockfish \
 && cp ../Copying.txt /usr/share/licenses/stockfish/Copying.txt

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    STOCKFISH_PATH=/usr/local/bin/stockfish \
    ANALYSIS_ENABLED=false
WORKDIR /app
RUN apk add --no-cache libstdc++
COPY --from=stockfish /usr/local/bin/stockfish /usr/local/bin/stockfish
COPY --from=stockfish /usr/share/licenses/stockfish /usr/share/licenses/stockfish
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The migrator resolves SQL files relative to dist/db, at ../../src/db/migrations.
COPY --from=build /app/src/db/migrations ./src/db/migrations
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# Apply pending migrations, then replace the shell so the server receives SIGTERM directly.
CMD ["sh", "-c", "node dist/db/migrate.js && exec node dist/index.js"]
