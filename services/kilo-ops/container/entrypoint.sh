#!/bin/sh
set -eu
umask 077

if [ -z "${GF_SECURITY_SECRET_KEY:-}" ]; then
  echo "GF_SECURITY_SECRET_KEY is required" >&2
  exit 1
fi

digest_line="$(printf '%s' "kilo-ops-grafana-proxy:${GF_SECURITY_SECRET_KEY}" | sha512sum)"
proxy_secret="$(printf '%s' "${digest_line}" | cut -d' ' -f1)"
case "${proxy_secret}" in
  *[!0-9a-f]*) echo "failed to derive proxy secret" >&2; exit 1 ;;
esac
if [ "${#proxy_secret}" -ne 128 ]; then
  echo "failed to derive 128-hex SHA-512 proxy secret" >&2
  exit 1
fi
sed "s/__PROXY_SECRET__/${proxy_secret}/g" /etc/nginx/grafana-proxy.conf.template > /tmp/nginx.conf
nginx -t -c /tmp/nginx.conf
nginx -c /tmp/nginx.conf -g 'daemon off;' &
exec /run.sh
