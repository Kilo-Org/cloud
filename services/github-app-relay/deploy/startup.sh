#!/bin/bash
# Debian 12 instance metadata startup-script. Deploy also provisions Caddy on existing hosts.
set -euo pipefail

# Same release as the repository's .nvmrc; move both together.
NODE_VERSION=24.24.0
NODE_SHA256=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
NODE_TARBALL="node-v${NODE_VERSION}-linux-x64.tar.xz"

# From caddy_${CADDY_VERSION}_checksums.txt in the upstream GitHub release.
CADDY_VERSION=2.11.9
CADDY_SHA512=0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75
CADDY_TARBALL="caddy_${CADDY_VERSION}_linux_amd64.tar.gz"

RELAY_CURL_CONNECT_TIMEOUT="${RELAY_CURL_CONNECT_TIMEOUT:-15}"
RELAY_CURL_MAX_TIME="${RELAY_CURL_MAX_TIME:-120}"
for var_name in RELAY_CURL_CONNECT_TIMEOUT RELAY_CURL_MAX_TIME; do
  if ! [[ "${!var_name}" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::${var_name} must be a positive integer" >&2
    exit 1
  fi
done

fetch_caddy() {
  local dir=$1
  curl -fsSL --tlsv1.3 --proto '=https' \
    --connect-timeout "$RELAY_CURL_CONNECT_TIMEOUT" \
    --max-time "$RELAY_CURL_MAX_TIME" \
    -o "$dir/$CADDY_TARBALL" \
    "https://github.com/caddyserver/caddy/releases/download/v${CADDY_VERSION}/${CADDY_TARBALL}"
  echo "$CADDY_SHA512  $dir/$CADDY_TARBALL" | sha512sum --check --strict -
  tar -xzf "$dir/$CADDY_TARBALL" --no-same-owner -C "$dir" caddy
}

fetch_node() {
  local dir=$1
  curl -fsSL --tlsv1.3 --proto '=https' \
    --connect-timeout "$RELAY_CURL_CONNECT_TIMEOUT" \
    --max-time "$RELAY_CURL_MAX_TIME" \
    -o "${dir}/${NODE_TARBALL}" \
    "https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TARBALL}"
}

# The deployment test exercises the same download without modifying the host.
if [[ ${BASH_SOURCE[0]} != "$0" ]]; then
  return
fi

export DEBIAN_FRONTEND=noninteractive
packages=(unattended-upgrades ca-certificates curl xz-utils)
if ! dpkg -s "${packages[@]}" > /dev/null 2>&1; then
  apt-get update
  apt-get install -y --no-install-recommends "${packages[@]}"
fi

workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
caddy=/usr/local/bin/caddy
if [[ ! -x $caddy || $($caddy version) != "v${CADDY_VERSION} "* ]]; then
  fetch_caddy "$workdir"
  install -m 0755 "$workdir/caddy" "$caddy.new"
  mv -f "$caddy.new" "$caddy"
fi

if ! id -u caddy >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /var/lib/caddy --shell /usr/sbin/nologin caddy
fi
install -d -m 0755 /etc/caddy
install -d -m 0750 -o caddy -g caddy /var/lib/caddy /var/lib/caddy/p384
cat > "$workdir/caddy.service" <<'UNIT'
[Unit]
Description=Caddy
After=network-online.target
Wants=network-online.target
ConditionPathExists=/etc/caddy/Caddyfile
StartLimitIntervalSec=0

[Service]
Type=notify
User=caddy
Group=caddy
ExecStart=/usr/local/bin/caddy run --config /etc/caddy/Caddyfile
ExecReload=/usr/local/bin/caddy reload --config /etc/caddy/Caddyfile --force
Restart=on-failure
RestartSec=2
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
UMask=0077
ProtectSystem=full
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
UNIT
unit=/etc/systemd/system/caddy.service
# Debian's removal scripts stop and mask Caddy. Only purge deletes its config and data.
removed_package=false
if [[ ${1:-} != --prepare-caddy && $(dpkg-query -W -f='${db:Status-Status}' caddy 2>/dev/null || true) == installed ]]; then
  apt-get remove -y caddy
  systemctl unmask caddy
  removed_package=true
fi
unit_changed=false
if $removed_package || ! cmp -s "$workdir/caddy.service" "$unit"; then
  unit_changed=true
  install -m 0644 "$workdir/caddy.service" "$unit"
  systemctl daemon-reload
  systemctl reenable caddy
fi

if [[ ${1:-} == --prepare-caddy ]]; then
  exit 0
fi

if [ "$(/opt/node/bin/node --version 2> /dev/null || true)" != "v${NODE_VERSION}" ]; then
  fetch_node "$workdir"
  echo "${NODE_SHA256}  ${workdir}/${NODE_TARBALL}" | sha256sum --check --strict -
  rm -rf /opt/node
  mkdir -p /opt/node
  tar -xJf "${workdir}/${NODE_TARBALL}" --strip-components=1 --no-same-owner -C /opt/node
fi

mkdir -p /opt/github-app-relay
systemctl enable caddy
pid=$(systemctl show -p MainPID --value caddy)
if $unit_changed || [[ ! /proc/$pid/exe -ef $caddy ]]; then
  systemctl restart caddy
fi

if [ -f /etc/systemd/system/github-app-relay.service ] && [ -f /opt/github-app-relay/server.mjs ]; then
  systemctl enable --now github-app-relay
fi
