#!/bin/sh
set -eu
umask 077

if [ -z "${GF_SECURITY_SECRET_KEY:-}" ]; then
  echo "GF_SECURITY_SECRET_KEY is required" >&2
  exit 1
fi

proxy_secret="$(printf '%s' "kilo-ops-grafana-proxy:${GF_SECURITY_SECRET_KEY}" | sha256sum | cut -d' ' -f1)"
sed "s/__PROXY_SECRET__/${proxy_secret}/g" /etc/nginx/grafana-proxy.conf.template > /tmp/nginx.conf
nginx -t -c /tmp/nginx.conf
nginx -c /tmp/nginx.conf -g 'daemon off;' &
exec /run.sh
