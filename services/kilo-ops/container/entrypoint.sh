#!/bin/sh
set -eu
umask 077

if [ -z "${GF_SECURITY_SECRET_KEY:-}" ]; then
  echo "GF_SECURITY_SECRET_KEY is required" >&2
  exit 1
fi

proxy_secret="${KILO_OPS_PROXY_SECRET:-}"
proxy_header="${KILO_OPS_PROXY_SECRET_HEADER:-}"
proxy_nginx_var="${KILO_OPS_PROXY_SECRET_NGINX_VAR:-}"

if [ -z "${proxy_secret}" ] || [ -z "${proxy_header}" ] || [ -z "${proxy_nginx_var}" ]; then
  echo "KILO_OPS_PROXY_SECRET, KILO_OPS_PROXY_SECRET_HEADER, and KILO_OPS_PROXY_SECRET_NGINX_VAR are required" >&2
  exit 1
fi
case "${proxy_secret}" in
  *[!0-9a-f]*) echo "malformed proxy secret" >&2; exit 1 ;;
esac
if [ "${#proxy_secret}" -ne 128 ]; then
  echo "malformed 128-hex SHA-512 proxy secret" >&2; exit 1
fi
case "${proxy_header}" in
  ''|*[!A-Za-z0-9-]*) echo "malformed proxy header name" >&2; exit 1 ;;
esac
expected_nginx_var="\$http_$(printf '%s' "${proxy_header}" | tr 'A-Z-' 'a-z_')"
if [ "${proxy_nginx_var}" != "${expected_nginx_var}" ]; then
  echo "malformed proxy nginx header variable" >&2
  exit 1
fi
sed \
  -e "s/__PROXY_SECRET__/${proxy_secret}/g" \
  -e "s/__PROXY_HEADER__/${proxy_header}/g" \
  -e "s/__PROXY_NGINX_VAR__/${proxy_nginx_var}/g" \
  /etc/nginx/grafana-proxy.conf.template > /tmp/nginx.conf
nginx -t -c /tmp/nginx.conf
nginx -c /tmp/nginx.conf -g 'daemon off;' &
exec /run.sh
