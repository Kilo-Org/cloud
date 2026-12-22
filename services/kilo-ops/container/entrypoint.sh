#!/bin/sh
set -eu
umask 077

if [ -z "${GF_SECURITY_SECRET_KEY:-}" ]; then
  echo "GF_SECURITY_SECRET_KEY is required" >&2
  exit 1
fi

if [ -z "${KILO_OPS_LISTEN_PORT:-}" ]; then
  echo "KILO_OPS_LISTEN_PORT is required" >&2
  exit 1
fi
if [ -z "${KILO_OPS_GRAFANA_HTTP_ADDR:-}" ]; then
  echo "KILO_OPS_GRAFANA_HTTP_ADDR is required" >&2
  exit 1
fi
if [ -z "${KILO_OPS_GRAFANA_HTTP_PORT:-}" ]; then
  echo "KILO_OPS_GRAFANA_HTTP_PORT is required" >&2
  exit 1
fi
if [ -z "${KILO_OPS_PROXY_BIND_ADDRESS:-}" ]; then
  echo "KILO_OPS_PROXY_BIND_ADDRESS is required" >&2
  exit 1
fi

case "${KILO_OPS_LISTEN_PORT}" in
  *[!0-9]*) echo "KILO_OPS_LISTEN_PORT must be a port number" >&2; exit 1 ;;
esac
case "${KILO_OPS_GRAFANA_HTTP_PORT}" in
  *[!0-9]*) echo "KILO_OPS_GRAFANA_HTTP_PORT must be a port number" >&2; exit 1 ;;
esac

digest_line="$(printf '%s' "kilo-ops-grafana-proxy:${GF_SECURITY_SECRET_KEY}" | sha512sum)"
proxy_secret="$(printf '%s' "${digest_line}" | cut -d' ' -f1)"
case "${proxy_secret}" in
  *[!0-9a-f]*) echo "failed to derive proxy secret" >&2; exit 1 ;;
esac
if [ "${#proxy_secret}" -ne 128 ]; then
  echo "failed to derive 128-hex SHA-512 proxy secret" >&2; exit 1
fi
sed \
  -e "s/__LISTEN_PORT__/${KILO_OPS_LISTEN_PORT}/g" \
  -e "s/__GRAFANA_HTTP_ADDR__/${KILO_OPS_GRAFANA_HTTP_ADDR}/g" \
  -e "s/__GRAFANA_HTTP_PORT__/${KILO_OPS_GRAFANA_HTTP_PORT}/g" \
  -e "s/__PROXY_BIND_ADDRESS__/${KILO_OPS_PROXY_BIND_ADDRESS}/g" \
  /etc/nginx/grafana-proxy.conf.template > /tmp/nginx.conf.rendered
sed "s/__PROXY_SECRET__/${proxy_secret}/g" /tmp/nginx.conf.rendered > /tmp/nginx.conf
nginx -t -c /tmp/nginx.conf
nginx -c /tmp/nginx.conf -g 'daemon off;' &
exec /run.sh
