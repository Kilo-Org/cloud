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
COPY server.mjs /opt/kilo-bench/server.mjs
# Keep the control-plane script in a root-only directory and give the unprivileged CLI user
# a private home directory plus a writable working directory. server.mjs spawns every CLI
# subprocess under this uid/gid; ordinary cases keep PWD=/app so their results stay
# comparable, while the shared workspace is writable for file-creating cases.
RUN chown root:root /opt/kilo-bench /opt/kilo-bench/server.mjs \
  && chmod 0700 /opt/kilo-bench \
  && chmod 0600 /opt/kilo-bench/server.mjs \
  && mkdir -p /home/node \
  && chown 1000:1000 /app /home/node \
  && chmod 0700 /home/node
ENV BENCH_CLI_UID=1000 \
    BENCH_CLI_GID=1000 \
    BENCH_CLI_HOME=/home/node
EXPOSE 3000
CMD ["node", "/opt/kilo-bench/server.mjs"]
