#!/bin/sh
set -eu
umask 077

if [ -z "${GRAFANA_PROXY_SECRET:-}" ]; then
  echo "GRAFANA_PROXY_SECRET is required" >&2
  exit 1
fi
if [ -z "${GRAFANA_PROXY_SECRET_HEADER:-}" ]; then
  echo "GRAFANA_PROXY_SECRET_HEADER is required" >&2
  exit 1
fi

# Convert the injected header name (e.g. X-Kilo-Ops-Proxy-Secret) to the nginx
# request-header variable name ($http_x_kilo_ops_proxy_secret).
proxy_header_var="$(printf '%s' "${GRAFANA_PROXY_SECRET_HEADER}" | tr '[:upper:]-' '[:lower:]_')"
sed \
  -e "s/__PROXY_SECRET__/${GRAFANA_PROXY_SECRET}/g" \
  -e "s/__PROXY_HEADER_VAR__/${proxy_header_var}/g" \
  -e "s/__PROXY_HEADER_NAME__/${GRAFANA_PROXY_SECRET_HEADER}/g" \
  /etc/nginx/grafana-proxy.conf.template > /tmp/nginx.conf
nginx -t -c /tmp/nginx.conf
nginx -c /tmp/nginx.conf -g 'daemon off;' &
exec /run.sh
