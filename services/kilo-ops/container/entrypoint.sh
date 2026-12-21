#!/bin/sh
set -eu
umask 077

if [ -z "${GF_SECURITY_SECRET_KEY:-}" ]; then
  echo "GF_SECURITY_SECRET_KEY is required" >&2
  exit 1
fi

# Every placeholder value for the reverse proxy must come from the Worker's
# canonical container configuration; fail fast instead of rendering a stale
# literal when an environment variable is missing.
cp /etc/nginx/grafana-proxy.conf.template /tmp/nginx.conf
for name in \
  KILO_OPS_CONTAINER_PORT \
  KILO_OPS_GRAFANA_HTTP_ADDR \
  KILO_OPS_GRAFANA_HTTP_PORT \
  KILO_OPS_GRAFANA_PROXY_BIND_ADDR \
  KILO_OPS_GRAFANA_AUTH_PROXY_HEADER \
  KILO_OPS_AE_PROXY_ALLOWLIST
do
  eval "value=\${$name:-}"
  if [ -z "$value" ]; then
    echo "$name is required" >&2
    exit 1
  fi
  sed -i "s/__${name}__/${value}/g" /tmp/nginx.conf
done

proxy_secret="$(printf '%s' "kilo-ops-grafana-proxy:${GF_SECURITY_SECRET_KEY}" | sha256sum | cut -d' ' -f1)"
sed -i "s/__PROXY_SECRET__/${proxy_secret}/g" /tmp/nginx.conf
nginx -t -c /tmp/nginx.conf
nginx -c /tmp/nginx.conf -g 'daemon off;' &
exec /run.sh
