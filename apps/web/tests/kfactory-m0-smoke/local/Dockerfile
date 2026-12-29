ARG BASE_IMAGE=node:24.24.0-bookworm
FROM ${BASE_IMAGE}
RUN npm install -g pnpm@11.1.2
WORKDIR /app
COPY . .
RUN CI=true pnpm install --frozen-lockfile --filter 'web...' --filter '@kilocode/db...' --filter kilocode-monorepo
