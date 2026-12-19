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
ENV KILO_DISABLE_AUTOUPDATE=1
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3 g++ make \
  && update-ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g "@kilocode/cli@${KILO_CLI_VERSION}"
WORKDIR /app
COPY server.mjs ./
# Keep the control-plane script readable only by root and give the unprivileged CLI user a
# private home directory. server.mjs spawns every CLI subprocess under this uid/gid.
RUN chown root:root /app/server.mjs \
  && chmod 0600 /app/server.mjs \
  && mkdir -p /home/node \
  && chown 1000:1000 /home/node \
  && chmod 0700 /home/node
ENV BENCH_CLI_UID=1000 \
    BENCH_CLI_GID=1000 \
    BENCH_CLI_HOME=/home/node
EXPOSE 3000
CMD ["node", "server.mjs"]
