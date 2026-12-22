# Decider-benchmark runner container.
#
# Runs one pinned `kilo` CLI (@kilocode/cli) case at a time. `wrangler deploy` builds and
# pushes this image automatically.
#
# The base image digest and KILO_CLI_VERSION are pinned so that a deploy which changes
# nothing here measures the same CLI. Bumping KILO_CLI_VERSION changes what the benchmark
# measures: read "CLI under test" in the README first.
FROM node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
ARG KILO_CLI_VERSION=7.8.27
ARG BENCH_UID=10001
ARG BENCH_GID=10001
ENV KILO_DISABLE_AUTOUPDATE=1 \
  KILO_BENCHMARK_CHILD_UID=${BENCH_UID} \
  KILO_BENCHMARK_CHILD_GID=${BENCH_GID} \
  KILO_BENCHMARK_CASE_TTL_MS=900000 \
  KILO_BENCHMARK_CASE_INFERENCE_PATH=/case-inference \
  KILO_BENCHMARK_MODEL_REQUEST_ID_HEADER=x-kilo-benchmark-model-request-id \
  KILO_BENCHMARK_CASE_STOP_HEADER=x-kilo-benchmark-stop \
  KILO_BENCHMARK_ADMISSION_HEADER=x-kilo-benchmark-admission
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3 g++ make \
  && update-ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g "@kilocode/cli@${KILO_CLI_VERSION}" \
  && groupadd --gid "${BENCH_GID}" bench \
  && useradd --uid "${BENCH_UID}" --gid "${BENCH_GID}" --no-create-home --shell /usr/sbin/nologin bench
WORKDIR /app
COPY server.mjs ./
# The untrusted CLI runs as the configured bench uid/gid: it must not be able to read or modify
# the root server that holds PID 1's credentials and proxy state.
RUN chown root:root /app /app/server.mjs \
  && chmod 0755 /app \
  && chmod 0600 /app/server.mjs
EXPOSE 3000
CMD ["node", "server.mjs"]
