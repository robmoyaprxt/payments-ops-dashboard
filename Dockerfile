# One image for the Node services (capture and simulator, ingest, query API) and one for the console.
# The Kafka client downloads a prebuilt librdkafka binary for Linux while npm installs, so the services run in Linux
# containers (macOS on Intel is only best effort for that client).
FROM node:26-bookworm-slim AS base
WORKDIR /app
COPY package.json package-lock.json ./
COPY contract/package.json contract/
COPY capture/package.json capture/
COPY ingest/package.json ingest/
COPY api/package.json api/
COPY simulator/package.json simulator/
COPY console/package.json console/
RUN npm ci

FROM base AS services
COPY contract contract
COPY capture capture
COPY ingest ingest
COPY api api
COPY simulator simulator
COPY scripts scripts

# The console: a Next.js build. Telemetry is switched off: no configuration names an external destination (R-SEC-05).
FROM base AS console
ENV NEXT_TELEMETRY_DISABLED=1
COPY contract contract
COPY console console
WORKDIR /app/console
RUN npx next build
ENV NODE_ENV=production
